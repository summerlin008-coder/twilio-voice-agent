import type {
  InboundRelayMessage,
  InterruptTruncationMode,
  TextMessage,
  TurnTranscriptEntry,
} from './types.js';

const VALID_DTMF_DIGIT_REGEX = /^[0-9*#]$/;

/**
 * Validates and parses a raw ConversationRelay JSON frame arriving over WebSocket.
 * Enforces strict field types so malformed frames never silently coerce into valid commands.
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
      if (
        typeof msg.sessionId !== 'string' ||
        msg.sessionId.trim().length === 0 ||
        typeof msg.callSid !== 'string' ||
        msg.callSid.trim().length === 0
      ) {
        throw new Error('ConversationRelay setup frame requires non-empty string sessionId and callSid');
      }
      return {
        type: 'setup',
        sessionId: msg.sessionId.trim(),
        callSid: msg.callSid.trim(),
        parentCallSid: typeof msg.parentCallSid === 'string' ? msg.parentCallSid : undefined,
        from: typeof msg.from === 'string' && msg.from.trim() ? msg.from.trim() : 'unknown',
        to: typeof msg.to === 'string' && msg.to.trim() ? msg.to.trim() : 'unknown',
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
      if (msg.last !== undefined && typeof msg.last !== 'boolean') {
        throw new Error('ConversationRelay prompt frame "last" field must be boolean when present');
      }
      if (
        msg.confidence !== undefined &&
        (typeof msg.confidence !== 'number' || !Number.isFinite(msg.confidence))
      ) {
        throw new Error('ConversationRelay prompt frame "confidence" must be finite number');
      }
      return {
        type: 'prompt',
        voicePrompt: promptText,
        lang: typeof msg.lang === 'string' ? msg.lang : 'en-US',
        last: msg.last === undefined ? true : msg.last,
        confidence: typeof msg.confidence === 'number' ? msg.confidence : undefined,
        callSid: typeof msg.callSid === 'string' ? msg.callSid : undefined,
      };
    }

    case 'interrupt':
      if (typeof msg.utteranceUntilInterrupt !== 'string') {
        throw new Error('ConversationRelay interrupt frame requires string utteranceUntilInterrupt');
      }
      if (
        msg.durationUntilInterruptMs !== undefined &&
        (typeof msg.durationUntilInterruptMs !== 'number' ||
          !Number.isFinite(msg.durationUntilInterruptMs) ||
          msg.durationUntilInterruptMs < 0)
      ) {
        throw new Error(
          'ConversationRelay interrupt frame durationUntilInterruptMs must be non-negative number'
        );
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
      if (typeof msg.digit !== 'string' || !VALID_DTMF_DIGIT_REGEX.test(msg.digit)) {
        throw new Error('ConversationRelay dtmf frame requires single digit in [0-9*#]');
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
          typeof msg.description === 'string' && msg.description.trim()
            ? msg.description.trim()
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
 * Applies Twilio's barge-in context invariant to the SINGLE active interruptible agent utterance:
 * - Targets ONLY `targetTurnEpoch` when specified (consumed once, preventing duplicate interrupts
 *   from walking backwards and truncating an earlier completed turn like the greeting).
 * - Distinguishes EXACT_PREFIX vs SUBSTRING_MATCH vs ALIGNMENT_UNKNOWN.
 */
export function applyInterruptTruncation(
  transcript: TurnTranscriptEntry[],
  utteranceUntilInterrupt: string,
  durationUntilInterruptMs?: number,
  targetTurnEpoch?: number | null
): {
  updatedTranscript: TurnTranscriptEntry[];
  truncatedTurnEpoch: number | null;
  truncationMode: InterruptTruncationMode | null;
  heardPrefix: string;
  discardedTail: string;
} {
  const next = transcript.map((entry) => ({ ...entry }));
  if (targetTurnEpoch === null) {
    return {
      updatedTranscript: next,
      truncatedTurnEpoch: null,
      truncationMode: null,
      heardPrefix: utteranceUntilInterrupt.trim(),
      discardedTail: '',
    };
  }

  let targetIdx = -1;
  for (let i = next.length - 1; i >= 0; i -= 1) {
    if (
      next[i].speaker === 'agent' &&
      !next[i].interrupted &&
      next[i].deliveryState !== 'DROPPED_STALE' &&
      (targetTurnEpoch === undefined || next[i].turnEpoch === targetTurnEpoch)
    ) {
      targetIdx = i;
      break;
    }
  }

  if (targetIdx === -1) {
    return {
      updatedTranscript: next,
      truncatedTurnEpoch: null,
      truncationMode: null,
      heardPrefix: utteranceUntilInterrupt.trim(),
      discardedTail: '',
    };
  }

  const target = next[targetIdx];
  const fullPlanned = target.plannedText;
  const heardClean = utteranceUntilInterrupt.trim();

  let heardPrefix = heardClean;
  let discardedTail = '';
  let truncationMode: InterruptTruncationMode = 'EXACT_PREFIX';

  if (!heardClean) {
    heardPrefix = '';
    discardedTail = fullPlanned;
    truncationMode = 'EXACT_PREFIX';
  } else if (fullPlanned.toLowerCase().startsWith(heardClean.toLowerCase())) {
    heardPrefix = fullPlanned.slice(0, heardClean.length);
    discardedTail = fullPlanned.slice(heardClean.length).trimStart();
    truncationMode = 'EXACT_PREFIX';
  } else {
    const idx = fullPlanned.toLowerCase().indexOf(heardClean.toLowerCase());
    if (idx >= 0) {
      // Preserve ONLY the fragment Twilio reported hearing (never assume earlier unspoken words were heard).
      heardPrefix = heardClean;
      discardedTail = fullPlanned.slice(idx + heardClean.length).trimStart();
      truncationMode = 'SUBSTRING_MATCH';
    } else {
      heardPrefix = heardClean;
      discardedTail = '';
      truncationMode = 'ALIGNMENT_UNKNOWN';
    }
  }

  next[targetIdx] = {
    ...target,
    spokenText: truncationMode === 'ALIGNMENT_UNKNOWN' ? '' : heardPrefix,
    unsaidTail: truncationMode === 'ALIGNMENT_UNKNOWN' ? '' : discardedTail,
    interrupted: true,
    truncationMode,
    rawReportedInterrupt: heardClean,
    durationUntilInterruptMs: durationUntilInterruptMs ?? target.durationUntilInterruptMs,
  };

  return {
    updatedTranscript: next,
    truncatedTurnEpoch: target.turnEpoch,
    truncationMode,
    heardPrefix,
    discardedTail,
  };
}
