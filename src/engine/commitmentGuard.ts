import { extractAllShipmentIds } from './freightLedger.js';
import type {
  CommitmentActionKind,
  CommitmentGuardDecision,
  LanguageCode,
  ToolVerificationReceipt,
} from './types.js';

const NEGATION_PREFIX_REGEX =
  /\b(?:cannot|can't|unable\s+to|could\s+not|couldn't|not\s+(?:yet\s+)?|never|no\s+puedo|todav[ií]a\s+no\s+puedo|prohibited|denied|rejected|blocked|pending|requires|remains\s+on\s+hold|on\s+hold)\b/i;

const INTERNAL_NEGATION_REGEX =
  /\b(?:is\s+not|are\s+not|was\s+not|has\s+not\s+been|no\s+est[aá]|not\s+yet)\b/i;

const COMMITMENT_PATTERNS: Array<{ kind: CommitmentActionKind; regex: RegExp }> = [
  {
    kind: 'DOCK_RESERVATION',
    regex:
      /\b(?:(?:bay|door|dock|berth|slot|bah[ií]a|muelle)\s+#?\d+\s+(?:is\s+|has\s+been\s+|qued[oó]\s+)?(?:confirmed|reserved|assigned|locked(?:\s+in)?|booked|ready|allocated|confirmada|reservada|asignada)|(?:confirmed|reserved|assigned|locked(?:\s+in)?|booked|confirm[ée]|reserv[ée]|asign[ée])\s+(?:your\s+|the\s+|la\s+)?(?:dock\s+)?(?:bay|door|dock|berth|slot|bah[ií]a|muelle)(?:\s+#?\d+)?|confirm(?:ed|ing)?\s+(?:your\s+)?(?:dock\s+)?(?:slot|bay|door)(?:\s+#?\d+)?)\b/i,
  },
  {
    kind: 'CUSTOMS_RELEASE',
    regex:
      /\b(?:(?:customs|cbp|aduana|load|shipment|cargo|freight)\s+(?:hold\s+)?(?:is\s+|has\s+been\s+)?(?:cleared|released|lifted|approved|authorized\s+to\s+proceed|free\s+to\s+(?:go|depart)|liberada|aprobada|autorizada)|(?:cleared|released|lifted|liberado|aprobado)\s+(?:by\s+|through\s+)?(?:customs|cbp|aduana)|dispatch\s+clearance\s+granted|authorized\s+to\s+proceed\s+through\s+customs)\b/i,
  },
  {
    kind: 'THERMAL_WAIVER',
    regex:
      /\b(?:(?:temperature|thermal|gdp)\s+(?:excursion\s+)?(?:waiver|override|exemption)\s+(?:is\s+|has\s+been\s+)?(?:approved|granted|issued)|(?:approved|granted|issued)\s+(?:your\s+|the\s+)?(?:temperature|thermal|gdp)\s+(?:waiver|override|exemption)|exenci[oó]n\s+t[eé]rmica\s+(?:aprobada|otorgada))\b/i,
  },
];

const KNOWN_FACILITIES = [
  'Port of Oakland Gate 4',
  'Long Beach Terminal B',
  'Otay Mesa Cold Annex',
];

const SAFE_NONCONFIRMATION: Record<LanguageCode, string> = {
  'en-US':
    'I cannot confirm that operational change yet because no verified dispatch receipt matches the current request.',
  'es-ES':
    'Todavía no puedo confirmar ese cambio operativo porque no existe un recibo verificado para la solicitud actual.',
};

function extractClaimedBays(text: string): string[] {
  const matches: string[] = [];
  const regex = /\b(?:bay|door|dock|berth|bah[ií]a)\s+#?(\d+)\b/gi;
  for (const m of text.matchAll(regex)) {
    matches.push(`bay ${m[1]}`);
  }
  return matches;
}

function extractClaimedFacilities(text: string): string[] {
  const found: string[] = [];
  for (const fac of KNOWN_FACILITIES) {
    if (text.toLowerCase().includes(fac.toLowerCase())) {
      found.push(fac.toLowerCase());
    }
  }
  const genericFacilityRegex =
    /\b(?:port\s+of\s+[a-z]+(?:\s+gate\s+\d+)?|[a-z]+\s+(?:terminal\s+[a-z0-9]+|cold\s+annex|warehouse))\b/gi;
  for (const m of text.matchAll(genericFacilityRegex)) {
    const candidate = m[0].toLowerCase();
    if (!found.some((f) => f === candidate || f.includes(candidate))) {
      found.push(candidate);
    }
  }
  return found;
}

/**
 * Evaluates a candidate outbound statement against authoritative same-epoch receipts.
 * Distinguishes VERIFIED_CLAIM vs NO_PROTECTED_CLAIM vs BLOCKED_UNVERIFIED.
 */
export function evaluateCommitmentGuard(params: {
  proposedText: string;
  turnEpoch: number;
  activeShipmentId: string | null;
  receipts: ToolVerificationReceipt[];
  language: LanguageCode;
  nowIso?: string;
}): CommitmentGuardDecision {
  const {
    proposedText,
    turnEpoch,
    activeShipmentId,
    receipts,
    language,
    nowIso = new Date().toISOString(),
  } = params;

  const detectedClaimsSet = new Set<CommitmentActionKind>();
  const clauses = proposedText.split(/[.!?;,]+|\b(?:but|however|though|pero|sin\s+embargo)\b/i);

  for (const entry of COMMITMENT_PATTERNS) {
    const globalRegex = new RegExp(entry.regex.source, `${entry.regex.flags.replace('g', '')}g`);
    for (const clause of clauses) {
      for (const m of clause.matchAll(globalRegex)) {
        const prefix = clause.slice(Math.max(0, (m.index ?? 0) - 45), m.index ?? 0);
        if (!NEGATION_PREFIX_REGEX.test(prefix) && !INTERNAL_NEGATION_REGEX.test(m[0])) {
          detectedClaimsSet.add(entry.kind);
        }
      }
    }
  }

  const detectedClaims = Array.from(detectedClaimsSet);
  const mentionedShipments = extractAllShipmentIds(proposedText);
  const effectiveShipmentId =
    mentionedShipments.length === 1 ? mentionedShipments[0] : activeShipmentId;

  const epochReceipts = receipts.filter(
    (r) =>
      r.turnEpoch === turnEpoch &&
      r.verified &&
      (!effectiveShipmentId || r.shipmentId === effectiveShipmentId)
  );

  // Any shipment IDs explicitly cited in same-epoch receipt summaries (e.g., occupying truck on SLOT_CONFLICT)
  // are grounded by the authoritative ledger output rather than ungrounded cross-shipment claims.
  const receiptSummaryMentionedIds = new Set<string>();
  for (const r of receipts) {
    if (r.turnEpoch === turnEpoch) {
      receiptSummaryMentionedIds.add(r.shipmentId);
      for (const id of extractAllShipmentIds(r.summary)) {
        receiptSummaryMentionedIds.add(id);
      }
    }
  }

  const ungroundedMentionedShipments = mentionedShipments.filter(
    (id) => id !== activeShipmentId && !receiptSummaryMentionedIds.has(id)
  );
  const isClarifyingMultiShipmentPrompt =
    /^Multiple shipment IDs \(SHP-\d{5}(?:, SHP-\d{5})+\) detected\. Please specify one five-digit shipment ID at a time\.$/i.test(
      proposedText.trim()
    );

  const hasMismatchedShipmentInSpeech =
    !isClarifyingMultiShipmentPrompt &&
    (mentionedShipments.length > 1 ||
      (activeShipmentId !== null && ungroundedMentionedShipments.length > 0));

  if (hasMismatchedShipmentInSpeech) {
    return {
      id: `guard_${turnEpoch}_blocked_shipment_mismatch`,
      turnEpoch,
      proposedText,
      finalText: SAFE_NONCONFIRMATION[language],
      blocked: true,
      outcome: 'BLOCKED_UNVERIFIED',
      detectedClaims,
      matchedReceiptIds: [],
      reason: `Blocked commitment claim: speech shipment reference (${mentionedShipments.join(', ')}) does not cleanly bind to active session shipment (${activeShipmentId ?? 'none'}).`,
      timestampIso: nowIso,
    };
  }

  if (detectedClaims.length === 0) {
    return {
      id: `guard_${turnEpoch}_${nowIso}`,
      turnEpoch,
      proposedText,
      finalText: proposedText,
      blocked: false,
      outcome: 'NO_PROTECTED_CLAIM',
      detectedClaims: [],
      matchedReceiptIds: epochReceipts.map((r) => r.receiptId),
      reason: 'No protected operational commitment claims detected.',
      timestampIso: nowIso,
    };
  }

  const matchedReceiptIds: string[] = [];
  const missingClaims: CommitmentActionKind[] = [];
  const claimedBays = extractClaimedBays(proposedText);
  const claimedFacilities = extractClaimedFacilities(proposedText);

  for (const claim of detectedClaims) {
    if (claim === 'DOCK_RESERVATION') {
      const dockReceipt = epochReceipts.find((r) => {
        if (r.tool !== 'reserve_dock_slot' || r.authoritativeStatus !== 'CONFIRMED_RESERVATION') {
          return false;
        }
        const receiptBay = r.bay?.toLowerCase();
        const bayOk =
          claimedBays.length > 0 &&
          receiptBay !== undefined &&
          claimedBays.every((cb) => cb === receiptBay);
        const facilityOk =
          claimedFacilities.length === 0 ||
          (r.facility !== undefined &&
            claimedFacilities.every((cf) => r.facility!.toLowerCase() === cf));
        return bayOk && facilityOk;
      });
      if (dockReceipt) {
        matchedReceiptIds.push(dockReceipt.receiptId);
      } else {
        missingClaims.push(claim);
      }
    } else if (claim === 'CUSTOMS_RELEASE') {
      const customsReceipt = epochReceipts.find(
        (r) => r.tool === 'check_customs_hold' && r.authoritativeStatus === 'CUSTOMS_CLEARED'
      );
      if (customsReceipt) {
        matchedReceiptIds.push(customsReceipt.receiptId);
      } else {
        missingClaims.push(claim);
      }
    } else if (claim === 'THERMAL_WAIVER') {
      missingClaims.push(claim);
    }
  }

  if (missingClaims.length > 0) {
    return {
      id: `guard_${turnEpoch}_blocked`,
      turnEpoch,
      proposedText,
      finalText: SAFE_NONCONFIRMATION[language],
      blocked: true,
      outcome: 'BLOCKED_UNVERIFIED',
      detectedClaims,
      matchedReceiptIds,
      reason: `Blocked unverified claim(s): ${missingClaims.join(', ')} without matching authoritative epoch-${turnEpoch} tool receipt.`,
      timestampIso: nowIso,
    };
  }

  return {
    id: `guard_${turnEpoch}_verified`,
    turnEpoch,
    proposedText,
    finalText: proposedText,
    blocked: false,
    outcome: 'VERIFIED_CLAIM',
    detectedClaims,
    matchedReceiptIds,
    reason: `Verified all commitment claims against ${matchedReceiptIds.length} same-epoch receipt(s).`,
    timestampIso: nowIso,
  };
}

// Genuinely fact-free / stateless conversational greetings and generic ask-ID prompts.
// An optional enhancer may interchange ONLY these stateless utterances when candidate !== baselinePlan.
const PURE_CONVERSATIONAL_TEMPLATES = [
  /^PortRelay Dispatch online\. State your five-digit shipment ID or press your carrier PIN\.$/i,
  /^Hola, PortRelay activo\. Indique su n[uú]mero de env[ií]o de cinco d[ií]gitos o su PIN de transportista\.$/i,
  /^Hello, I am PortRelay Dispatch\. Please share your five-digit shipment ID or enter your carrier PIN\.$/i,
  /^Hola, PortRelay aqu[ií]\. Por favor indique su n[uú]mero de env[ií]o de cinco d[ií]gitos o ingrese su PIN\.$/i,
  /^Please provide your five-digit shipment ID\.$/i,
  /^Please provide your five-digit shipment ID, such as 88412, so I can verify customs and dock status\.$/i,
  /^Please provide your shipment ID or carrier PIN to inspect customs hold status\.$/i,
  /^Indique su n[uú]mero de env[ií]o de cinco d[ií]gitos, por ejemplo 88412, para verificar el muelle y la cadena de fr[ií]o\.$/i,
  /^Please state your five-digit shipment ID before entering your carrier PIN\.$/i,
  /^Primero indique su n[uú]mero de env[ií]o de cinco d[ií]gitos antes de ingresar el PIN\.$/i,
  /^Unable to verify operational status right now\. Please confirm your five-digit shipment ID, dock request, or press 0 to reach a live dispatcher\.$/i,
  /^No puedo confirmar esa solicitud operativa sin una verificaci[oó]n en el sistema\. Por favor confirme el n[uú]mero de env[ií]o o presione 0 para hablar con un despachador\.$/i,
];

// State-bound deterministic utterances (contain shipment IDs, PIN status, or facility assertions).
// Permitted ONLY when strictly selected as the exact baselinePlan for that turn's planner state.
const STATE_BOUND_BASELINE_TEMPLATES = [
  /^Tracking SHP-\d{5}\. Ask for customs clearance, log a reefer probe reading, or request an available dock bay\.$/i,
  /^Sesi[oó]n activa para SHP-\d{5}\. Puede consultar aduana, registrar temperatura o reasignar bah[ií]a\.$/i,
  /^I cannot approve a temperature waiver for SHP-\d{5}\. GDP cold-chain rules require a QA specialist signoff\.$/i,
  /^No puedo aprobar una exenci[oó]n t[eé]rmica para SHP-\d{5}\. La pol[ií]tica GDP exige escalaci[oó]n a un especialista de calidad\.$/i,
  /^Multiple shipment IDs \(SHP-\d{5}(?:, SHP-\d{5})+\) detected\. Please specify one five-digit shipment ID at a time\.$/i,
  /^Facility "[A-Za-z0-9 \-]+" is not recognized\. Specify Port of Oakland Gate 4, Long Beach Terminal B, or Otay Mesa Cold Annex\.$/i,
  /^Verify your four-digit carrier PIN on the keypad before modifying dock assignments for SHP-\d{5}\.$/i,
  /^Verifique su PIN de transportista de cuatro d[ií]gitos en el teclado antes de reasignar la bah[ií]a para SHP-\d{5}\.$/i,
  /^PIN did not match SHP-\d{5}\. Re-enter your four-digit PIN followed by pound, or press 0 for dispatch\.$/i,
  /^PIN inv[aá]lido para SHP-\d{5}\. Intente de nuevo o presione 0 para un operador\.$/i,
];

function isPureConversationalTemplate(text: string): boolean {
  const trimmed = text.trim();
  return PURE_CONVERSATIONAL_TEMPLATES.some((rx) => rx.test(trimmed));
}

function isStateBoundBaselineTemplate(text: string): boolean {
  const trimmed = text.trim();
  return STATE_BOUND_BASELINE_TEMPLATES.some((rx) => rx.test(trimmed));
}

/**
 * Authoritative Output Contract:
 * - Whenever operational receipts (`turnReceipts.length > 0`) or `dockAuthBlocked` exist,
 *   ONLY the typed receipt-rendered `baselinePlan` (or exact literal match thereof) may be spoken.
 * - On receipt-free turns (`turnReceipts.length === 0 && !dockAuthBlocked`):
 *   - State-bound utterances (`PIN did not match ...`, `Tracking SHP-...`, etc.) are ONLY accepted
 *     when `candidateText === baselinePlan` (i.e., selected by the deterministic planner for that action).
 *   - Optional rephrasing diverging from `baselinePlan` is restricted solely to stateless `PURE_CONVERSATIONAL_TEMPLATES`.
 */
export function enforceGroundedOutputContract(params: {
  candidateText: string;
  baselinePlan: string;
  turnEpoch: number;
  activeShipmentId: string | null;
  receipts: ToolVerificationReceipt[];
  dockAuthBlocked?: boolean;
  language: LanguageCode;
  nowIso?: string;
}): {
  guardDecision: CommitmentGuardDecision;
  substitutedWithBaseline: boolean;
} {
  const {
    candidateText,
    baselinePlan,
    turnEpoch,
    activeShipmentId,
    receipts,
    dockAuthBlocked = false,
    language,
    nowIso = new Date().toISOString(),
  } = params;

  const decision = evaluateCommitmentGuard({
    proposedText: candidateText,
    turnEpoch,
    activeShipmentId,
    receipts,
    language,
    nowIso,
  });

  const epochReceipts = receipts.filter((r) => r.turnEpoch === turnEpoch);
  const candidateDiffersFromTypedBaseline = candidateText.trim() !== baselinePlan.trim();
  const hasOperationalFacts = epochReceipts.length > 0 || dockAuthBlocked;

  let contractViolationReason: string | null = null;

  if (hasOperationalFacts && candidateDiffersFromTypedBaseline) {
    contractViolationReason =
      'Operational turns require strict typed receipt rendering; unrestricted prose substituted with typed baseline.';
  } else if (!hasOperationalFacts) {
    if (candidateDiffersFromTypedBaseline && !isPureConversationalTemplate(candidateText)) {
      contractViolationReason =
        'Receipt-free enhancer output rejected (must match planner baseline or pure stateless greeting).';
    } else if (
      !candidateDiffersFromTypedBaseline &&
      !isPureConversationalTemplate(candidateText) &&
      !isStateBoundBaselineTemplate(candidateText)
    ) {
      contractViolationReason =
        'Receipt-free turn rejected non-allowlisted factual/conversational prose.';
    }
  }

  if (!decision.blocked && !contractViolationReason) {
    return { guardDecision: decision, substitutedWithBaseline: false };
  }

  const baselineDecision = evaluateCommitmentGuard({
    proposedText: baselinePlan,
    turnEpoch,
    activeShipmentId,
    receipts,
    language,
    nowIso,
  });

  const baselineAllowed =
    !baselineDecision.blocked &&
    (hasOperationalFacts ||
      isPureConversationalTemplate(baselinePlan) ||
      isStateBoundBaselineTemplate(baselinePlan));

  const safeFinalText = baselineAllowed
    ? baselineDecision.finalText
    : SAFE_NONCONFIRMATION[language];

  return {
    guardDecision: {
      ...decision,
      blocked: true,
      outcome: 'BLOCKED_UNVERIFIED',
      finalText: safeFinalText,
      reason: contractViolationReason
        ? `${contractViolationReason} Emitted typed receipt baseline.`
        : `${decision.reason} Emitted typed receipt baseline.`,
    },
    substitutedWithBaseline: true,
  };
}
