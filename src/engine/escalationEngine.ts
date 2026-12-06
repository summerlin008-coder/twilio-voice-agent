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

const TRANSFER_REQUEST_REGEX =
  /\b(?:transfer\s+me(?:\s+now)?(?:\s+to\s+(?:(?:a|an)\s+)?(?:human|agent|supervisor|broker|representative|dispatch|desk))?|transfer\s+(?:this\s+call|call)\s+to\s+(?:(?:a|an)\s+)?(?:human|agent|supervisor|broker|representative|dispatch|desk)|escalate\s+(?:me|this\s+call)(?:\s+to\s+(?:(?:a|an)\s+)?(?:human|agent|supervisor|broker|representative|desk))?|(?:speak|talk|connect|put\s+me\s+through)(?:\s+me)?\s+(?:to|with)\s+(?:(?:a|an)\s+)?(?:human|agent|supervisor|broker|representative|dispatch\s+desk)|(?:need|want|request(?:ing)?|get\s+me)\s+(?:(?:a|an)\s+)?(?:human|live\s+agent|supervisor|broker|representative)|transferir\s+me(?:\s+a\s+(?:un\s+)?(?:agente|humano))?|hablar\s+con\s+(?:un\s+)?(?:agente|humano))\b/i;

const TRANSFER_NEGATION_REGEX =
  /\b(?:don't|do\s+not|doesn't|does\s+not|didn't|did\s+not|won't|will\s+not|needn't|never|no|not)\s+(?:want\s+|need\s+|require\s+|asking\s+|requesting\s+)?(?:to\s+)?(?:(?:connect|transfer|escalate|put)(?:\s+(?:me|us|this\s+call)(?:\s+through)?)?(?:\s+(?:to|with))?\s+|(?:speak|talk)\s+(?:to|with)\s+)?(?:(?:a|an)\s+)?(?:transfer(?:\s+me)?|human|agent|supervisor|broker|representative|dispatch(?:er|\s+desk)?|escalat(?:e|ion)|transferir|agente)\b/i;

function hasAffirmativeTransferIntent(userPromptText: string): boolean {
  const clauses = userPromptText
    .split(/[.!?;,]+|\b(?:but|however|instead|yet)\b/i)
    .map((c) => c.trim())
    .filter((c) => c.length > 0);
  return clauses.some(
    (clause) => TRANSFER_REQUEST_REGEX.test(clause) && !TRANSFER_NEGATION_REGEX.test(clause)
  );
}

/**
 * Deterministic policy evaluator deciding when an active ConversationRelay call MUST exit
 * autonomous voice automation and trigger a warm broker/QA handoff via Twilio `<Connect action>`.
 *
 * Published strict rule precedence:
 * 1. ESC_CRITICAL_THERMAL (CRITICAL) — safety-first GDP cold-chain excursion on active shipment
 * 2. ESC_CBP_EXAM_HOLD (HIGH) — CBP intensive exam hold on active shipment during clearance/release ask
 * 3. ESC_REPEATED_VERIFICATION_FAIL (HIGH) — >= 2 consecutive failed carrier PIN checks
 * 4. ESC_PLATFORM_ERROR (HIGH) — >= 2 inbound Twilio ConversationRelay `error` frames
 * 5. ESC_CALLER_REQUESTED_AGENT (HIGH) — DTMF '0' or affirmative verbal transfer request
 */
export function evaluateDeterministicEscalation(params: {
  session: CallSessionState;
  userPromptText?: string;
  dtmfDigit?: string;
  scopedShipmentId?: string | null;
}): EscalationEvaluation {
  const { session, userPromptText = '', dtmfDigit = '' } = params;
  const scopedShipment =
    params.scopedShipmentId !== undefined ? params.scopedShipmentId : session.activeShipmentId;

  // Rule 1 (Precedence 1): Critical GDP cold-chain excursion strictly scoped to target shipment (no null wildcard)
  const criticalThermal = session.receipts.find(
    (r) =>
      r.verified &&
      r.tool === 'verify_cold_chain_excursion' &&
      r.authoritativeStatus === 'EXCURSION_CRITICAL' &&
      scopedShipment !== null &&
      r.shipmentId === scopedShipment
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

  // Rule 2 (Precedence 2): CBP intensive exam hold strictly scoped to target shipment (no null wildcard)
  const cbpExam = session.receipts.find(
    (r) =>
      r.verified &&
      r.tool === 'check_customs_hold' &&
      r.authoritativeStatus === 'CUSTOMS_HOLD_EXAM' &&
      scopedShipment !== null &&
      r.shipmentId === scopedShipment
  );
  if (
    cbpExam &&
    /\b(waiver|clear|clearance|cleared|release|enter|port|inspection|transfer|broker|exenci[oó]n|liberar|aduana)\b/i.test(
      userPromptText
    )
  ) {
    return {
      shouldEscalate: true,
      ruleId: 'ESC_CBP_EXAM_HOLD',
      severity: 'HIGH',
      escalationQueue: 'licensed-customs-broker',
      reason: `CBP intensive exam hold on ${cbpExam.shipmentId} requires licensed customs broker intervention.`,
    };
  }

  // Rule 3 (Precedence 3): Repeated carrier authentication failures (>= 2)
  if (session.failedAuthAttempts >= 2) {
    return {
      shouldEscalate: true,
      ruleId: 'ESC_REPEATED_VERIFICATION_FAIL',
      severity: 'HIGH',
      escalationQueue: 'carrier-security-desk',
      reason: `Carrier PIN verification failed ${session.failedAuthAttempts} consecutive times.`,
    };
  }

  // Rule 4 (Precedence 4): >= 2 inbound ConversationRelay platform error frames
  if (session.errors.length >= 2) {
    return {
      shouldEscalate: true,
      ruleId: 'ESC_PLATFORM_ERROR',
      severity: 'HIGH',
      escalationQueue: 'voice-fallback-desk',
      reason: `Multiple ConversationRelay platform errors (${session.errors.length}) prevented safe automated turn completion.`,
    };
  }

  // Rule 5 (Precedence 5): Caller pressed 0 on keypad or affirmatively requested a live agent/broker
  const verbalTransferRequested = hasAffirmativeTransferIntent(userPromptText);
  if (dtmfDigit === '0' || verbalTransferRequested) {
    return {
      shouldEscalate: true,
      ruleId: 'ESC_CALLER_REQUESTED_AGENT',
      severity: 'HIGH',
      escalationQueue: 'dispatch-senior-desk',
      reason:
        dtmfDigit === '0'
          ? 'Caller pressed DTMF 0 requesting immediate human dispatcher.'
          : 'Caller verbally requested live dispatcher/broker transfer.',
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
      heard: t.rawReportedInterrupt ?? t.spokenText,
      discarded: t.unsaidTail,
      truncationMode: t.truncationMode,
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
