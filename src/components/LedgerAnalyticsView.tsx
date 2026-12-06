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
  const socketSendValues = session.latencies
    .map((l) => l.firstSocketSendMs)
    .filter((v): v is number => v !== null);
  const readyValues = session.latencies
    .map((l) => l.responseReadyMs)
    .filter((v): v is number => v !== null);
  const toolValues = session.latencies
    .map((l) => l.toolVerifyMs)
    .filter((v): v is number => v !== null);
  const abortValues = session.latencies
    .map((l) => l.bargeInAbortMs)
    .filter((v): v is number => v !== null);

  const p50Send = percentile(socketSendValues, 50);
  const p50Ready = percentile(readyValues, 50);
  const p50Tool = percentile(toolValues, 50);
  const p50Abort = percentile(abortValues, 50);

  const shipments = Object.values(ledger.shipments);

  return (
    <div className="single-col-page">
      <div className="panel">
        <div className="panel-header">
          <h2 className="panel-title">Sub-Turn Latency Distribution</h2>
          <span className="panel-subtitle tabular">
            {session.sessionId} | {session.epochLedgerMode}
          </span>
        </div>
        <div className="session-metrics">
          <div className="metric-cell">
            <div className="metric-label">Local WS Enqueue p50</div>
            <div className="metric-value tabular">
              {p50Send !== null ? `${p50Send.toFixed(2)} ms` : 'Not recorded'}
            </div>
          </div>
          <div className="metric-cell">
            <div className="metric-label">Response Ready p50</div>
            <div className="metric-value tabular">
              {p50Ready !== null ? `${p50Ready.toFixed(2)} ms` : 'No turns'}
            </div>
          </div>
          <div className="metric-cell">
            <div className="metric-label">Tool Verify p50</div>
            <div className="metric-value tabular">
              {p50Tool !== null ? `${p50Tool.toFixed(2)} ms` : 'No tools'}
            </div>
          </div>
          <div className="metric-cell">
            <div className="metric-label">Local Cancel p50</div>
            <div className="metric-value tabular">
              {p50Abort !== null ? `${p50Abort.toFixed(2)} ms` : 'No interrupts'}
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

        <div className="data-table-wrap desktop-only-table">
          <table className="data-table">
            <thead>
              <tr>
                <th>Shipment</th>
                <th>Carrier</th>
                <th>Cargo & GDP Band</th>
                <th>Reefer Temp (Probe / Report)</th>
                <th>Facility & Bay</th>
                <th>Customs Status</th>
              </tr>
            </thead>
            <tbody>
              {shipments.map((shp) => {
                const probeOutOfBand =
                  shp.isColdChain &&
                  (shp.currentTempC > shp.allowedTempRangeC[1] ||
                    shp.currentTempC < shp.allowedTempRangeC[0]);
                const reportOutOfBand =
                  shp.isColdChain &&
                  shp.callerReportedTempC !== undefined &&
                  (shp.callerReportedTempC > shp.allowedTempRangeC[1] ||
                    shp.callerReportedTempC < shp.allowedTempRangeC[0]);
                return (
                  <tr key={shp.shipmentId}>
                    <td className="tabular" style={{ fontWeight: 600 }}>
                      {shp.shipmentId}
                    </td>
                    <td>{shp.carrierName}</td>
                    <td>{shp.cargoClass}</td>
                    <td className="tabular">
                      <span className={`badge ${probeOutOfBand ? 'badge-blocked' : 'badge-ok'}`}>
                        Probe {shp.currentTempC.toFixed(1)} °C
                      </span>
                      {shp.callerReportedTempC !== undefined && (
                        <span
                          className={`badge ${reportOutOfBand ? 'badge-warn' : 'badge-neutral'}`}
                          style={{ marginLeft: 6 }}
                        >
                          Rpt {shp.callerReportedTempC.toFixed(1)} °C
                        </span>
                      )}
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

        <div className="mobile-ledger-cards">
          {shipments.map((shp) => {
            const probeOutOfBand =
              shp.isColdChain &&
              (shp.currentTempC > shp.allowedTempRangeC[1] ||
                shp.currentTempC < shp.allowedTempRangeC[0]);
            const reportOutOfBand =
              shp.isColdChain &&
              shp.callerReportedTempC !== undefined &&
              (shp.callerReportedTempC > shp.allowedTempRangeC[1] ||
                shp.callerReportedTempC < shp.allowedTempRangeC[0]);
            return (
              <div key={shp.shipmentId} className="mobile-ledger-card">
                <div className="mobile-card-top">
                  <span className="tabular" style={{ fontWeight: 600 }}>
                    {shp.shipmentId}
                  </span>
                  <div style={{ display: 'flex', gap: 4, flexWrap: 'wrap', justifyContent: 'flex-end' }}>
                    <span className={`badge ${probeOutOfBand ? 'badge-blocked' : 'badge-ok'} tabular`}>
                      Probe {shp.currentTempC.toFixed(1)} °C
                    </span>
                    {shp.callerReportedTempC !== undefined && (
                      <span className={`badge ${reportOutOfBand ? 'badge-warn' : 'badge-neutral'} tabular`}>
                        Rpt {shp.callerReportedTempC.toFixed(1)} °C
                      </span>
                    )}
                  </div>
                </div>
                <div className="mobile-card-kv">
                  <span className="kv-k">Carrier</span>
                  <span className="kv-v">{shp.carrierName}</span>
                </div>
                <div className="mobile-card-kv">
                  <span className="kv-k">Cargo & Band</span>
                  <span className="kv-v">{shp.cargoClass}</span>
                </div>
                <div className="mobile-card-kv">
                  <span className="kv-k">Facility & Bay</span>
                  <span className="kv-v">
                    {shp.assignedFacility} ({shp.assignedBay})
                  </span>
                </div>
                <div className="mobile-card-kv">
                  <span className="kv-k">Customs</span>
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
                </div>
              </div>
            );
          })}
        </div>
      </div>

      <div className="panel">
        <div className="panel-header">
          <h2 className="panel-title">Terminal Dock Slot & 480V Shore Power Matrix</h2>
          <span className="panel-subtitle">
            Cold-chain shipments cannot be assigned to bays without 480V shore power
          </span>
        </div>

        <div className="data-table-wrap desktop-only-table">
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

        <div className="mobile-ledger-cards">
          {ledger.dockSlots.map((slot) => (
            <div key={`${slot.facility}-${slot.bay}`} className="mobile-ledger-card">
              <div className="mobile-card-top">
                <span style={{ fontWeight: 600 }}>{slot.facility}</span>
                <span className={`badge ${slot.occupied ? 'badge-warn' : 'badge-ok'}`}>
                  {slot.occupied ? 'OCCUPIED' : 'OPEN'}
                </span>
              </div>
              <div className="mobile-card-kv">
                <span className="kv-k">Dock Bay</span>
                <span className="kv-v tabular">{slot.bay}</span>
              </div>
              <div className="mobile-card-kv">
                <span className="kv-k">Shore Power</span>
                <span className="kv-v">{slot.reeferPowerReady ? '480V Ready' : 'Dry Only'}</span>
              </div>
              <div className="mobile-card-kv">
                <span className="kv-k">Reserved By</span>
                <span className="kv-v tabular">{slot.reservedByShipment ?? 'Unassigned'}</span>
              </div>
            </div>
          ))}
        </div>
      </div>
    </div>
  );
}
