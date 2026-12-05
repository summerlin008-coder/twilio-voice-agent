import type {
  CallSessionState,
  EscalationHandoffPayload,
  EscalationRuleId,
} from './types.js';

export interface EscalationEvaluation {
  shouldEscalate: boolean;
  ruleId: EscalationRuleId | null;
  severity: 'HIGH' | 'CRITICAL' | null;
  escalationQueue: string | null;
  reason: string | null;
}

/**
 * Deterministic policy evaluator deciding when an active ConversationRelay call MUST exit
 * autonomous voice automation and trigger a warm broker/QA handoff via Twilio `<Connect action>`.
 */
export function evaluateDeterministicEscalation(params: {
  session: CallSessionState;
  userPromptText?: string;
  dtmfDigit?: string;
}): EscalationEvaluation {
  const { session, userPromptText = '', dtmfDigit = '' } = params;

  // Rule 1: Caller pressed 0 on keypad or explicitly requested a live agent/broker
  if (
    dtmfDigit === '0' ||
    /\b(human|agent|supervisor|broker|transfer\s+me|representative|agente|humano|transferir)\b/i.test(
      userPromptText
    )
  ) {
    return {
      shouldEscalate: true,
      ruleId: 'ESC_CALLER_REQUESTED_AGENT',
      severity: 'HIGH',
      escalationQueue: 'dispatch-senior-desk',
      reason: dtmfDigit === '0'
        ? 'Caller pressed DTMF 0 requesting immediate human dispatcher.'
        : 'Caller verbally requested live dispatcher/broker transfer.',
    };
  }

  // Rule 2: Critical GDP cold-chain excursion detected by verified probe tool
  const criticalThermal = session.receipts.find(
    (r) =>
      r.verified &&
      r.tool === 'verify_cold_chain_excursion' &&
      r.authoritativeStatus === 'EXCURSION_CRITICAL'
  );
  if (criticalThermal) {
    return {
      shouldEscalate: true,
      ruleId: 'ESC_CRITICAL_THERMAL',
      severity: 'CRITICAL',
      escalationQueue: 'coldchain-qa-escalation',
      reason: `Critical GDP temperature excursion verified on ${criticalThermal.shipmentId}: ${criticalThermal.summary}`,
    };
  }

  // Rule 3: CBP intensive exam customs hold cannot be resolved autonomously
  const cbpExam = session.receipts.find(
    (r) =>
      r.verified &&
      r.tool === 'check_customs_hold' &&
      r.authoritativeStatus === 'CUSTOMS_HOLD_EXAM'
  );
  if (cbpExam && /\b(waiver|clear|release|transfer|broker|exenci[oó]n|liberar)\b/i.test(userPromptText)) {
    return {
      shouldEscalate: true,
      ruleId: 'ESC_CBP_EXAM_HOLD',
      severity: 'HIGH',
      escalationQueue: 'licensed-customs-broker',
      reason: `CBP intensive exam hold on ${cbpExam.shipmentId} requires licensed customs broker intervention.`,
    };
  }

  // Rule 4: Repeated carrier authentication failures (>= 2)
  if (session.failedAuthAttempts >= 2) {
    return {
      shouldEscalate: true,
      ruleId: 'ESC_REPEATED_VERIFICATION_FAIL',
      severity: 'HIGH',
      escalationQueue: 'carrier-security-desk',
      reason: `Carrier PIN verification failed ${session.failedAuthAttempts} consecutive times.`,
    };
  }

  // Rule 5: Multiple platform error frames on ConversationRelay stream
  if (session.errors.length >= 2) {
    return {
      shouldEscalate: true,
      ruleId: 'ESC_PLATFORM_ERROR',
      severity: 'HIGH',
      escalationQueue: 'voice-fallback-desk',
      reason: `Multiple ConversationRelay platform errors (${session.errors.length}) prevented safe automated turn completion.`,
    };
  }

  return {
    shouldEscalate: false,
    ruleId: null,
    severity: null,
    escalationQueue: null,
    reason: null,
  };
}

export function buildEscalationHandoffPayload(
  session: CallSessionState,
  evaluation: {
    ruleId: EscalationRuleId;
    severity: 'HIGH' | 'CRITICAL';
    escalationQueue: string;
    reason: string;
  },
  nowIso = new Date().toISOString()
): EscalationHandoffPayload {
  const verifiedFacts = session.receipts
    .filter((r) => r.verified)
    .map((r) => `[${r.receiptId}] ${r.summary}`);

  const unverifiedQuestions = session.guardDecisions
    .filter((g) => g.blocked)
    .map((g) => `Epoch ${g.turnEpoch}: ${g.reason}`);

  const truncatedUtterances = session.transcript
    .filter((t) => t.speaker === 'agent' && t.interrupted)
    .map((t) => ({
      turnEpoch: t.turnEpoch,
      heard: t.spokenText,
      discarded: t.unsaidTail,
    }));

  return {
    ruleId: evaluation.ruleId,
    severity: evaluation.severity,
    reason: evaluation.reason,
    sessionId: session.sessionId,
    callSid: session.callSid,
    provenance: session.provenance,
    shipmentId: session.activeShipmentId,
    escalationQueue: evaluation.escalationQueue,
    verifiedFacts,
    unverifiedQuestions,
    truncatedUtterances,
    createdAtIso: nowIso,
  };
}
