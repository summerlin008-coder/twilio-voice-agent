import type {
  DockSlotRecord,
  ShipmentRecord,
  ToolVerificationReceipt,
} from './types.js';

export interface FreightLedgerSnapshot {
  shipments: Record<string, ShipmentRecord>;
  dockSlots: DockSlotRecord[];
}

/**
 * Deterministic operational ledger representing live yard/customs state for local test & harness runs.
 * Every mutation operates on a cloned snapshot per session so concurrent calls stay isolated.
 */
export function createInitialFreightLedger(): FreightLedgerSnapshot {
  return {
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

export function lookupShipmentTool(
  ledger: FreightLedgerSnapshot,
  shipmentId: string,
  turnEpoch: number,
  nowIso = new Date().toISOString()
): ToolVerificationReceipt {
  const started = performance.now();
  const normalized = normalizeShipmentId(shipmentId) ?? shipmentId.toUpperCase();
  const record = ledger.shipments[normalized];
  const latencyMs = Math.max(1, Math.round((performance.now() - started) * 100) / 100);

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
    authoritativeStatus: 'VERIFIED_MATCH',
    summary: `${record.shipmentId} (${record.cargoClass}) at ${record.assignedFacility}, ${record.assignedBay}, temp ${record.currentTempC.toFixed(1)}°C, customs ${record.customsStatus}.`,
    latencyMs,
    timestampIso: nowIso,
  };
}

export function verifyColdChainExcursionTool(
  ledger: FreightLedgerSnapshot,
  shipmentId: string,
  turnEpoch: number,
  observedTempC?: number,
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
      latencyMs: 1,
      timestampIso: nowIso,
    };
  }

  if (typeof observedTempC === 'number' && Number.isFinite(observedTempC)) {
    record.currentTempC = observedTempC;
  }
  if (typeof observedMinutes === 'number' && Number.isFinite(observedMinutes)) {
    record.excursionDurationMin = Math.max(0, observedMinutes);
  }

  const [minC, maxC] = record.allowedTempRangeC;
  const deltaOverMax = record.currentTempC - maxC;
  const isCritical =
    record.isColdChain && (deltaOverMax >= 3.0 || (deltaOverMax > 0 && record.excursionDurationMin > 45));
  const isCaution = record.isColdChain && !isCritical && (record.currentTempC > maxC || record.currentTempC < minC);
  const latencyMs = Math.max(1, Math.round((performance.now() - started) * 100) / 100);

  return {
    receiptId: deterministicReceiptHash(
      `thermal:${record.shipmentId}:${record.currentTempC}:${turnEpoch}:${nowIso}`
    ),
    tool: 'verify_cold_chain_excursion',
    turnEpoch,
    shipmentId: record.shipmentId,
    facility: record.assignedFacility,
    verified: true,
    authoritativeStatus: isCritical
      ? 'EXCURSION_CRITICAL'
      : isCaution
        ? 'EXCURSION_CAUTION'
        : 'VERIFIED_MATCH',
    summary: `Reefer probe ${record.currentTempC.toFixed(1)}°C vs GDP band ${minC.toFixed(1)}-${maxC.toFixed(1)}°C (excursion ${record.excursionDurationMin}m).`,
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
      latencyMs: 1,
      timestampIso: nowIso,
    };
  }

  const authoritativeStatus =
    record.customsStatus === 'CLEARED'
      ? 'CUSTOMS_CLEARED'
      : record.customsStatus === 'HOLD_CBP_EXAM'
        ? 'CUSTOMS_HOLD_EXAM'
        : 'VERIFIED_MATCH';
  const latencyMs = Math.max(1, Math.round((performance.now() - started) * 100) / 100);

  return {
    receiptId: deterministicReceiptHash(`customs:${shipmentId}:${record.customsStatus}:${turnEpoch}`),
    tool: 'check_customs_hold',
    turnEpoch,
    shipmentId: record.shipmentId,
    facility: record.assignedFacility,
    verified: true,
    authoritativeStatus,
    summary: `Customs status ${record.customsStatus}: ${record.customsNote}.`,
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
      latencyMs: 1,
      timestampIso: nowIso,
    };
  }

  const slot = ledger.dockSlots.find(
    (item) =>
      item.facility.toLowerCase() === facility.toLowerCase() &&
      item.bay.toLowerCase() === bay.toLowerCase()
  );

  const latencyMs = Math.max(1, Math.round((performance.now() - started) * 100) / 100);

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

  // Release any old reservation held by this shipment and claim the verified slot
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

  return {
    receiptId: deterministicReceiptHash(`dock-ok:${shipmentId}:${slot.facility}:${slot.bay}:${turnEpoch}:${nowIso}`),
    tool: 'reserve_dock_slot',
    turnEpoch,
    shipmentId,
    facility: slot.facility,
    bay: slot.bay,
    verified: true,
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
  const latencyMs = Math.max(1, Math.round((performance.now() - started) * 100) / 100);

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
    authoritativeStatus: matched ? 'PIN_VERIFIED' : 'PIN_MISMATCH',
    summary: matched
      ? `DTMF carrier PIN verified for ${record.carrierName} (${shipmentId}).`
      : `DTMF carrier PIN rejected for ${shipmentId}.`,
    latencyMs,
    timestampIso: nowIso,
  };
}
