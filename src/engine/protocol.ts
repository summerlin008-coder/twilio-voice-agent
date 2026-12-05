import type {
  InboundRelayMessage,
  TextMessage,
  TurnTranscriptEntry,
} from './types.js';

/**
 * Validates and parses a raw ConversationRelay JSON frame arriving over WebSocket.
 * Throws descriptive errors for non-JSON or unrecognized message discriminators.
 */
export function parseInboundRelayMessage(raw: string): InboundRelayMessage {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new Error('Invalid JSON frame received on ConversationRelay socket');
  }

  if (!parsed || typeof parsed !== 'object' || !('type' in parsed)) {
    throw new Error('ConversationRelay frame missing required "type" discriminator');
  }

  const msg = parsed as Record<string, unknown>;
  switch (msg.type) {
    case 'setup':
      if (typeof msg.sessionId !== 'string' || typeof msg.callSid !== 'string') {
        throw new Error('ConversationRelay setup frame requires string sessionId and callSid');
      }
      return {
        type: 'setup',
        sessionId: msg.sessionId,
        callSid: msg.callSid,
        parentCallSid: typeof msg.parentCallSid === 'string' ? msg.parentCallSid : undefined,
        from: typeof msg.from === 'string' ? msg.from : 'unknown',
        to: typeof msg.to === 'string' ? msg.to : 'unknown',
        direction: typeof msg.direction === 'string' ? msg.direction : undefined,
        customParameters:
          msg.customParameters && typeof msg.customParameters === 'object'
            ? (msg.customParameters as Record<string, string>)
            : undefined,
      };

    case 'prompt': {
      const promptText =
        typeof msg.voicePrompt === 'string'
          ? msg.voicePrompt
          : typeof msg.text === 'string'
            ? msg.text
            : null;
      if (promptText === null) {
        throw new Error('ConversationRelay prompt frame requires voicePrompt or text string');
      }
      return {
        type: 'prompt',
        voicePrompt: promptText,
        lang: typeof msg.lang === 'string' ? msg.lang : 'en-US',
        last: typeof msg.last === 'boolean' ? msg.last : true,
        confidence: typeof msg.confidence === 'number' ? msg.confidence : undefined,
        callSid: typeof msg.callSid === 'string' ? msg.callSid : undefined,
      };
    }

    case 'interrupt':
      if (typeof msg.utteranceUntilInterrupt !== 'string') {
        throw new Error('ConversationRelay interrupt frame requires string utteranceUntilInterrupt');
      }
      return {
        type: 'interrupt',
        callSid: typeof msg.callSid === 'string' ? msg.callSid : undefined,
        utteranceUntilInterrupt: msg.utteranceUntilInterrupt,
        durationUntilInterruptMs:
          typeof msg.durationUntilInterruptMs === 'number'
            ? msg.durationUntilInterruptMs
            : undefined,
      };

    case 'dtmf':
      if (typeof msg.digit !== 'string' || msg.digit.length === 0) {
        throw new Error('ConversationRelay dtmf frame requires non-empty digit string');
      }
      return {
        type: 'dtmf',
        digit: msg.digit,
        callSid: typeof msg.callSid === 'string' ? msg.callSid : undefined,
      };

    case 'error':
      return {
        type: 'error',
        description:
          typeof msg.description === 'string'
            ? msg.description
            : 'Unspecified ConversationRelay platform error',
        callSid: typeof msg.callSid === 'string' ? msg.callSid : undefined,
      };

    default:
      throw new Error(`Unsupported inbound ConversationRelay message type: ${String(msg.type)}`);
  }
}

/**
 * Extracts normalized prompt text from a Twilio ConversationRelay prompt frame.
 */
export function extractPromptText(msg: Extract<InboundRelayMessage, { type: 'prompt' }>): string {
  return (msg.voicePrompt ?? msg.text ?? '').trim();
}

/**
 * Splits assistant response text into ConversationRelay streaming text tokens while preserving
 * exact whitespace boundaries so TTS synthesis never drops spaces between words.
 */
export function buildOutboundTextFrames(text: string, wordsPerChunk = 3): TextMessage[] {
  const normalized = text.trim();
  if (!normalized) {
    return [{ type: 'text', token: '', last: true }];
  }

  // Split preserving trailing spaces attached to each word group
  const pieces = normalized.match(/\S+\s*/g) ?? [normalized];
  const chunks: string[] = [];
  for (let i = 0; i < pieces.length; i += Math.max(1, wordsPerChunk)) {
    chunks.push(pieces.slice(i, i + Math.max(1, wordsPerChunk)).join(''));
  }

  return chunks.map((token, idx) => ({
    type: 'text',
    token,
    last: idx === chunks.length - 1,
    interruptible: true,
  }));
}

/**
 * Applies Twilio's barge-in context invariant: when the caller interrupts mid-TTS playback,
 * only `utteranceUntilInterrupt` was heard. The unsaid suffix is moved into `unsaidTail`
 * so subsequent LLM/planner turns never assume the caller heard unplayed text.
 */
export function applyInterruptTruncation(
  transcript: TurnTranscriptEntry[],
  utteranceUntilInterrupt: string,
  durationUntilInterruptMs?: number
): {
  updatedTranscript: TurnTranscriptEntry[];
  truncatedTurnEpoch: number | null;
  heardPrefix: string;
  discardedTail: string;
} {
  const next = transcript.map((entry) => ({ ...entry }));
  let targetIdx = -1;
  for (let i = next.length - 1; i >= 0; i -= 1) {
    if (next[i].speaker === 'agent') {
      targetIdx = i;
      break;
    }
  }

  if (targetIdx === -1) {
    return {
      updatedTranscript: next,
      truncatedTurnEpoch: null,
      heardPrefix: utteranceUntilInterrupt.trim(),
      discardedTail: '',
    };
  }

  const target = next[targetIdx];
  const fullPlanned = target.plannedText;
  const heardClean = utteranceUntilInterrupt.trim();

  let heardPrefix = heardClean;
  let discardedTail = '';

  if (!heardClean) {
    heardPrefix = '';
    discardedTail = fullPlanned;
  } else if (fullPlanned.toLowerCase().startsWith(heardClean.toLowerCase())) {
    heardPrefix = fullPlanned.slice(0, heardClean.length);
    discardedTail = fullPlanned.slice(heardClean.length).trimStart();
  } else {
    const idx = fullPlanned.toLowerCase().indexOf(heardClean.toLowerCase());
    if (idx >= 0) {
      heardPrefix = fullPlanned.slice(0, idx + heardClean.length);
      discardedTail = fullPlanned.slice(idx + heardClean.length).trimStart();
    } else {
      // Fallback: preserve exact utteranceUntilInterrupt reported by Twilio
      heardPrefix = heardClean;
      discardedTail = fullPlanned;
    }
  }

  next[targetIdx] = {
    ...target,
    spokenText: heardPrefix,
    unsaidTail: discardedTail,
    interrupted: true,
    durationUntilInterruptMs: durationUntilInterruptMs ?? target.durationUntilInterruptMs,
  };

  return {
    updatedTranscript: next,
    truncatedTurnEpoch: target.turnEpoch,
    heardPrefix,
    discardedTail,
  };
}
