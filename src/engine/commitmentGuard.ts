import type {
  CommitmentActionKind,
  CommitmentGuardDecision,
  LanguageCode,
  ToolVerificationReceipt,
} from './types.js';

const COMMITMENT_PATTERNS: Array<{ kind: CommitmentActionKind; regex: RegExp }> = [
  {
    kind: 'DOCK_RESERVATION',
    regex:
      /\b(?:bay\s+\d+\s+(?:is\s+)?(?:confirmed|reserved|assigned|locked)|reserved\s+bay\s+\d+|confirm(?:ed|ing)?\s+(?:your\s+)?dock\s+(?:slot|bay)|bah[ií]a\s+\d+\s+(?:confirmada|reservada)|reserv[ée]\s+la\s+bah[ií]a\s+\d+)\b/i,
  },
  {
    kind: 'CUSTOMS_RELEASE',
    regex:
      /\b(?:customs\s+(?:hold\s+)?(?:is\s+)?(?:cleared|released|lifted)|aduana\s+(?:liberada|aprobada)|dispatch\s+clearance\s+granted)\b/i,
  },
  {
    kind: 'THERMAL_WAIVER',
    regex:
      /\b(?:temperature\s+waiver\s+(?:is\s+)?(?:approved|granted)|thermal\s+(?:excursion\s+)?waiver\s+approved|exenci[oó]n\s+t[eé]rmica\s+aprobada)\b/i,
  },
];

const SAFE_NONCONFIRMATION: Record<LanguageCode, string> = {
  'en-US':
    'I cannot confirm that operational change yet because no verified dispatch receipt matches the current request.',
  'es-ES':
    'Todavía no puedo confirmar ese cambio operativo porque no existe un recibo verificado para la solicitud actual.',
};

function extractClaimedBays(text: string): string[] {
  const matches: string[] = [];
  const regex = /\b(?:bay|bah[ií]a)\s+(\d+)\b/gi;
  for (const m of text.matchAll(regex)) {
    matches.push(`bay ${m[1]}`);
  }
  return matches;
}

function extractClaimedFacility(text: string): string | null {
  const m = text.match(/(Port of Oakland Gate 4|Long Beach Terminal B|Otay Mesa Cold Annex)/i);
  return m ? m[1].toLowerCase() : null;
}

/**
 * Inspects proposed agent speech for operational commitments and enforces the strict
 * Zero Verbal Hallucination invariant:
 * - DOCK_RESERVATION requires a same-epoch verified `reserve_dock_slot` receipt with
 *   exact bay equality (never substring match) and matching facility when mentioned.
 * - CUSTOMS_RELEASE requires a same-epoch verified `check_customs_hold` receipt with CUSTOMS_CLEARED.
 * - THERMAL_WAIVER can NEVER be autonomously approved by the voice agent (always requires QA handoff).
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

  const detectedClaims: CommitmentActionKind[] = [];
  for (const entry of COMMITMENT_PATTERNS) {
    if (entry.regex.test(proposedText)) {
      detectedClaims.push(entry.kind);
    }
  }

  const epochReceipts = receipts.filter(
    (r) =>
      r.turnEpoch === turnEpoch &&
      r.verified &&
      (!activeShipmentId || r.shipmentId === activeShipmentId)
  );

  if (detectedClaims.length === 0) {
    return {
      id: `guard_${turnEpoch}_${nowIso}`,
      turnEpoch,
      proposedText,
      finalText: proposedText,
      blocked: false,
      detectedClaims: [],
      matchedReceiptIds: epochReceipts.map((r) => r.receiptId),
      reason: 'No protected operational commitment claims detected.',
      timestampIso: nowIso,
    };
  }

  const matchedReceiptIds: string[] = [];
  const missingClaims: CommitmentActionKind[] = [];
  const claimedBays = extractClaimedBays(proposedText);
  const claimedFacility = extractClaimedFacility(proposedText);

  for (const claim of detectedClaims) {
    if (claim === 'DOCK_RESERVATION') {
      const dockReceipt = epochReceipts.find((r) => {
        if (r.tool !== 'reserve_dock_slot' || r.authoritativeStatus !== 'CONFIRMED_RESERVATION') {
          return false;
        }
        const receiptBay = r.bay?.toLowerCase();
        const bayOk =
          claimedBays.length === 0 ||
          (receiptBay !== undefined && claimedBays.every((cb) => cb === receiptBay));
        const facilityOk =
          !claimedFacility || (r.facility !== undefined && r.facility.toLowerCase() === claimedFacility);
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
    detectedClaims,
    matchedReceiptIds,
    reason: `Verified all commitment claims against ${matchedReceiptIds.length} same-epoch receipt(s).`,
    timestampIso: nowIso,
  };
}
