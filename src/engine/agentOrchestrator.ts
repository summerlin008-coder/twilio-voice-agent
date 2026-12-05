import { evaluateCommitmentGuard } from './commitmentGuard.js';
import {
  buildEscalationHandoffPayload,
  evaluateDeterministicEscalation,
} from './escalationEngine.js';
import {
  checkCustomsHoldTool,
  createInitialFreightLedger,
  lookupShipmentTool,
  normalizeShipmentId,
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
  InboundRelayMessage,
  LanguageCode,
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
  signal: AbortSignal;
}) => Promise<LlmTokenPlan>;

export interface TurnExecutionResult {
  turnEpoch: number;
  aborted: boolean;
  outboundFrames: OutboundRelayMessage[];
  session: CallSessionState;
}

/**
 * Stateful ConversationRelay session engine managing turn epochs, mid-utterance barge-in
 * cancellation, structured freight/cold-chain tool verification, verbal commitment guard,
 * and deterministic human handoff.
 */
export class ConversationRelayOrchestrator {
  private state: CallSessionState;
  private ledger: FreightLedgerSnapshot;
  private dtmfBuffer = '';
  private frameSeq = 0;
  private startPerfMs = performance.now();
  private activeAbort: AbortController | null = null;
  private lastInterruptPerfMs: number | null = null;
  private llmEnhancer?: OptionalLlmEnhancer;

  constructor(opts: {
    sessionId: string;
    callSid: string;
    provenance: ProvenanceMode;
    plannerMode?: PlannerMode;
    llmEnhancer?: OptionalLlmEnhancer;
  }) {
    this.ledger = createInitialFreightLedger();
    this.llmEnhancer = opts.llmEnhancer;
    const nowIso = new Date().toISOString();
    this.state = {
      sessionId: opts.sessionId,
      callSid: opts.callSid,
      provenance: opts.provenance,
      plannerMode: opts.plannerMode ?? 'DETERMINISTIC_POLICY_PLANNER',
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
      ledger: this.ledger,
      errors: [],
    };
  }

  getSnapshot(): CallSessionState {
    this.state.ledger = this.ledger;
    return structuredClone(this.state);
  }

  getLedgerSnapshot(): FreightLedgerSnapshot {
    return structuredClone(this.ledger);
  }

  private recordFrame(direction: 'inbound' | 'outbound', turnEpoch: number, payload: RelayFrame): void {
    this.frameSeq += 1;
    this.state.frames.push({
      seq: this.frameSeq,
      direction,
      turnEpoch,
      frameType: payload.type,
      payload,
      receivedAtIso: new Date().toISOString(),
      relativeMs: Math.round((performance.now() - this.startPerfMs) * 100) / 100,
    });
  }

  async handleRawJson(rawJson: string): Promise<TurnExecutionResult> {
    const parsed = parseInboundRelayMessage(rawJson);
    return this.handleMessage(parsed);
  }

  async handleMessage(msg: InboundRelayMessage): Promise<TurnExecutionResult> {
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

    const outbound = buildOutboundTextFrames(welcomeGreeting, 4);
    for (const frame of outbound) {
      this.recordFrame('outbound', this.state.activeEpoch, frame);
    }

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

    // Cancel any in-flight generation immediately and invalidate epoch
    if (this.activeAbort && !this.activeAbort.signal.aborted) {
      this.activeAbort.abort('CONVERSATION_RELAY_INTERRUPT');
    }
    this.state.activeEpoch += 1;
    const newEpoch = this.state.activeEpoch;
    this.state.status = 'INTERRUPTED';
    this.recordFrame('inbound', newEpoch, msg);

    const { updatedTranscript, truncatedTurnEpoch } = applyInterruptTruncation(
      this.state.transcript,
      msg.utteranceUntilInterrupt,
      msg.durationUntilInterruptMs
    );
    this.state.transcript = updatedTranscript;

    const abortElapsed = Math.max(0.2, Math.round((performance.now() - interruptPerf) * 100) / 100);
    if (truncatedTurnEpoch !== null) {
      const sample = this.state.latencies.find((l) => l.turnEpoch === truncatedTurnEpoch);
      if (sample) {
        sample.bargeInAbortMs = abortElapsed;
      }
    }

    return {
      turnEpoch: newEpoch,
      aborted: true,
      outboundFrames: [],
      session: this.getSnapshot(),
    };
  }

  private async onDtmf(msg: Extract<InboundRelayMessage, { type: 'dtmf' }>): Promise<TurnExecutionResult> {
    this.state.activeEpoch += 1;
    const epoch = this.state.activeEpoch;
    this.recordFrame('inbound', epoch, msg);

    const outbound: OutboundRelayMessage[] = [];

    if (msg.digit === '0') {
      const escalation = evaluateDeterministicEscalation({
        session: this.state,
        dtmfDigit: msg.digit,
      });
      if (escalation.shouldEscalate && escalation.ruleId && escalation.severity && escalation.escalationQueue && escalation.reason) {
        return this.triggerEscalation(epoch, {
          ruleId: escalation.ruleId,
          severity: escalation.severity,
          escalationQueue: escalation.escalationQueue,
          reason: escalation.reason,
        });
      }
    }

    if (msg.digit === '#') {
      const pin = this.dtmfBuffer;
      this.dtmfBuffer = '';
      const targetShipment = this.state.activeShipmentId ?? 'SHP-88412';
      const receipt = verifyCarrierPinTool(this.ledger, targetShipment, pin, epoch);
      this.state.receipts.push(receipt);

      let reply: string;
      if (receipt.verified) {
        if (!this.state.verifiedPinShipmentIds.includes(targetShipment)) {
          this.state.verifiedPinShipmentIds.push(targetShipment);
        }
        this.state.failedAuthAttempts = 0;
        reply =
          this.state.language === 'es-ES'
            ? `PIN del transportista verificado para ${targetShipment}. Indique su consulta de bahía o aduana.`
            : `Carrier PIN verified for ${targetShipment}. State your dock bay or customs request.`;
      } else {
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
        reply =
          this.state.language === 'es-ES'
            ? `PIN inválido para ${targetShipment}. Intente de nuevo o presione 0 para un operador.`
            : `PIN did not match ${targetShipment}. Re-enter your four-digit PIN followed by pound, or press 0 for dispatch.`;
      }

      this.pushAgentSpeechTurn(epoch, reply, outbound);
      return { turnEpoch: epoch, aborted: false, outboundFrames: outbound, session: this.getSnapshot() };
    }

    this.dtmfBuffer += msg.digit;
    // Auto-verify once 4 numeric digits are collected if user didn't hit #
    if (/^\d{4}$/.test(this.dtmfBuffer) && this.state.activeShipmentId) {
      const pin = this.dtmfBuffer;
      this.dtmfBuffer = '';
      const receipt = verifyCarrierPinTool(this.ledger, this.state.activeShipmentId, pin, epoch);
      this.state.receipts.push(receipt);
      const reply = receipt.verified
        ? `Carrier PIN verified for ${this.state.activeShipmentId}.`
        : `PIN mismatch on ${this.state.activeShipmentId}. Press 0 for a human dispatcher or retry.`;
      if (receipt.verified) {
        this.state.verifiedPinShipmentIds.push(this.state.activeShipmentId);
        this.state.failedAuthAttempts = 0;
      } else {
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
      }
      this.pushAgentSpeechTurn(epoch, reply, outbound);
    }

    return { turnEpoch: epoch, aborted: false, outboundFrames: outbound, session: this.getSnapshot() };
  }

  private onError(msg: Extract<InboundRelayMessage, { type: 'error' }>): TurnExecutionResult {
    this.state.errors.push(msg.description);
    this.recordFrame('inbound', this.state.activeEpoch, msg);

    const escalation = evaluateDeterministicEscalation({ session: this.state });
    if (
      escalation.shouldEscalate &&
      escalation.ruleId &&
      escalation.severity &&
      escalation.escalationQueue &&
      escalation.reason
    ) {
      return this.triggerEscalation(this.state.activeEpoch, {
        ruleId: escalation.ruleId,
        severity: escalation.severity,
        escalationQueue: escalation.escalationQueue,
        reason: escalation.reason,
      });
    }

    return {
      turnEpoch: this.state.activeEpoch,
      aborted: false,
      outboundFrames: [],
      session: this.getSnapshot(),
    };
  }

  private async onPrompt(msg: Extract<InboundRelayMessage, { type: 'prompt' }>): Promise<TurnExecutionResult> {
    const promptText = extractPromptText(msg);
    // Partial interim prompts (last === false) do not finalize a turn or invoke tools
    if (msg.last === false) {
      this.recordFrame('inbound', this.state.activeEpoch, msg);
      return {
        turnEpoch: this.state.activeEpoch,
        aborted: false,
        outboundFrames: [],
        session: this.getSnapshot(),
      };
    }

    const ingressPerf = performance.now();
    this.state.activeEpoch += 1;
    const epoch = this.state.activeEpoch;
    this.state.status = 'STREAMING';
    this.recordFrame('inbound', epoch, msg);

    const abortController = new AbortController();
    this.activeAbort = abortController;

    const outbound: OutboundRelayMessage[] = [];
    const nowIso = new Date().toISOString();

    // Detect dynamic language switch requests (e.g., Spanish cross-border drivers)
    let switchedLanguage: LanguageCode | null = null;
    if (/\b(español|spanish|en\s+español|cambiar\s+a\s+español)\b/i.test(promptText) || msg.lang?.startsWith('es')) {
      if (this.state.language !== 'es-ES') {
        this.state.language = 'es-ES';
        switchedLanguage = 'es-ES';
      }
    } else if (/\b(english|en\s+inglés)\b/i.test(promptText)) {
      if (this.state.language !== 'en-US') {
        this.state.language = 'en-US';
        switchedLanguage = 'en-US';
      }
    }

    this.state.transcript.push({
      id: `turn_${epoch}_caller`,
      turnEpoch: epoch,
      speaker: 'caller',
      language: this.state.language,
      plannedText: promptText,
      spokenText: promptText,
      unsaidTail: '',
      interrupted: false,
      timestampIso: nowIso,
    });

    if (switchedLanguage) {
      const langFrame: OutboundRelayMessage = {
        type: 'language',
        ttsLanguage: switchedLanguage,
        transcriptionLanguage: switchedLanguage,
      };
      outbound.push(langFrame);
      this.recordFrame('outbound', epoch, langFrame);
    }

    // 1. Structured Tool Dispatch (Strictly bound to active turnEpoch)
    const toolDispatchStart = performance.now();
    const turnReceipts: ToolVerificationReceipt[] = [];

    const mentionedShipment = normalizeShipmentId(promptText);
    if (mentionedShipment) {
      this.state.activeShipmentId = mentionedShipment;
    }
    const targetShipmentId = this.state.activeShipmentId;

    if (targetShipmentId && (mentionedShipment || /\b(status|lookup|check|shipment|manifest|carga|envío)\b/i.test(promptText))) {
      turnReceipts.push(lookupShipmentTool(this.ledger, targetShipmentId, epoch, nowIso));
    }

    // Parse live temperature spike reports (e.g., "+6.2°C" or "8.9 C" or "spiked to 9.4")
    const tempMatch = promptText.match(/([+-]?\d+(?:\.\d+)?)\s*(?:°\s*c|degrees|grados|\bc\b)/i) ??
      promptText.match(/\btemp(?:erature)?\s+(?:is|at|spiked\s+to|rose\s+to)\s+([+-]?\d+(?:\.\d+)?)/i);
    if (targetShipmentId && (tempMatch || /\b(reefer|temp|temperature|cold|thermal|excursion|waiver|exenci[oó]n|temperatura)\b/i.test(promptText))) {
      const observedTemp = tempMatch ? Number(tempMatch[1]) : undefined;
      turnReceipts.push(verifyColdChainExcursionTool(this.ledger, targetShipmentId, epoch, observedTemp, undefined, nowIso));
    }

    if (targetShipmentId && /\b(customs|cbp|hold|clearance|form\s*3461|aduana|liberar)\b/i.test(promptText)) {
      turnReceipts.push(checkCustomsHoldTool(this.ledger, targetShipmentId, epoch, nowIso));
    }

    const facilityMatch = promptText.match(/(Port of Oakland Gate 4|Long Beach Terminal B|Otay Mesa Cold Annex)/i);
    const bayMatch = promptText.match(/\bbay\s+(\d+)\b/i) ?? promptText.match(/\bbah[ií]a\s+(\d+)\b/i);
    if (targetShipmentId && bayMatch) {
      const shipment = this.ledger.shipments[targetShipmentId];
      const facility = facilityMatch ? facilityMatch[1] : (
        /oakland/i.test(promptText)
          ? 'Port of Oakland Gate 4'
          : /otay/i.test(promptText)
            ? 'Otay Mesa Cold Annex'
            : /long beach/i.test(promptText)
              ? 'Long Beach Terminal B'
              : shipment?.assignedFacility ?? 'Port of Oakland Gate 4'
      );
      const bay = `Bay ${bayMatch[1]}`;
      turnReceipts.push(reserveDockSlotTool(this.ledger, targetShipmentId, facility, bay, epoch, nowIso));
    }

    const toolVerifyEnd = performance.now();
    const toolDispatchMs = Math.round((toolDispatchStart - ingressPerf) * 100) / 100;
    const toolVerifyMs = Math.max(0.5, Math.round((toolVerifyEnd - toolDispatchStart) * 100) / 100);

    // Discard tool receipts if barge-in occurred during async work
    if (abortController.signal.aborted || this.state.activeEpoch !== epoch) {
      return { turnEpoch: epoch, aborted: true, outboundFrames: [], session: this.getSnapshot() };
    }

    this.state.receipts.push(...turnReceipts);

    // 2. Deterministic Escalation Check
    const escalation = evaluateDeterministicEscalation({
      session: this.state,
      userPromptText: promptText,
    });
    if (
      escalation.shouldEscalate &&
      escalation.ruleId &&
      escalation.severity &&
      escalation.escalationQueue &&
      escalation.reason
    ) {
      this.state.latencies.push({
        turnEpoch: epoch,
        promptIngressIso: nowIso,
        toolDispatchMs,
        toolVerifyMs,
        llmTtftMs: null,
        firstTokenEgressMs: Math.round((performance.now() - ingressPerf) * 100) / 100,
        bargeInAbortMs: null,
        replanMs:
          this.lastInterruptPerfMs !== null
            ? Math.round((performance.now() - this.lastInterruptPerfMs) * 100) / 100
            : null,
        sttToWsIngressStatus: 'UNAVAILABLE_NO_PROVIDER_CLOCK',
      });
      this.lastInterruptPerfMs = null;
      return this.triggerEscalation(epoch, {
        ruleId: escalation.ruleId,
        severity: escalation.severity,
        escalationQueue: escalation.escalationQueue,
        reason: escalation.reason,
      }, outbound);
    }

    // 3. Response Planning (Deterministic ground truth, optionally phrased via streaming OpenAI)
    const baselinePlan = this.composeGroundedResponse(promptText, turnReceipts, targetShipmentId);
    let proposedResponse = baselinePlan;
    let llmTtftMs: number | null = null;

    if (this.llmEnhancer) {
      try {
        const llmResult = await this.llmEnhancer({
          session: this.getSnapshot(),
          promptText,
          verifiedReceipts: turnReceipts,
          baselinePlan,
          signal: abortController.signal,
        });
        if (abortController.signal.aborted || this.state.activeEpoch !== epoch) {
          return { turnEpoch: epoch, aborted: true, outboundFrames: [], session: this.getSnapshot() };
        }
        proposedResponse = llmResult.text;
        llmTtftMs = llmResult.ttftMs;
      } catch (err) {
        if (abortController.signal.aborted || this.state.activeEpoch !== epoch) {
          return { turnEpoch: epoch, aborted: true, outboundFrames: [], session: this.getSnapshot() };
        }
        // Explicitly preserve baseline deterministic response if OpenAI call fails
        this.state.errors.push(`LLM enhancer fallback: ${err instanceof Error ? err.message : String(err)}`);
        proposedResponse = baselinePlan;
      }
    }

    // 4. Verbal Commitment Guard (Zero Hallucination Enforcement)
    const guardDecision = evaluateCommitmentGuard({
      proposedText: proposedResponse,
      turnEpoch: epoch,
      activeShipmentId: targetShipmentId,
      receipts: turnReceipts,
      language: this.state.language,
      nowIso,
    });
    this.state.guardDecisions.push(guardDecision);

    if (abortController.signal.aborted || this.state.activeEpoch !== epoch) {
      return { turnEpoch: epoch, aborted: true, outboundFrames: [], session: this.getSnapshot() };
    }

    this.pushAgentSpeechTurn(epoch, guardDecision.finalText, outbound);
    const firstTokenEgressMs = Math.max(1, Math.round((performance.now() - ingressPerf) * 100) / 100);
    const replanMs =
      this.lastInterruptPerfMs !== null
        ? Math.round((performance.now() - this.lastInterruptPerfMs) * 100) / 100
        : null;
    this.lastInterruptPerfMs = null;

    this.state.latencies.push({
      turnEpoch: epoch,
      promptIngressIso: nowIso,
      toolDispatchMs,
      toolVerifyMs,
      llmTtftMs,
      firstTokenEgressMs,
      bargeInAbortMs: null,
      replanMs,
      sttToWsIngressStatus: 'UNAVAILABLE_NO_PROVIDER_CLOCK',
    });

    if (this.state.status === 'STREAMING') {
      this.state.status = 'CONNECTED';
    }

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
    targetShipmentId: string | null
  ): string {
    const isEs = this.state.language === 'es-ES';

    if (!targetShipmentId) {
      return isEs
        ? 'Indique su número de envío de cinco dígitos, por ejemplo 88412, para verificar el muelle y la cadena de frío.'
        : 'Please provide your five-digit shipment ID, such as 88412, so I can verify customs and dock status.';
    }

    // Explicit non-autonomous waiver rule: caller asks for thermal/customs waiver without qualifying receipt
    if (/\b(waiver|override|ignore\s+temp|exenci[oó]n)\b/i.test(promptText)) {
      return isEs
        ? `No puedo aprobar una exención térmica para ${targetShipmentId}. La política GDP exige escalación a un especialista de calidad.`
        : `I cannot approve a temperature waiver for ${targetShipmentId}. GDP cold-chain rules require a QA specialist signoff.`;
    }

    const dockReceipt = receipts.find((r) => r.tool === 'reserve_dock_slot');
    const thermalReceipt = receipts.find((r) => r.tool === 'verify_cold_chain_excursion');
    const customsReceipt = receipts.find((r) => r.tool === 'check_customs_hold');
    const lookupReceipt = receipts.find((r) => r.tool === 'lookup_shipment');

    const segments: string[] = [];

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

    if (segments.length === 0 && lookupReceipt) {
      if (lookupReceipt.verified) {
        segments.push(
          isEs
            ? `Registro verificado: ${lookupReceipt.summary}`
            : `Verified dispatch record: ${lookupReceipt.summary} Confirm your carrier PIN or request dock reroute.`
        );
      } else {
        segments.push(lookupReceipt.summary);
      }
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
    this.state.transcript.push({
      id: `turn_${turnEpoch}_agent`,
      turnEpoch,
      speaker: 'agent',
      language: this.state.language,
      plannedText: text,
      spokenText: text,
      unsaidTail: '',
      interrupted: false,
      timestampIso: new Date().toISOString(),
    });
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
    const handoff = buildEscalationHandoffPayload(this.state, evaluation);
    this.state.handoff = handoff;
    this.state.status = 'ESCALATED';
    this.state.endedAtIso = new Date().toISOString();

    const spokenNotice =
      this.state.language === 'es-ES'
        ? `Escalando su envío ${handoff.shipmentId ?? ''} a ${handoff.escalationQueue}. Transfiriendo expediente verificado ahora.`
        : `Escalating ${handoff.shipmentId ?? 'your call'} to ${handoff.escalationQueue} under rule ${handoff.ruleId}. Transferring verified dispatch summary now.`;

    this.pushAgentSpeechTurn(turnEpoch, spokenNotice, outbound);

    const endFrame: OutboundRelayMessage = {
      type: 'end',
      handoffData: JSON.stringify(handoff),
    };
    outbound.push(endFrame);
    this.recordFrame('outbound', turnEpoch, endFrame);

    return {
      turnEpoch,
      aborted: false,
      outboundFrames: outbound,
      session: this.getSnapshot(),
    };
  }
}
