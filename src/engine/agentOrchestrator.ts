import { enforceGroundedOutputContract } from './commitmentGuard.js';
import {
  buildEscalationHandoffPayload,
  evaluateDeterministicEscalation,
} from './escalationEngine.js';
import {
  checkCustomsHoldTool,
  checkDockAvailabilityTool,
  createInitialFreightLedger,
  extractAllShipmentIds,
  lookupShipmentTool,
  reserveDockSlotTool,
  verifyCarrierPinTool,
  verifyColdChainExcursionTool,
  type FreightLedgerSnapshot,
} from './freightLedger.js';
import {
  applyInterruptTruncation,
  buildOutboundTextFrames,
  extractPromptText,
  parseInboundRelayMessage,
} from './protocol.js';
import type {
  CallSessionState,
  EpochLedgerMode,
  HandoffCallbackOutcome,
  InboundRelayMessage,
  LanguageCode,
  LatencySample,
  OutboundRelayMessage,
  PlannerMode,
  ProvenanceMode,
  RelayFrame,
  ToolVerificationReceipt,
} from './types.js';

export interface LlmTokenPlan {
  text: string;
  ttftMs: number | null;
}

export type OptionalLlmEnhancer = (args: {
  session: CallSessionState;
  promptText: string;
  verifiedReceipts: ToolVerificationReceipt[];
  baselinePlan: string;
  heardTranscriptContext: Array<{ speaker: string; text: string; turnEpoch: number }>;
  signal: AbortSignal;
}) => Promise<LlmTokenPlan>;

function classifyDockIntent(promptText: string): {
  action: 'BOOK' | 'INQUIRE' | 'NONE';
  targetClause: string | null;
  affirmativeContext: string;
} {
  const clauses = promptText
    .split(/[.!?;,]+|\b(?:but|however|though)\b/i)
    .map((c) => c.trim())
    .filter((c) => c.length > 0);

  const negativeOrDenialRegex =
    /\b(?:never|not|no|don't|do\s+not|didn't|did\s+not|haven't|have\s+not|won't|will\s+not|wouldn't|would\s+not|shouldn't|should\s+not|couldn't|could\s+not|can't|cannot|refuse|without|if|whether|said\s+to|told\s+to|asked\s+to|no\s+reservar|nunca)\b/i;

  const advisoryModalRegex =
    /\b(?:should|shall|might|is\s+it\s+possible|can\s+i|could\s+i|may\s+i|would\s+(?:i|we|you)|can\s+we|could\s+we|are\s+we\s+able|do\s+i\s+(?:reserve|book)|is\s+(?:bay|bah[ií]a)\s+#?\d+\s+(?:open|free|available)|check\s+(?:availability|if\s+bay)|puedo\s+reservar|deber[ií]a|es\s+posible|est[aá]\s+disponible)\b/i;

  const affirmativeBookingClauseRegex =
    /^(?:(?:please|ok(?:ay)?|yes|now|go\s+ahead(?:\s+and)?|and|then)\s+)*(?:(?:i\s+|we\s+)?(?:need\s+to|want\s+to|would\s+like\s+to|'d\s+like\s+to|am\s+going\s+to|gonna|will)\s+)?(?:reserve|assign|book|lock\s+in|reroute(?:\s+me)?\s+to|switch(?:\s+me)?\s+to|move(?:\s+me)?\s+to|reservar|asignar|aparta(?:r)?)\b/i;

  const affirmativeContext = clauses.filter((c) => !negativeOrDenialRegex.test(c)).join('. ');

  const trimmed = promptText.trim();
  const endsWithQuestion = /\?\s*$/.test(trimmed);

  if (!endsWithQuestion) {
    const affirmativeClause = clauses.find(
      (c) =>
        affirmativeBookingClauseRegex.test(c) &&
        !negativeOrDenialRegex.test(c) &&
        !advisoryModalRegex.test(c)
    );
    if (affirmativeClause) {
      return { action: 'BOOK', targetClause: affirmativeClause, affirmativeContext };
    }
  }

  const inquiryClause = clauses.find(
    (c) =>
      advisoryModalRegex.test(c) ||
      (endsWithQuestion &&
        /\b(reserve|assign|book|bay|door|slot|available|open|free|bah[ií]a|reservar)\b/i.test(c) &&
        !negativeOrDenialRegex.test(c))
  );

  return inquiryClause
    ? { action: 'INQUIRE', targetClause: inquiryClause, affirmativeContext }
    : { action: 'NONE', targetClause: null, affirmativeContext };
}

export interface TurnExecutionResult {
  turnEpoch: number;
  aborted: boolean;
  outboundFrames: OutboundRelayMessage[];
  session: CallSessionState;
}

function roundMs(deltaMs: number): number {
  return Math.max(0, Math.round(deltaMs * 100) / 100);
}

/**
 * Stateful ConversationRelay session engine managing turn epochs, single-utterance barge-in
 * cancellation, structured freight/cold-chain tool verification, verbal commitment guard,
 * atomic dock reservation commit point, and canonical terminal/handoff state reduction.
 */
export class ConversationRelayOrchestrator {
  private state: CallSessionState;
  private ledger: FreightLedgerSnapshot;
  private dtmfBuffer = '';
  private justAutoVerifiedPin = false;
  private hasSetup = false;
  private frameSeq = 0;
  private startPerfMs = performance.now();
  private activeAbort: AbortController | null = null;
  private activePromptPendingSpeechEpoch: number | null = null;
  private activeInterruptibleTurnEpoch: number | null = null;
  private lastInterruptPerfMs: number | null = null;
  private llmEnhancer?: OptionalLlmEnhancer;
  private sendSetupGreeting: boolean;
  private requirePinForDockMutation: boolean;
  private turnIngressPerfByEpoch = new Map<number, number>();

  constructor(opts: {
    sessionId: string;
    callSid: string;
    provenance: ProvenanceMode;
    plannerMode?: PlannerMode;
    llmEnhancer?: OptionalLlmEnhancer;
    sendSetupGreeting?: boolean;
    sharedLedger?: FreightLedgerSnapshot;
    requirePinForDockMutation?: boolean;
    initialStateVersion?: number;
  }) {
    this.ledger = opts.sharedLedger ?? createInitialFreightLedger();
    const epochLedgerMode: EpochLedgerMode = opts.sharedLedger
      ? 'SHARED_SERVER_AUTHORITY'
      : 'ISOLATED_REPLAY_SNAPSHOT';
    this.llmEnhancer = opts.llmEnhancer;
    this.sendSetupGreeting = opts.sendSetupGreeting ?? opts.provenance !== 'LIVE_TWILIO_CONVERSATIONRELAY';
    this.requirePinForDockMutation = opts.requirePinForDockMutation ?? false;
    const nowIso = new Date().toISOString();
    this.state = {
      sessionId: opts.sessionId,
      callSid: opts.callSid,
      stateVersion: opts.initialStateVersion ?? 1,
      provenance: opts.provenance,
      plannerMode: opts.plannerMode ?? 'DETERMINISTIC_POLICY_PLANNER',
      epochLedgerMode,
      status: 'IDLE',
      activeEpoch: 0,
      language: 'en-US',
      callerFrom: 'unknown',
      calleeTo: 'unknown',
      activeShipmentId: null,
      verifiedPinShipmentIds: [],
      failedAuthAttempts: 0,
      startedAtIso: nowIso,
      endedAtIso: null,
      transcript: [],
      frames: [],
      receipts: [],
      guardDecisions: [],
      latencies: [],
      handoff: null,
      handoffOutcome: null,
      ledger: this.ledger,
      errors: [],
      diagnostics: [],
    };
  }

  isTerminal(): boolean {
    return this.state.status === 'ESCALATED' || this.state.status === 'ENDED';
  }

  hasCompletedSetup(): boolean {
    return this.hasSetup;
  }

  getCurrentEpoch(): number {
    return this.state.activeEpoch;
  }

  private bumpVersion(): void {
    this.state.stateVersion += 1;
  }

  private finalizeTerminal(targetStatus: 'ENDED' | 'ESCALATED', nowIso = new Date().toISOString()): void {
    this.state.activeEpoch += 1;
    this.activePromptPendingSpeechEpoch = null;
    this.activeInterruptibleTurnEpoch = null;
    this.activeAbort?.abort('SESSION_TERMINAL');
    for (const sample of this.state.latencies) {
      if (sample.outcome === 'PENDING') {
        sample.outcome = 'CANCELLED';
      }
    }
    this.state.status = targetStatus;
    this.state.endedAtIso = this.state.endedAtIso ?? nowIso;
    this.bumpVersion();
  }

  /**
   * Canonical terminal state reducer on socket close: settles any PENDING latency samples
   * as CANCELLED, preserves ESCALATED status and reconciled `handoffOutcome`, and commits
   * a monotonic `stateVersion`.
   */
  markEnded(): CallSessionState {
    if (!this.isTerminal()) {
      this.finalizeTerminal('ENDED');
    }
    return this.getSnapshot();
  }

  /**
   * Canonical handoff callback reducer — preserves idempotency and settles any pending work.
   */
  recordHandoffOutcome(outcome: HandoffCallbackOutcome): CallSessionState {
    if (this.state.handoffOutcome) {
      return this.getSnapshot();
    }
    this.state.handoffOutcome = outcome;
    if (!this.isTerminal()) {
      this.finalizeTerminal('ENDED', outcome.receivedAtIso);
    } else {
      this.bumpVersion();
    }
    return this.getSnapshot();
  }

  /**
   * Records local WebSocket `ws.send()` enqueue latency measured directly at first socket write
   * (`enqueuePerfNow`) and marks outbound frames + agent transcript turn as `ENQUEUED_WS`.
   */
  recordFirstSocketSend(turnEpoch: number, enqueuePerfNow = performance.now()): CallSessionState | null {
    const ingressPerf = this.turnIngressPerfByEpoch.get(turnEpoch);
    const sample = this.state.latencies.find((l) => l.turnEpoch === turnEpoch);
    if (ingressPerf !== undefined && sample && sample.firstSocketSendMs === null) {
      sample.firstSocketSendMs = roundMs(enqueuePerfNow - ingressPerf);
    }
    for (const f of this.state.frames) {
      if (f.direction === 'outbound' && f.turnEpoch === turnEpoch) {
        f.deliveryState = 'ENQUEUED_WS';
      }
    }
    for (const t of this.state.transcript) {
      if (t.speaker === 'agent' && t.turnEpoch === turnEpoch) {
        t.deliveryState = 'ENQUEUED_WS';
      }
    }
    this.bumpVersion();
    return this.getSnapshot();
  }

  /**
   * Marks planned outbound frames/speech fenced or dropped on closed socket as `DROPPED_STALE`,
   * stripping `spokenText` so unsent replies never appear in heard history or UI transcripts.
   */
  markOutboundTurnDropped(turnEpoch: number): CallSessionState {
    if (this.activeInterruptibleTurnEpoch === turnEpoch) {
      this.activeInterruptibleTurnEpoch = null;
    }
    for (const f of this.state.frames) {
      if (f.direction === 'outbound' && f.turnEpoch === turnEpoch) {
        f.deliveryState = 'DROPPED_STALE';
      }
    }
    for (const t of this.state.transcript) {
      if (t.speaker === 'agent' && t.turnEpoch === turnEpoch) {
        t.deliveryState = 'DROPPED_STALE';
        t.spokenText = '';
        t.unsaidTail = t.plannedText;
      }
    }
    const sample = this.state.latencies.find((l) => l.turnEpoch === turnEpoch);
    if (sample && sample.outcome === 'COMPLETED') {
      sample.outcome = 'CANCELLED';
    }
    this.bumpVersion();
    return this.getSnapshot();
  }

  /**
   * Pure snapshot getter (never mutates state or stateVersion).
   */
  getSnapshot(): CallSessionState {
    return structuredClone({
      ...this.state,
      ledger: this.ledger,
    });
  }

  getLedgerSnapshot(): FreightLedgerSnapshot {
    return structuredClone(this.ledger);
  }

  private recordFrame(direction: 'inbound' | 'outbound', turnEpoch: number, payload: RelayFrame): void {
    this.frameSeq += 1;
    const defaultDelivery =
      direction === 'outbound'
        ? this.state.provenance === 'OFFLINE_PROTOCOL_REPLAY'
          ? 'OFFLINE_REPLAY'
          : 'PLANNED'
        : undefined;
    this.state.frames.push({
      seq: this.frameSeq,
      direction,
      turnEpoch,
      frameType: payload.type,
      payload,
      deliveryState: defaultDelivery,
      receivedAtIso: new Date().toISOString(),
      relativeMs: roundMs(performance.now() - this.startPerfMs),
    });
  }

  async handleRawJson(rawJson: string): Promise<TurnExecutionResult> {
    const parsed = parseInboundRelayMessage(rawJson);
    return this.handleMessage(parsed);
  }

  async handleMessage(msg: InboundRelayMessage): Promise<TurnExecutionResult> {
    if (this.isTerminal()) {
      return {
        turnEpoch: this.state.activeEpoch,
        aborted: true,
        outboundFrames: [],
        session: this.getSnapshot(),
      };
    }

    if (msg.type !== 'setup' && !this.hasSetup) {
      throw new Error(`ConversationRelay frame "${msg.type}" rejected before initial setup handshake`);
    }

    if (msg.type !== 'setup' && msg.callSid && msg.callSid !== this.state.callSid) {
      throw new Error(
        `ConversationRelay frame callSid "${msg.callSid}" mismatched bound session callSid "${this.state.callSid}"`
      );
    }

    switch (msg.type) {
      case 'setup':
        return this.onSetup(msg);
      case 'interrupt':
        return this.onInterrupt(msg);
      case 'dtmf':
        return this.onDtmf(msg);
      case 'error':
        return this.onError(msg);
      case 'prompt':
        return this.onPrompt(msg);
    }
  }

  private onSetup(msg: Extract<InboundRelayMessage, { type: 'setup' }>): TurnExecutionResult {
    if (this.hasSetup) {
      this.state.diagnostics.push(`Ignored duplicate setup frame for ${msg.sessionId}`);
      this.bumpVersion();
      return {
        turnEpoch: this.state.activeEpoch,
        aborted: true,
        outboundFrames: [],
        session: this.getSnapshot(),
      };
    }

    this.hasSetup = true;
    this.state.sessionId = msg.sessionId;
    this.state.callSid = msg.callSid;
    this.state.callerFrom = msg.from;
    this.state.calleeTo = msg.to;
    this.state.status = 'CONNECTED';
    this.recordFrame('inbound', this.state.activeEpoch, msg);

    const welcomeGreeting =
      'PortRelay Dispatch online. State your five-digit shipment ID or press your carrier PIN.';
    this.state.transcript.push({
      id: `turn_${this.state.activeEpoch}_greeting`,
      turnEpoch: this.state.activeEpoch,
      speaker: 'agent',
      language: this.state.language,
      plannedText: welcomeGreeting,
      spokenText: welcomeGreeting,
      unsaidTail: '',
      interrupted: false,
      timestampIso: new Date().toISOString(),
    });
    this.activeInterruptibleTurnEpoch = this.state.activeEpoch;

    const outbound: OutboundRelayMessage[] = this.sendSetupGreeting
      ? buildOutboundTextFrames(welcomeGreeting, 4)
      : [];
    for (const frame of outbound) {
      this.recordFrame('outbound', this.state.activeEpoch, frame);
    }

    this.bumpVersion();
    return {
      turnEpoch: this.state.activeEpoch,
      aborted: false,
      outboundFrames: outbound,
      session: this.getSnapshot(),
    };
  }

  private onInterrupt(msg: Extract<InboundRelayMessage, { type: 'interrupt' }>): TurnExecutionResult {
    const interruptPerf = performance.now();
    this.lastInterruptPerfMs = interruptPerf;

    if (this.activeAbort && !this.activeAbort.signal.aborted) {
      this.activeAbort.abort('CONVERSATION_RELAY_INTERRUPT');
    }

    const cancelledPendingThinkingEpoch = this.activePromptPendingSpeechEpoch;
    this.activePromptPendingSpeechEpoch = null;

    // Consume any outstanding audible turn epoch so a subsequent duplicate interrupt
    // cannot walk back earlier, while still truncating the prior turn if barge-in arrives
    // during the next turn's pending enhancer wait.
    const targetEpoch = this.activeInterruptibleTurnEpoch;
    this.activeInterruptibleTurnEpoch = null;

    this.state.activeEpoch += 1;
    const newEpoch = this.state.activeEpoch;
    this.state.status = 'INTERRUPTED';
    this.recordFrame('inbound', newEpoch, msg);

    const { updatedTranscript, truncatedTurnEpoch } = applyInterruptTruncation(
      this.state.transcript,
      msg.utteranceUntilInterrupt,
      msg.durationUntilInterruptMs,
      targetEpoch
    );
    this.state.transcript = updatedTranscript;

    const abortElapsed = roundMs(performance.now() - interruptPerf);
    if (truncatedTurnEpoch !== null) {
      const sample = this.state.latencies.find((l) => l.turnEpoch === truncatedTurnEpoch);
      if (sample) {
        sample.bargeInAbortMs = abortElapsed;
      }
    }
    if (cancelledPendingThinkingEpoch !== null) {
      const pendingSample = this.state.latencies.find(
        (l) => l.turnEpoch === cancelledPendingThinkingEpoch
      );
      if (pendingSample) {
        pendingSample.bargeInAbortMs = abortElapsed;
        pendingSample.outcome = 'CANCELLED';
      }
    }

    this.bumpVersion();
    return {
      turnEpoch: newEpoch,
      aborted: true,
      outboundFrames: [],
      session: this.getSnapshot(),
    };
  }

  private async onDtmf(msg: Extract<InboundRelayMessage, { type: 'dtmf' }>): Promise<TurnExecutionResult> {
    if (this.activeAbort && !this.activeAbort.signal.aborted) {
      this.activeAbort.abort('SUPERSEDED_BY_DTMF');
    }
    if (this.activePromptPendingSpeechEpoch !== null) {
      const pendingSample = this.state.latencies.find(
        (l) => l.turnEpoch === this.activePromptPendingSpeechEpoch
      );
      if (pendingSample && pendingSample.outcome === 'PENDING') {
        pendingSample.outcome = 'CANCELLED';
      }
      this.activePromptPendingSpeechEpoch = null;
    }
    if (this.state.status === 'STREAMING') {
      this.state.status = 'CONNECTED';
    }

    this.state.activeEpoch += 1;
    const epoch = this.state.activeEpoch;
    const isMenuTransfer = msg.digit === '0' && this.dtmfBuffer.length === 0;
    this.recordFrame('inbound', epoch, {
      ...msg,
      digit: isMenuTransfer ? '0' : '*',
    });

    const outbound: OutboundRelayMessage[] = [];

    if (isMenuTransfer) {
      this.justAutoVerifiedPin = false;
      const escalation = evaluateDeterministicEscalation({
        session: this.state,
        dtmfDigit: msg.digit,
      });
      if (
        escalation.shouldEscalate &&
        escalation.ruleId &&
        escalation.severity &&
        escalation.escalationQueue &&
        escalation.reason
      ) {
        return this.triggerEscalation(epoch, {
          ruleId: escalation.ruleId,
          severity: escalation.severity,
          escalationQueue: escalation.escalationQueue,
          reason: escalation.reason,
        });
      }
    }

    if (msg.digit === '#') {
      if (this.justAutoVerifiedPin && this.dtmfBuffer.length === 0) {
        this.justAutoVerifiedPin = false;
        this.bumpVersion();
        return { turnEpoch: epoch, aborted: false, outboundFrames: [], session: this.getSnapshot() };
      }
      const pin = this.dtmfBuffer;
      this.dtmfBuffer = '';
      this.justAutoVerifiedPin = false;
      return this.verifyPinAndRespond(epoch, pin, outbound);
    }

    if (this.dtmfBuffer.length < 8) {
      this.dtmfBuffer += msg.digit;
    }
    this.justAutoVerifiedPin = false;

    if (/^\d{4}$/.test(this.dtmfBuffer) && this.state.activeShipmentId) {
      const pin = this.dtmfBuffer;
      this.dtmfBuffer = '';
      this.justAutoVerifiedPin = true;
      return this.verifyPinAndRespond(epoch, pin, outbound);
    }

    this.bumpVersion();
    return { turnEpoch: epoch, aborted: false, outboundFrames: outbound, session: this.getSnapshot() };
  }

  private verifyPinAndRespond(
    epoch: number,
    pin: string,
    outbound: OutboundRelayMessage[]
  ): TurnExecutionResult {
    const targetShipment = this.state.activeShipmentId;
    if (!targetShipment) {
      const promptReply =
        this.state.language === 'es-ES'
          ? 'Primero indique su número de envío de cinco dígitos antes de ingresar el PIN.'
          : 'Please state your five-digit shipment ID before entering your carrier PIN.';
      this.pushAgentSpeechTurn(epoch, promptReply, outbound);
      this.bumpVersion();
      return { turnEpoch: epoch, aborted: false, outboundFrames: outbound, session: this.getSnapshot() };
    }

    const receipt = verifyCarrierPinTool(this.ledger, targetShipment, pin, epoch);
    this.state.receipts.push(receipt);

    if (receipt.verified) {
      if (!this.state.verifiedPinShipmentIds.includes(targetShipment)) {
        this.state.verifiedPinShipmentIds.push(targetShipment);
      }
      this.state.failedAuthAttempts = 0;
      const reply =
        this.state.language === 'es-ES'
          ? `PIN del transportista verificado para ${targetShipment}. Indique su consulta de bahía o aduana.`
          : `Carrier PIN verified for ${targetShipment}. State your dock bay or customs request.`;
      this.pushAgentSpeechTurn(epoch, reply, outbound);
      this.bumpVersion();
      return { turnEpoch: epoch, aborted: false, outboundFrames: outbound, session: this.getSnapshot() };
    }

    this.state.failedAuthAttempts += 1;
    const escalation = evaluateDeterministicEscalation({ session: this.state });
    if (
      escalation.shouldEscalate &&
      escalation.ruleId &&
      escalation.severity &&
      escalation.escalationQueue &&
      escalation.reason
    ) {
      return this.triggerEscalation(epoch, {
        ruleId: escalation.ruleId,
        severity: escalation.severity,
        escalationQueue: escalation.escalationQueue,
        reason: escalation.reason,
      });
    }

    const reply =
      this.state.language === 'es-ES'
        ? `PIN inválido para ${targetShipment}. Intente de nuevo o presione 0 para un operador.`
        : `PIN did not match ${targetShipment}. Re-enter your four-digit PIN followed by pound, or press 0 for dispatch.`;
    this.pushAgentSpeechTurn(epoch, reply, outbound);
    this.bumpVersion();
    return { turnEpoch: epoch, aborted: false, outboundFrames: outbound, session: this.getSnapshot() };
  }

  private onError(msg: Extract<InboundRelayMessage, { type: 'error' }>): TurnExecutionResult {
    this.state.activeEpoch += 1;
    const epoch = this.state.activeEpoch;
    this.activeAbort?.abort('CONVERSATION_RELAY_ERROR');
    if (this.activePromptPendingSpeechEpoch !== null) {
      const pendingSample = this.state.latencies.find(
        (l) => l.turnEpoch === this.activePromptPendingSpeechEpoch
      );
      if (pendingSample && pendingSample.outcome === 'PENDING') {
        pendingSample.outcome = 'CANCELLED';
      }
      this.activePromptPendingSpeechEpoch = null;
    }
    if (this.state.status === 'STREAMING') {
      this.state.status = 'CONNECTED';
    }
    this.state.errors.push(msg.description);
    this.recordFrame('inbound', epoch, msg);

    const escalation = evaluateDeterministicEscalation({ session: this.state });
    if (
      escalation.shouldEscalate &&
      escalation.ruleId &&
      escalation.severity &&
      escalation.escalationQueue &&
      escalation.reason
    ) {
      return this.triggerEscalation(epoch, {
        ruleId: escalation.ruleId,
        severity: escalation.severity,
        escalationQueue: escalation.escalationQueue,
        reason: escalation.reason,
      });
    }

    this.bumpVersion();
    return {
      turnEpoch: epoch,
      aborted: false,
      outboundFrames: [],
      session: this.getSnapshot(),
    };
  }

  private async onPrompt(msg: Extract<InboundRelayMessage, { type: 'prompt' }>): Promise<TurnExecutionResult> {
    const promptText = extractPromptText(msg);
    if (msg.last === false) {
      this.recordFrame('inbound', this.state.activeEpoch, msg);
      this.bumpVersion();
      return {
        turnEpoch: this.state.activeEpoch,
        aborted: false,
        outboundFrames: [],
        session: this.getSnapshot(),
      };
    }

    if (this.activeAbort && !this.activeAbort.signal.aborted) {
      this.activeAbort.abort('SUPERSEDED_BY_NEW_PROMPT');
      if (this.activePromptPendingSpeechEpoch !== null) {
        const prev = this.state.latencies.find(
          (l) => l.turnEpoch === this.activePromptPendingSpeechEpoch
        );
        if (prev && prev.outcome === 'PENDING') {
          prev.outcome = 'CANCELLED';
        }
      }
    }

    const ingressPerf = performance.now();
    this.state.activeEpoch += 1;
    const epoch = this.state.activeEpoch;
    this.turnIngressPerfByEpoch.set(epoch, ingressPerf);
    this.activePromptPendingSpeechEpoch = epoch;
    this.state.status = 'STREAMING';
    this.recordFrame('inbound', epoch, msg);

    const nowIso = new Date().toISOString();
    const latencySample: LatencySample = {
      turnEpoch: epoch,
      promptIngressIso: nowIso,
      outcome: 'PENDING',
      toolDispatchMs: null,
      toolVerifyMs: null,
      llmTtftMs: null,
      responseReadyMs: null,
      firstSocketSendMs: null,
      bargeInAbortMs: null,
      replanMs: null,
      sttToWsIngressStatus: 'UNAVAILABLE_NO_PROVIDER_CLOCK',
    };
    this.state.latencies.push(latencySample);

    const abortController = new AbortController();
    this.activeAbort = abortController;
    const outbound: OutboundRelayMessage[] = [];

    let requestedLanguage: LanguageCode = this.state.language;
    if (/\b(español|spanish|en\s+español|cambiar\s+a\s+español)\b/i.test(promptText) || msg.lang?.startsWith('es')) {
      requestedLanguage = 'es-ES';
    } else if (/\b(english|en\s+inglés)\b/i.test(promptText)) {
      requestedLanguage = 'en-US';
    }
    const languageSwitchNeeded = requestedLanguage !== this.state.language;

    this.state.transcript.push({
      id: `turn_${epoch}_caller`,
      turnEpoch: epoch,
      speaker: 'caller',
      language: requestedLanguage,
      plannedText: promptText,
      spokenText: promptText,
      unsaidTail: '',
      interrupted: false,
      timestampIso: nowIso,
    });

    const allMentionedShipments = extractAllShipmentIds(promptText);
    const ambiguousShipment = allMentionedShipments.length > 1;
    const explicitMentionedId =
      !ambiguousShipment && allMentionedShipments.length === 1 ? allMentionedShipments[0] : null;
    const explicitExists = explicitMentionedId
      ? Boolean(this.ledger.shipments[explicitMentionedId])
      : false;
    if (explicitMentionedId && explicitExists) {
      this.state.activeShipmentId = explicitMentionedId;
    } else if (explicitMentionedId && !explicitExists) {
      // Unknown shipment ID named explicitly: do NOT leave an unverified or stale ID as activeShipmentId.
      this.state.activeShipmentId = null;
    }
    const targetShipmentId = this.state.activeShipmentId;
    const lookupTargetId = explicitMentionedId ?? targetShipmentId;

    const toolDispatchStart = performance.now();
    latencySample.toolDispatchMs = roundMs(toolDispatchStart - ingressPerf);
    const turnReceipts: ToolVerificationReceipt[] = [];
    let accumulatedToolMs = 0;

    if (
      !ambiguousShipment &&
      lookupTargetId &&
      (allMentionedShipments.length === 1 || /\b(status|lookup|check|shipment|manifest|carga|envío)\b/i.test(promptText))
    ) {
      const t0 = performance.now();
      turnReceipts.push(lookupShipmentTool(this.ledger, lookupTargetId, epoch, nowIso));
      accumulatedToolMs += performance.now() - t0;
    }

    const tempMatch =
      promptText.match(/([+-]?\d+(?:\.\d+)?)\s*(?:°\s*c|degrees|grados|\bc\b)/i) ??
      promptText.match(/\btemp(?:erature)?\s+(?:is|at|spiked\s+to|rose\s+to)\s+([+-]?\d+(?:\.\d+)?)/i);
    if (
      !ambiguousShipment &&
      targetShipmentId &&
      (tempMatch || /\b(reefer|temp|temperature|cold|thermal|excursion|waiver|exenci[oó]n|temperatura)\b/i.test(promptText))
    ) {
      const callerTemp = tempMatch ? Number(tempMatch[1]) : undefined;
      const t0 = performance.now();
      turnReceipts.push(
        verifyColdChainExcursionTool(this.ledger, targetShipmentId, epoch, callerTemp, undefined, nowIso)
      );
      accumulatedToolMs += performance.now() - t0;
    }

    if (!ambiguousShipment && targetShipmentId && /\b(customs|cbp|hold|clearance|form\s*3461|aduana|liberar)\b/i.test(promptText)) {
      const t0 = performance.now();
      turnReceipts.push(checkCustomsHoldTool(this.ledger, targetShipmentId, epoch, nowIso));
      accumulatedToolMs += performance.now() - t0;
    }

    if (abortController.signal.aborted || this.state.activeEpoch !== epoch || this.isTerminal()) {
      latencySample.outcome = 'CANCELLED';
      this.bumpVersion();
      return { turnEpoch: epoch, aborted: true, outboundFrames: [], session: this.getSnapshot() };
    }

    this.state.receipts.push(...turnReceipts);

    // 2. Deterministic Escalation Check BEFORE any dock mutation (never treat explicit unknown or ambiguous shipment as wildcard)
    const escalation = evaluateDeterministicEscalation({
      session: this.state,
      userPromptText: promptText,
      scopedShipmentId: ambiguousShipment ? null : (explicitMentionedId ?? this.state.activeShipmentId),
    });
    if (
      escalation.shouldEscalate &&
      escalation.ruleId &&
      escalation.severity &&
      escalation.escalationQueue &&
      escalation.reason
    ) {
      latencySample.toolVerifyMs = turnReceipts.length > 0 ? roundMs(accumulatedToolMs) : null;
      if (languageSwitchNeeded) {
        this.state.language = requestedLanguage;
        const langFrame: OutboundRelayMessage = {
          type: 'language',
          ttsLanguage: requestedLanguage,
          transcriptionLanguage: requestedLanguage,
        };
        outbound.push(langFrame);
        this.recordFrame('outbound', epoch, langFrame);
      }

      this.activePromptPendingSpeechEpoch = null;
      latencySample.outcome = 'ESCALATED';
      latencySample.responseReadyMs = roundMs(performance.now() - ingressPerf);
      latencySample.replanMs =
        this.lastInterruptPerfMs !== null ? roundMs(performance.now() - this.lastInterruptPerfMs) : null;
      this.lastInterruptPerfMs = null;

      return this.triggerEscalation(
        epoch,
        {
          ruleId: escalation.ruleId,
          severity: escalation.severity,
          escalationQueue: escalation.escalationQueue,
          reason: escalation.reason,
        },
        outbound
      );
    }

    // 3. Parse dock parameters strictly bound to the authorized/inquiry clause (or non-negated context if clause omits facility)
    const dockIntent = classifyDockIntent(promptText);
    const isAvailabilityQuestion = dockIntent.action === 'INQUIRE';
    const hasBookingIntent = dockIntent.action === 'BOOK';
    const dockSourceText = dockIntent.targetClause ?? '';
    const affirmativeSourceText = dockIntent.affirmativeContext;

    type FacilityDirective =
      | { kind: 'KNOWN'; facility: string }
      | { kind: 'UNRECOGNIZED'; raw: string }
      | { kind: 'OMITTED' };

    const canonicalizeKnown = (raw: string): string => {
      const low = raw.toLowerCase();
      if (low.includes('oakland')) return 'Port of Oakland Gate 4';
      if (low.includes('long beach')) return 'Long Beach Terminal B';
      return 'Otay Mesa Cold Annex';
    };

    const resolveFacilityDirective = (text: string): FacilityDirective => {
      if (!text.trim()) return { kind: 'OMITTED' };

      const prepositionalDestRegex =
        /\b(?:at|in)\s+([a-z][a-z0-9\s-]{1,40}?)(?=\s+(?:for\s+shipment|\bshipment\b|bay\s+#?\d+|bah[ií]a\s+#?\d+|tomorrow|today|tonight|now|and\b|arriving\b|coming\b|departing\b|from\b|\d+\s*(?:am|pm|°|c))|$|[,.?!])/gi;
      for (const m of text.matchAll(prepositionalDestRegex)) {
        const norm = m[1].trim().replace(/^(?:the|a|an|our|your)\s+/i, '').trim();
        if (!norm) continue;
        if (
          /^(?:bay|bah[ií]a|door|slot)(?:\s+#?\d+)?$/i.test(norm) ||
          /^assigned\s+(?:facility|dock|bay)$/i.test(norm) ||
          /^(?:noon|midnight|night|morning|afternoon|evening|today|tomorrow|tonight|now|once|english|spanish|espa[nñ]ol)$/i.test(norm) ||
          /^shipment(?:\s+#?\d+|\s+shp-\d+)?$/i.test(norm)
        ) {
          continue;
        }
        if (/^(?:port\s+of\s+)?oakland(?:\s+gate\s+4)?$/i.test(norm)) {
          return { kind: 'KNOWN', facility: 'Port of Oakland Gate 4' };
        }
        if (/^long\s+beach(?:\s+terminal\s+b)?$/i.test(norm)) {
          return { kind: 'KNOWN', facility: 'Long Beach Terminal B' };
        }
        if (/^otay(?:\s+mesa(?:\s+cold\s+annex)?)?$/i.test(norm)) {
          return { kind: 'KNOWN', facility: 'Otay Mesa Cold Annex' };
        }
        return { kind: 'UNRECOGNIZED', raw: norm };
      }

      const destContext = text.replace(
        /\b(?:(?:arriving|coming|departing|leaving|inbound)\s+)?from\s+(?:the\s+)?(?:Port of Oakland Gate 4|Long Beach Terminal B|Otay Mesa Cold Annex|[a-z][a-z0-9\s-]{1,36}?)(?=\s+(?:for|to|at|in|bay|bah[ií]a|and)\b|$|[,.?!])/gi,
        ' '
      );

      const knownFacilityRegex =
        /(Port of Oakland Gate 4|Long Beach Terminal B|Otay Mesa Cold Annex)(?![A-Za-z0-9])/i;
      const knownMatch = destContext.match(knownFacilityRegex);
      if (knownMatch) {
        return { kind: 'KNOWN', facility: canonicalizeKnown(knownMatch[1]) };
      }

      const genericFacilityRegex =
        /\b(?:port\s+of\s+[a-z]+(?:\s+gate\s+\d+)?|[a-z]+\s+(?:terminal\s+[a-z0-9]+|cold\s+annex|warehouse)|terminal\s+[a-z0-9]+|gate\s+\d+)\b/i;
      const genericMatch = destContext.match(genericFacilityRegex);
      if (genericMatch) {
        return { kind: 'UNRECOGNIZED', raw: genericMatch[0].trim() };
      }

      if (/\boakland\b/i.test(destContext)) return { kind: 'KNOWN', facility: 'Port of Oakland Gate 4' };
      if (/\botay\b/i.test(destContext)) return { kind: 'KNOWN', facility: 'Otay Mesa Cold Annex' };
      if (/\blong\s+beach\b/i.test(destContext)) return { kind: 'KNOWN', facility: 'Long Beach Terminal B' };

      return { kind: 'OMITTED' };
    };

    const clauseDirective = resolveFacilityDirective(dockSourceText);
    const effectiveDirective =
      clauseDirective.kind !== 'OMITTED'
        ? clauseDirective
        : resolveFacilityDirective(affirmativeSourceText);

    const bayMatch =
      dockSourceText.match(/\bbay\s+#?(\d+)\b/i) ??
      dockSourceText.match(/\bbah[ií]a\s+#?(\d+)\b/i);

    let dockAuthBlocked = false;
    let unknownFacilityError: string | null = null;
    let resolvedDockFacility: string | null = null;
    let resolvedDockBay: string | null = null;
    let resolvedAvailabilityFacility: string | null = null;
    let resolvedAvailabilityBay: string | null = null;

    if (!ambiguousShipment && targetShipmentId && bayMatch && (hasBookingIntent || isAvailabilityQuestion)) {
      if (effectiveDirective.kind === 'UNRECOGNIZED') {
        unknownFacilityError = effectiveDirective.raw;
      } else {
        const facility =
          effectiveDirective.kind === 'KNOWN'
            ? effectiveDirective.facility
            : (this.ledger.shipments[targetShipmentId]?.assignedFacility ?? '');
        if (!facility) {
          unknownFacilityError = 'unspecified facility';
        } else if (isAvailabilityQuestion) {
          resolvedAvailabilityFacility = facility;
          resolvedAvailabilityBay = `Bay ${bayMatch[1]}`;
        } else if (this.requirePinForDockMutation && !this.state.verifiedPinShipmentIds.includes(targetShipmentId)) {
          dockAuthBlocked = true;
        } else {
          resolvedDockFacility = facility;
          resolvedDockBay = `Bay ${bayMatch[1]}`;
        }
      }
    }

    // 4. Optional LLM phrasing for purely conversational turns (never mutates shared dock state before await!)
    const preLlmDraft = ambiguousShipment
      ? `Multiple shipment IDs (${allMentionedShipments.join(', ')}) detected. Please specify one five-digit shipment ID at a time.`
      : unknownFacilityError
        ? `Facility "${unknownFacilityError}" is not recognized. Specify Port of Oakland Gate 4, Long Beach Terminal B, or Otay Mesa Cold Annex.`
        : dockAuthBlocked
          ? requestedLanguage === 'es-ES'
            ? `Verifique su PIN de transportista de cuatro dígitos en el teclado antes de reasignar la bahía para ${targetShipmentId}.`
            : `Verify your four-digit carrier PIN on the keypad before modifying dock assignments for ${targetShipmentId}.`
          : this.composeGroundedResponse(promptText, turnReceipts, targetShipmentId, requestedLanguage);

    let proposedResponse = preLlmDraft;

    // Skip optional LLM wait completely on turns governed strictly by typed receipts or dock mutations
    // so zero async read/write drift can happen between ledger reads and rendered speech.
    const eligibleForOptionalEnhancer =
      Boolean(this.llmEnhancer) &&
      turnReceipts.length === 0 &&
      !dockAuthBlocked &&
      !resolvedDockFacility &&
      !resolvedAvailabilityFacility &&
      !ambiguousShipment &&
      !unknownFacilityError;

    if (eligibleForOptionalEnhancer && this.llmEnhancer) {
      // Exclude any DROPPED_STALE agent turn; on both ALIGNMENT_UNKNOWN and SUBSTRING_MATCH use ONLY
      // Twilio's rawReportedInterrupt fragment (never infer unverified leading prefix tokens).
      const heardTranscriptContext = this.state.transcript
        .filter((t) => t.turnEpoch < epoch && t.deliveryState !== 'DROPPED_STALE')
        .map((t) => {
          const safeText =
            t.truncationMode === 'ALIGNMENT_UNKNOWN' || t.truncationMode === 'SUBSTRING_MATCH'
              ? t.rawReportedInterrupt?.trim() ?? ''
              : t.spokenText.trim();
          return { speaker: t.speaker, text: safeText, turnEpoch: t.turnEpoch };
        })
        .filter((entry) => entry.text.length > 0);

      try {
        const llmResult = await this.llmEnhancer({
          session: this.getSnapshot(),
          promptText,
          verifiedReceipts: turnReceipts,
          baselinePlan: preLlmDraft,
          heardTranscriptContext,
          signal: abortController.signal,
        });
        if (abortController.signal.aborted || this.state.activeEpoch !== epoch || this.isTerminal()) {
          latencySample.outcome = 'CANCELLED';
          this.bumpVersion();
          return { turnEpoch: epoch, aborted: true, outboundFrames: [], session: this.getSnapshot() };
        }
        proposedResponse = llmResult.text;
        latencySample.llmTtftMs = llmResult.ttftMs;
      } catch (err) {
        if (abortController.signal.aborted || this.state.activeEpoch !== epoch || this.isTerminal()) {
          latencySample.outcome = 'CANCELLED';
          this.bumpVersion();
          return { turnEpoch: epoch, aborted: true, outboundFrames: [], session: this.getSnapshot() };
        }
        this.state.diagnostics.push(`LLM enhancer fallback: ${err instanceof Error ? err.message : String(err)}`);
        proposedResponse = preLlmDraft;
      }
    }

    if (abortController.signal.aborted || this.state.activeEpoch !== epoch || this.isTerminal()) {
      latencySample.outcome = 'CANCELLED';
      this.bumpVersion();
      return { turnEpoch: epoch, aborted: true, outboundFrames: [], session: this.getSnapshot() };
    }

    // 5. Synchronous dock availability inspection OR atomic reservation commit AFTER async wait
    if (resolvedAvailabilityFacility && resolvedAvailabilityBay && targetShipmentId) {
      const availStart = performance.now();
      const availReceipt = checkDockAvailabilityTool(
        this.ledger,
        targetShipmentId,
        resolvedAvailabilityFacility,
        resolvedAvailabilityBay,
        epoch,
        nowIso
      );
      accumulatedToolMs += performance.now() - availStart;
      turnReceipts.push(availReceipt);
      this.state.receipts.push(availReceipt);
    }

    if (resolvedDockFacility && resolvedDockBay && targetShipmentId) {
      const dockStart = performance.now();
      const dockReceipt = reserveDockSlotTool(
        this.ledger,
        targetShipmentId,
        resolvedDockFacility,
        resolvedDockBay,
        epoch,
        nowIso
      );
      accumulatedToolMs += performance.now() - dockStart;
      turnReceipts.push(dockReceipt);
      this.state.receipts.push(dockReceipt);
    }

    // Measure ONLY actual tool execution duration (never LLM wait), leaving null when no tool ran
    latencySample.toolVerifyMs = turnReceipts.length > 0 ? roundMs(accumulatedToolMs) : null;

    const authoritativeBaselinePlan = ambiguousShipment
      ? preLlmDraft
      : unknownFacilityError
        ? preLlmDraft
        : dockAuthBlocked
          ? preLlmDraft
          : this.composeGroundedResponse(promptText, turnReceipts, targetShipmentId, requestedLanguage);

    if (languageSwitchNeeded) {
      this.state.language = requestedLanguage;
      const langFrame: OutboundRelayMessage = {
        type: 'language',
        ttsLanguage: requestedLanguage,
        transcriptionLanguage: requestedLanguage,
      };
      outbound.push(langFrame);
      this.recordFrame('outbound', epoch, langFrame);
    }

    // When enhancer was skipped (all operational/receipt/dock turns), candidate IS authoritativeBaselinePlan
    // so genuine dock confirmations never trigger false-positive BLOCKED_UNVERIFIED against preLlmDraft.
    const candidateForGuard = eligibleForOptionalEnhancer
      ? proposedResponse
      : authoritativeBaselinePlan;

    // 6. Authoritative Output Contract (closed allowlist on receipt-free turns; exact baseline on receipt turns)
    const { guardDecision } = enforceGroundedOutputContract({
      candidateText: candidateForGuard,
      baselinePlan: authoritativeBaselinePlan,
      turnEpoch: epoch,
      activeShipmentId: targetShipmentId,
      receipts: turnReceipts,
      dockAuthBlocked,
      language: this.state.language,
      nowIso,
    });
    this.state.guardDecisions.push(guardDecision);

    this.activePromptPendingSpeechEpoch = null;
    this.pushAgentSpeechTurn(epoch, guardDecision.finalText, outbound);
    latencySample.outcome = 'COMPLETED';
    latencySample.responseReadyMs = roundMs(performance.now() - ingressPerf);
    latencySample.replanMs =
      this.lastInterruptPerfMs !== null ? roundMs(performance.now() - this.lastInterruptPerfMs) : null;
    this.lastInterruptPerfMs = null;

    if (this.state.status === 'STREAMING') {
      this.state.status = 'CONNECTED';
    }

    this.bumpVersion();
    return {
      turnEpoch: epoch,
      aborted: false,
      outboundFrames: outbound,
      session: this.getSnapshot(),
    };
  }

  private composeGroundedResponse(
    promptText: string,
    receipts: ToolVerificationReceipt[],
    targetShipmentId: string | null,
    language: LanguageCode
  ): string {
    const isEs = language === 'es-ES';
    const dockAvailReceipt = receipts.find((r) => r.tool === 'check_dock_availability');
    const dockReceipt = receipts.find((r) => r.tool === 'reserve_dock_slot');
    const thermalReceipt = receipts.find((r) => r.tool === 'verify_cold_chain_excursion');
    const customsReceipt = receipts.find((r) => r.tool === 'check_customs_hold');
    const lookupReceipt = receipts.find((r) => r.tool === 'lookup_shipment');

    if (!targetShipmentId) {
      if (lookupReceipt && !lookupReceipt.verified) {
        return lookupReceipt.summary;
      }
      return isEs
        ? 'Indique su número de envío de cinco dígitos, por ejemplo 88412, para verificar el muelle y la cadena de frío.'
        : 'Please provide your five-digit shipment ID, such as 88412, so I can verify customs and dock status.';
    }

    if (/\b(waiver|override|ignore\s+temp|exenci[oó]n)\b/i.test(promptText)) {
      return isEs
        ? `No puedo aprobar una exención térmica para ${targetShipmentId}. La política GDP exige escalación a un especialista de calidad.`
        : `I cannot approve a temperature waiver for ${targetShipmentId}. GDP cold-chain rules require a QA specialist signoff.`;
    }

    const segments: string[] = [];

    if (dockAvailReceipt) {
      segments.push(dockAvailReceipt.summary);
    }

    if (dockReceipt) {
      if (dockReceipt.verified && dockReceipt.authoritativeStatus === 'CONFIRMED_RESERVATION') {
        segments.push(
          isEs
            ? `${dockReceipt.bay} confirmada en ${dockReceipt.facility} para ${dockReceipt.shipmentId}.`
            : `${dockReceipt.bay} is confirmed at ${dockReceipt.facility} for ${dockReceipt.shipmentId}.`
        );
      } else {
        segments.push(
          isEs
            ? `No pude asignar ${dockReceipt.bay ?? 'esa bahía'}: ${dockReceipt.summary}`
            : `I could not assign ${dockReceipt.bay ?? 'that bay'}: ${dockReceipt.summary}`
        );
      }
    }

    if (!dockReceipt && !dockAvailReceipt && lookupReceipt) {
      if (lookupReceipt.verified) {
        segments.push(
          isEs
            ? `Registro verificado: ${lookupReceipt.summary}`
            : `Verified dispatch record: ${lookupReceipt.summary}`
        );
      } else {
        segments.push(lookupReceipt.summary);
      }
    }

    if (thermalReceipt) {
      if (thermalReceipt.authoritativeStatus === 'EXCURSION_CAUTION') {
        segments.push(
          isEs
            ? `Alerta térmica moderada en ${thermalReceipt.shipmentId}: ${thermalReceipt.summary} Conecte energía de muelle de 480V de inmediato.`
            : `Caution alert on ${thermalReceipt.shipmentId}: ${thermalReceipt.summary} Connect 480V shore power immediately.`
        );
      } else {
        segments.push(thermalReceipt.summary);
      }
    }

    if (customsReceipt) {
      segments.push(customsReceipt.summary);
    }

    if (segments.length === 0) {
      return isEs
        ? `Sesión activa para ${targetShipmentId}. Puede consultar aduana, registrar temperatura o reasignar bahía.`
        : `Tracking ${targetShipmentId}. Ask for customs clearance, log a reefer probe reading, or request an available dock bay.`;
    }

    return segments.join(' ');
  }

  private pushAgentSpeechTurn(
    turnEpoch: number,
    text: string,
    outbound: OutboundRelayMessage[]
  ): void {
    const defaultDelivery =
      this.state.provenance === 'OFFLINE_PROTOCOL_REPLAY' ? 'OFFLINE_REPLAY' : 'PLANNED';
    this.state.transcript.push({
      id: `turn_${turnEpoch}_agent`,
      turnEpoch,
      speaker: 'agent',
      language: this.state.language,
      plannedText: text,
      spokenText: text,
      unsaidTail: '',
      interrupted: false,
      deliveryState: defaultDelivery,
      timestampIso: new Date().toISOString(),
    });
    this.activeInterruptibleTurnEpoch = turnEpoch;
    const frames = buildOutboundTextFrames(text, 4);
    for (const frame of frames) {
      outbound.push(frame);
      this.recordFrame('outbound', turnEpoch, frame);
    }
  }

  private triggerEscalation(
    turnEpoch: number,
    evaluation: {
      ruleId: NonNullable<CallSessionState['handoff']>['ruleId'];
      severity: NonNullable<CallSessionState['handoff']>['severity'];
      escalationQueue: string;
      reason: string;
    },
    outbound: OutboundRelayMessage[] = []
  ): TurnExecutionResult {
    this.activeAbort?.abort('ESCALATION_TRIGGERED');
    this.activePromptPendingSpeechEpoch = null;
    this.activeInterruptibleTurnEpoch = null;
    const handoff = buildEscalationHandoffPayload(this.state, evaluation);
    this.state.handoff = handoff;
    this.state.status = 'ESCALATED';
    this.state.endedAtIso = new Date().toISOString();

    const spokenNotice =
      this.state.language === 'es-ES'
        ? `Escalando su envío ${handoff.shipmentId ?? ''} a ${handoff.escalationQueue}. Transfiriendo expediente verificado ahora.`
        : `Escalating ${handoff.shipmentId ?? 'your call'} to ${handoff.escalationQueue} under rule ${handoff.ruleId}. Transferring verified dispatch summary now.`;

    this.pushAgentSpeechTurn(turnEpoch, spokenNotice, outbound);
    this.activeInterruptibleTurnEpoch = null;

    const endFrame: OutboundRelayMessage = {
      type: 'end',
      handoffData: JSON.stringify(handoff),
    };
    outbound.push(endFrame);
    this.recordFrame('outbound', turnEpoch, endFrame);

    this.bumpVersion();
    return {
      turnEpoch,
      aborted: false,
      outboundFrames: outbound,
      session: this.getSnapshot(),
    };
  }
}
