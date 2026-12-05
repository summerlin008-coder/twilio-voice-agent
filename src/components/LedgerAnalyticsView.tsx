import type { FreightLedgerSnapshot } from '../engine/freightLedger.js';
import type { CallSessionState } from '../engine/types.js';

interface Props {
  session: CallSessionState;
  ledger: FreightLedgerSnapshot;
}

function percentile(values: number[], p: number): number | null {
  if (values.length === 0) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1));
  return sorted[idx];
}

export function LedgerAnalyticsView({ session, ledger }: Props) {
  const egressValues = session.latencies
    .map((l) => l.firstTokenEgressMs)
    .filter((v): v is number => v !== null);
  const toolValues = session.latencies
    .map((l) => l.toolVerifyMs)
    .filter((v): v is number => v !== null);
  const abortValues = session.latencies
    .map((l) => l.bargeInAbortMs)
    .filter((v): v is number => v !== null);

  const p50Egress = percentile(egressValues, 50);
  const p95Egress = percentile(egressValues, 95);
  const p50Tool = percentile(toolValues, 50);
  const p50Abort = percentile(abortValues, 50);

  return (
    <div className="single-col-page">
      <div className="panel">
        <div className="panel-header">
          <h2 className="panel-title">Sub-Turn Latency Distribution</h2>
          <span className="panel-subtitle">
            Measured strictly inside session {session.sessionId}
          </span>
        </div>
        <div className="session-metrics">
          <div className="metric-cell">
            <div className="metric-label">First-Token Egress p50</div>
            <div className="metric-value tabular">
              {p50Egress !== null ? `${p50Egress.toFixed(1)} ms` : 'No turns'}
            </div>
          </div>
          <div className="metric-cell">
            <div className="metric-label">First-Token Egress p95</div>
            <div className="metric-value tabular">
              {p95Egress !== null ? `${p95Egress.toFixed(1)} ms` : 'No turns'}
            </div>
          </div>
          <div className="metric-cell">
            <div className="metric-label">Tool Verify p50</div>
            <div className="metric-value tabular">
              {p50Tool !== null ? `${p50Tool.toFixed(1)} ms` : 'No tools'}
            </div>
          </div>
          <div className="metric-cell">
            <div className="metric-label">Barge-In Abort p50</div>
            <div className="metric-value tabular">
              {p50Abort !== null ? `${p50Abort.toFixed(1)} ms` : 'No interrupts'}
            </div>
          </div>
          <div className="metric-cell">
            <div className="metric-label">STT Ingress Clock</div>
            <div className="metric-value tabular" style={{ color: 'var(--text-muted)' }}>
              Unavailable
            </div>
          </div>
        </div>
      </div>

      <div className="panel">
        <div className="panel-header">
          <h2 className="panel-title">Active Cold-Chain & Customs Shipment Ledger</h2>
          <span className="panel-subtitle">
            Authoritative tool source for Verbal Commitment Guard
          </span>
        </div>
        <div className="data-table-wrap">
          <table className="data-table">
            <thead>
              <tr>
                <th>Shipment</th>
                <th>Carrier</th>
                <th>Cargo & GDP Band</th>
                <th>Reefer Temp</th>
                <th>Facility & Bay</th>
                <th>Customs Status</th>
              </tr>
            </thead>
            <tbody>
              {Object.values(ledger.shipments).map((shp) => {
                const outOfBand =
                  shp.isColdChain &&
                  (shp.currentTempC > shp.allowedTempRangeC[1] ||
                    shp.currentTempC < shp.allowedTempRangeC[0]);
                return (
                  <tr key={shp.shipmentId}>
                    <td className="tabular" style={{ fontWeight: 600 }}>
                      {shp.shipmentId}
                    </td>
                    <td>{shp.carrierName}</td>
                    <td>{shp.cargoClass}</td>
                    <td className="tabular">
                      <span className={`badge ${outOfBand ? 'badge-blocked' : 'badge-ok'}`}>
                        {shp.currentTempC.toFixed(1)} °C
                      </span>
                    </td>
                    <td>
                      {shp.assignedFacility} ({shp.assignedBay})
                    </td>
                    <td>
                      <span
                        className={`badge ${
                          shp.customsStatus === 'CLEARED'
                            ? 'badge-ok'
                            : shp.customsStatus === 'HOLD_CBP_EXAM'
                              ? 'badge-blocked'
                              : 'badge-warn'
                        }`}
                      >
                        {shp.customsStatus}
                      </span>
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      </div>

      <div className="panel">
        <div className="panel-header">
          <h2 className="panel-title">Terminal Dock Slot & 480V Shore Power Matrix</h2>
          <span className="panel-subtitle">
            Cold-chain shipments cannot be assigned to bays without 480V shore power
          </span>
        </div>
        <div className="data-table-wrap">
          <table className="data-table">
            <thead>
              <tr>
                <th>Facility</th>
                <th>Bay</th>
                <th>Occupancy</th>
                <th>480V Shore Power</th>
                <th>Reserved Shipment</th>
              </tr>
            </thead>
            <tbody>
              {ledger.dockSlots.map((slot) => (
                <tr key={`${slot.facility}-${slot.bay}`}>
                  <td>{slot.facility}</td>
                  <td className="tabular">{slot.bay}</td>
                  <td>
                    <span className={`badge ${slot.occupied ? 'badge-warn' : 'badge-ok'}`}>
                      {slot.occupied ? 'OCCUPIED' : 'OPEN'}
                    </span>
                  </td>
                  <td>{slot.reeferPowerReady ? '480V Ready' : 'Dry Only'}</td>
                  <td className="tabular">{slot.reservedByShipment ?? 'Unassigned'}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </div>
    </div>
  );
}
