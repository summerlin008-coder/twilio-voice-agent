import type {
  DockSlotRecord,
  ShipmentRecord,
  ToolVerificationReceipt,
} from './types.js';

export interface FreightLedgerSnapshot {
  version: number;
  shipments: Record<string, ShipmentRecord>;
  dockSlots: DockSlotRecord[];
}

function roundMs(deltaMs: number): number {
  return Math.max(0, Math.round(deltaMs * 100) / 100);
}

/**
 * Deterministic operational ledger representing yard/customs state.
 * Callers can bind multiple sessions to a shared authority or isolate replay snapshots.
 */
export function createInitialFreightLedger(): FreightLedgerSnapshot {
  return {
    version: 1,
    shipments: {
      'SHP-88412': {
        shipmentId: 'SHP-88412',
        manifestCode: 'MNF-88412',
        carrierName: 'Pacific Cold Line',
        carrierPin: '4492',
        cargoClass: 'Oncology Biologics (2-8°C)',
        isColdChain: true,
        allowedTempRangeC: [2.0, 8.0],
        currentTempC: 3.4,
        excursionDurationMin: 0,
        assignedFacility: 'Long Beach Terminal B',
        assignedBay: 'Bay 4',
        customsStatus: 'HOLD_DOC_CHECK',
        customsNote: 'Form 3461 manifest discrepancy pending terminal confirmation',
      },
      'SHP-90241': {
        shipmentId: 'SHP-90241',
        manifestCode: 'MNF-90241',
        carrierName: 'Baja Fresh Logistics',
        carrierPin: '7183',
        cargoClass: 'Perishable Produce (4-6°C)',
        isColdChain: true,
        allowedTempRangeC: [4.0, 6.0],
        currentTempC: 8.9,
        excursionDurationMin: 52,
        assignedFacility: 'Otay Mesa Cold Annex',
        assignedBay: 'Bay 2',
        customsStatus: 'HOLD_CBP_EXAM',
        customsNote: 'CBP intensive agriculture exam hold requires licensed customs broker',
      },
      'SHP-77105': {
        shipmentId: 'SHP-77105',
        manifestCode: 'MNF-77105',
        carrierName: 'Sierra Auto Freight',
        carrierPin: '2059',
        cargoClass: 'EV Powertrain Modules (Dry)',
        isColdChain: false,
        allowedTempRangeC: [-10.0, 40.0],
        currentTempC: 21.0,
        excursionDurationMin: 0,
        assignedFacility: 'Port of Oakland Gate 4',
        assignedBay: 'Bay 5',
        customsStatus: 'CLEARED',
        customsNote: 'ACE release verified; awaiting dock door assignment',
      },
    },
    dockSlots: [
      {
        facility: 'Long Beach Terminal B',
        bay: 'Bay 4',
        occupied: true,
        reeferPowerReady: true,
        reservedByShipment: 'SHP-60110',
      },
      {
        facility: 'Port of Oakland Gate 4',
        bay: 'Bay 4',
        occupied: true,
        reeferPowerReady: false,
        reservedByShipment: 'SHP-55019',
      },
      {
        facility: 'Port of Oakland Gate 4',
        bay: 'Bay 6',
        occupied: false,
        reeferPowerReady: true,
        reservedByShipment: null,
      },
      {
        facility: 'Port of Oakland Gate 4',
        bay: 'Bay 11',
        occupied: false,
        reeferPowerReady: true,
        reservedByShipment: null,
      },
      {
        facility: 'Otay Mesa Cold Annex',
        bay: 'Bay 2',
        occupied: true,
        reeferPowerReady: true,
        reservedByShipment: 'SHP-90241',
      },
      {
        facility: 'Otay Mesa Cold Annex',
        bay: 'Bay 8',
        occupied: false,
        reeferPowerReady: true,
        reservedByShipment: null,
      },
    ],
  };
}

function deterministicReceiptHash(seed: string): string {
  let h = 2166136261;
  for (let i = 0; i < seed.length; i += 1) {
    h ^= seed.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return `rcpt_${(h >>> 0).toString(16).padStart(8, '0')}`;
}

export function normalizeShipmentId(raw: string): string | null {
  const match = raw.toUpperCase().match(/(?:SHP[-_\s]?)?(\d{5})/);
  return match ? `SHP-${match[1]}` : null;
}

export function extractAllShipmentIds(raw: string): string[] {
  const out = new Set<string>();
  const regex = /\b(?:SHP[-_\s]?)?(\d{5})\b/gi;
  for (const m of raw.matchAll(regex)) {
    out.add(`SHP-${m[1]}`);
  }
  return Array.from(out);
}

export function lookupShipmentTool(
  ledger: FreightLedgerSnapshot,
  shipmentId: string,
  turnEpoch: number,
  nowIso = new Date().toISOString()
): ToolVerificationReceipt {
  const started = performance.now();
  const normalized = normalizeShipmentId(shipmentId) ?? shipmentId.toUpperCase();
  const record = ledger.shipments[normalized];
  const latencyMs = roundMs(performance.now() - started);

  if (!record) {
    return {
      receiptId: deterministicReceiptHash(`lookup:${normalized}:${turnEpoch}:${nowIso}`),
      tool: 'lookup_shipment',
      turnEpoch,
      shipmentId: normalized,
      verified: false,
      authoritativeStatus: 'NOT_FOUND',
      summary: `Shipment ${normalized} not found in dispatch ledger.`,
      latencyMs,
      timestampIso: nowIso,
    };
  }

  return {
    receiptId: deterministicReceiptHash(`lookup:${record.shipmentId}:${turnEpoch}:${nowIso}`),
    tool: 'lookup_shipment',
    turnEpoch,
    shipmentId: record.shipmentId,
    facility: record.assignedFacility,
    bay: record.assignedBay,
    verified: true,
    measurementSource: 'LEDGER_PROBE',
    authoritativeStatus: 'VERIFIED_MATCH',
    summary: `${record.shipmentId} (${record.cargoClass}) at ${record.assignedFacility}, ${record.assignedBay}, temp ${record.currentTempC.toFixed(1)}°C, customs ${record.customsStatus}.`,
    latencyMs,
    timestampIso: nowIso,
  };
}

/**
 * Evaluates cold-chain excursion status WITHOUT letting caller speech overwrite
 * the authoritative `currentTempC` ledger probe measurement.
 * Caller-reported temperatures are tracked separately as precautionary `CALLER_REPORTED`
 * signals that can trigger cautionary alerts or critical escalation without faking probe telemetry.
 */
export function verifyColdChainExcursionTool(
  ledger: FreightLedgerSnapshot,
  shipmentId: string,
  turnEpoch: number,
  callerReportedTempC?: number,
  observedMinutes?: number,
  nowIso = new Date().toISOString()
): ToolVerificationReceipt {
  const started = performance.now();
  const record = ledger.shipments[shipmentId];
  if (!record) {
    return {
      receiptId: deterministicReceiptHash(`thermal:${shipmentId}:${turnEpoch}`),
      tool: 'verify_cold_chain_excursion',
      turnEpoch,
      shipmentId,
      verified: false,
      authoritativeStatus: 'NOT_FOUND',
      summary: `Cannot verify cold-chain excursion; shipment ${shipmentId} unknown.`,
      latencyMs: roundMs(performance.now() - started),
      timestampIso: nowIso,
    };
  }

  const hasCallerReport =
    typeof callerReportedTempC === 'number' && Number.isFinite(callerReportedTempC);
  if (hasCallerReport) {
    record.callerReportedTempC = callerReportedTempC;
  }
  const effectiveMinutes =
    typeof observedMinutes === 'number' && Number.isFinite(observedMinutes)
      ? Math.max(0, observedMinutes)
      : record.excursionDurationMin;

  const [minC, maxC] = record.allowedTempRangeC;
  const evalTemp = hasCallerReport ? callerReportedTempC! : record.currentTempC;
  const deltaOverMax = Math.max(evalTemp - maxC, record.currentTempC - maxC);
  const belowMin = evalTemp < minC || record.currentTempC < minC;
  const isCritical =
    record.isColdChain && (deltaOverMax >= 3.0 || (deltaOverMax > 0 && effectiveMinutes > 45));
  const isCaution =
    record.isColdChain && !isCritical && (deltaOverMax > 0 || belowMin);
  const latencyMs = roundMs(performance.now() - started);

  const summary = hasCallerReport
    ? `Caller-reported ${callerReportedTempC!.toFixed(1)}°C (ledger probe ${record.currentTempC.toFixed(1)}°C) vs GDP band ${minC.toFixed(1)}-${maxC.toFixed(1)}°C (excursion ${effectiveMinutes}m).`
    : `Ledger probe ${record.currentTempC.toFixed(1)}°C vs GDP band ${minC.toFixed(1)}-${maxC.toFixed(1)}°C (excursion ${effectiveMinutes}m).`;

  return {
    receiptId: deterministicReceiptHash(
      `thermal:${record.shipmentId}:${evalTemp}:${turnEpoch}:${nowIso}`
    ),
    tool: 'verify_cold_chain_excursion',
    turnEpoch,
    shipmentId: record.shipmentId,
    facility: record.assignedFacility,
    verified: true,
    measurementSource: hasCallerReport ? 'CALLER_REPORTED' : 'LEDGER_PROBE',
    authoritativeStatus: isCritical
      ? 'EXCURSION_CRITICAL'
      : isCaution
        ? 'EXCURSION_CAUTION'
        : 'VERIFIED_MATCH',
    summary,
    latencyMs,
    timestampIso: nowIso,
  };
}

export function checkCustomsHoldTool(
  ledger: FreightLedgerSnapshot,
  shipmentId: string,
  turnEpoch: number,
  nowIso = new Date().toISOString()
): ToolVerificationReceipt {
  const started = performance.now();
  const record = ledger.shipments[shipmentId];
  if (!record) {
    return {
      receiptId: deterministicReceiptHash(`customs:${shipmentId}:${turnEpoch}`),
      tool: 'check_customs_hold',
      turnEpoch,
      shipmentId,
      verified: false,
      authoritativeStatus: 'NOT_FOUND',
      summary: `Customs query failed; shipment ${shipmentId} not found.`,
      latencyMs: roundMs(performance.now() - started),
      timestampIso: nowIso,
    };
  }

  const authoritativeStatus =
    record.customsStatus === 'CLEARED'
      ? 'CUSTOMS_CLEARED'
      : record.customsStatus === 'HOLD_CBP_EXAM'
        ? 'CUSTOMS_HOLD_EXAM'
        : 'VERIFIED_MATCH';
  const latencyMs = roundMs(performance.now() - started);

  return {
    receiptId: deterministicReceiptHash(`customs:${shipmentId}:${record.customsStatus}:${turnEpoch}`),
    tool: 'check_customs_hold',
    turnEpoch,
    shipmentId: record.shipmentId,
    facility: record.assignedFacility,
    verified: true,
    measurementSource: 'LEDGER_PROBE',
    authoritativeStatus,
    summary: `Customs status ${record.customsStatus}: ${record.customsNote}.`,
    latencyMs,
    timestampIso: nowIso,
  };
}

export function checkDockAvailabilityTool(
  ledger: FreightLedgerSnapshot,
  shipmentId: string,
  facility: string,
  bay: string,
  turnEpoch: number,
  nowIso = new Date().toISOString()
): ToolVerificationReceipt {
  const started = performance.now();
  const record = ledger.shipments[shipmentId];
  if (!record) {
    return {
      receiptId: deterministicReceiptHash(`avail:${shipmentId}:${bay}:${turnEpoch}`),
      tool: 'check_dock_availability',
      turnEpoch,
      shipmentId,
      facility,
      bay,
      verified: false,
      authoritativeStatus: 'NOT_FOUND',
      summary: `Cannot check ${bay} availability; shipment ${shipmentId} not found.`,
      latencyMs: roundMs(performance.now() - started),
      timestampIso: nowIso,
    };
  }

  const slot = ledger.dockSlots.find(
    (item) =>
      item.facility.toLowerCase() === facility.toLowerCase() &&
      item.bay.toLowerCase() === bay.toLowerCase()
  );
  const latencyMs = roundMs(performance.now() - started);

  if (slot && slot.occupied && slot.reservedByShipment === shipmentId) {
    return {
      receiptId: deterministicReceiptHash(`avail-owned:${shipmentId}:${slot.facility}:${slot.bay}:${turnEpoch}:${nowIso}`),
      tool: 'check_dock_availability',
      turnEpoch,
      shipmentId,
      facility: slot.facility,
      bay: slot.bay,
      verified: true,
      measurementSource: 'LEDGER_PROBE',
      authoritativeStatus: 'SLOT_ALREADY_ASSIGNED',
      summary: `${slot.bay} at ${slot.facility} is currently occupied by this shipment ${shipmentId} (${slot.reeferPowerReady ? '480V ready' : 'dry'}).`,
      latencyMs,
      timestampIso: nowIso,
    };
  }

  if (!slot || slot.occupied) {
    return {
      receiptId: deterministicReceiptHash(`avail-conflict:${shipmentId}:${facility}:${bay}:${turnEpoch}`),
      tool: 'check_dock_availability',
      turnEpoch,
      shipmentId,
      facility,
      bay,
      verified: false,
      authoritativeStatus: 'SLOT_CONFLICT',
      summary: `${bay} at ${facility} is unavailable or occupied${slot?.reservedByShipment ? ` by ${slot.reservedByShipment}` : ''}.`,
      latencyMs,
      timestampIso: nowIso,
    };
  }

  if (record.isColdChain && !slot.reeferPowerReady) {
    return {
      receiptId: deterministicReceiptHash(`avail-nopower:${shipmentId}:${facility}:${bay}:${turnEpoch}`),
      tool: 'check_dock_availability',
      turnEpoch,
      shipmentId,
      facility,
      bay,
      verified: false,
      authoritativeStatus: 'SLOT_CONFLICT',
      summary: `${bay} at ${facility} lacks active 480V reefer shore power required for ${record.cargoClass}.`,
      latencyMs,
      timestampIso: nowIso,
    };
  }

  return {
    receiptId: deterministicReceiptHash(`avail-open:${shipmentId}:${slot.facility}:${slot.bay}:${turnEpoch}:${nowIso}`),
    tool: 'check_dock_availability',
    turnEpoch,
    shipmentId,
    facility: slot.facility,
    bay: slot.bay,
    verified: true,
    measurementSource: 'LEDGER_PROBE',
    authoritativeStatus: 'SLOT_AVAILABLE_UNRESERVED',
    summary: `${slot.bay} at ${slot.facility} is open (${slot.reeferPowerReady ? '480V ready' : 'dry'}) and unreserved for ${shipmentId}. Request a reservation when ready.`,
    latencyMs,
    timestampIso: nowIso,
  };
}

export function reserveDockSlotTool(
  ledger: FreightLedgerSnapshot,
  shipmentId: string,
  facility: string,
  bay: string,
  turnEpoch: number,
  nowIso = new Date().toISOString()
): ToolVerificationReceipt {
  const started = performance.now();
  const record = ledger.shipments[shipmentId];
  if (!record) {
    return {
      receiptId: deterministicReceiptHash(`dock:${shipmentId}:${bay}:${turnEpoch}`),
      tool: 'reserve_dock_slot',
      turnEpoch,
      shipmentId,
      facility,
      bay,
      verified: false,
      authoritativeStatus: 'NOT_FOUND',
      summary: `Cannot reserve ${bay}; shipment ${shipmentId} not found.`,
      latencyMs: roundMs(performance.now() - started),
      timestampIso: nowIso,
    };
  }

  const slot = ledger.dockSlots.find(
    (item) =>
      item.facility.toLowerCase() === facility.toLowerCase() &&
      item.bay.toLowerCase() === bay.toLowerCase()
  );

  const latencyMs = roundMs(performance.now() - started);

  if (!slot || (slot.occupied && slot.reservedByShipment !== shipmentId)) {
    return {
      receiptId: deterministicReceiptHash(`dock-conflict:${shipmentId}:${facility}:${bay}:${turnEpoch}`),
      tool: 'reserve_dock_slot',
      turnEpoch,
      shipmentId,
      facility,
      bay,
      verified: false,
      authoritativeStatus: 'SLOT_CONFLICT',
      summary: `${bay} at ${facility} is unavailable or occupied${slot?.reservedByShipment ? ` by ${slot.reservedByShipment}` : ''}.`,
      latencyMs,
      timestampIso: nowIso,
    };
  }

  if (record.isColdChain && !slot.reeferPowerReady) {
    return {
      receiptId: deterministicReceiptHash(`dock-nopower:${shipmentId}:${facility}:${bay}:${turnEpoch}`),
      tool: 'reserve_dock_slot',
      turnEpoch,
      shipmentId,
      facility,
      bay,
      verified: false,
      authoritativeStatus: 'SLOT_CONFLICT',
      summary: `${bay} at ${facility} lacks active 480V reefer shore power required for ${record.cargoClass}.`,
      latencyMs,
      timestampIso: nowIso,
    };
  }

  for (const existing of ledger.dockSlots) {
    if (existing.reservedByShipment === shipmentId && existing !== slot) {
      existing.occupied = false;
      existing.reservedByShipment = null;
    }
  }
  slot.occupied = true;
  slot.reservedByShipment = shipmentId;
  record.assignedFacility = slot.facility;
  record.assignedBay = slot.bay;
  ledger.version += 1;

  return {
    receiptId: deterministicReceiptHash(`dock-ok:${shipmentId}:${slot.facility}:${slot.bay}:${turnEpoch}:${nowIso}`),
    tool: 'reserve_dock_slot',
    turnEpoch,
    shipmentId,
    facility: slot.facility,
    bay: slot.bay,
    verified: true,
    measurementSource: 'LEDGER_PROBE',
    authoritativeStatus: 'CONFIRMED_RESERVATION',
    summary: `Confirmed ${slot.bay} at ${slot.facility} (reefer power ${slot.reeferPowerReady ? '480V ready' : 'dry'}) for ${shipmentId}.`,
    latencyMs,
    timestampIso: nowIso,
  };
}

export function verifyCarrierPinTool(
  ledger: FreightLedgerSnapshot,
  shipmentId: string,
  pinDigits: string,
  turnEpoch: number,
  nowIso = new Date().toISOString()
): ToolVerificationReceipt {
  const started = performance.now();
  const record = ledger.shipments[shipmentId];
  const latencyMs = roundMs(performance.now() - started);

  if (!record) {
    return {
      receiptId: deterministicReceiptHash(`pin:${shipmentId}:${turnEpoch}`),
      tool: 'verify_carrier_pin',
      turnEpoch,
      shipmentId,
      verified: false,
      authoritativeStatus: 'NOT_FOUND',
      summary: `Carrier PIN check failed; shipment ${shipmentId} unknown.`,
      latencyMs,
      timestampIso: nowIso,
    };
  }

  const matched = pinDigits.trim() === record.carrierPin;
  return {
    receiptId: deterministicReceiptHash(`pin:${shipmentId}:${matched}:${turnEpoch}:${nowIso}`),
    tool: 'verify_carrier_pin',
    turnEpoch,
    shipmentId,
    verified: matched,
    measurementSource: 'LEDGER_PROBE',
    authoritativeStatus: matched ? 'PIN_VERIFIED' : 'PIN_MISMATCH',
    summary: matched
      ? `DTMF carrier PIN verified for ${record.carrierName} (${shipmentId}).`
      : `DTMF carrier PIN rejected for ${shipmentId}.`,
    latencyMs,
    timestampIso: nowIso,
  };
}
