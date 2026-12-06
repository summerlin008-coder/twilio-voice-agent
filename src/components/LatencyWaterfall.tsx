import { useState } from 'react';
import type { LatencySample } from '../engine/types.js';

interface Props {
  latencies: LatencySample[];
}

export function LatencyWaterfall({ latencies }: Props) {
  const [showAll, setShowAll] = useState(false);

  if (latencies.length === 0) {
    return (
      <div className="panel-body" style={{ color: 'var(--text-muted)' }}>
        No sub-turn latency samples recorded yet. Run a local WebSocket call or send a prompt to capture millisecond telemetry.
      </div>
    );
  }

  const visibleLatencies = showAll ? latencies : latencies.slice(-4);
  const hiddenCount = latencies.length - visibleLatencies.length;

  const maxTurnMs = Math.max(
    4,
    ...visibleLatencies.map((l) =>
      Math.max(
        l.firstSocketSendMs ?? 0,
        l.responseReadyMs ?? 0,
        l.toolVerifyMs ?? 0,
        l.llmTtftMs ?? 0,
        l.bargeInAbortMs ?? 0
      )
    )
  );

  const rowHeight = 36;
  const svgHeight = Math.max(48, visibleLatencies.length * rowHeight + 10);

  return (
    <div className="panel-body" style={{ paddingTop: 9, paddingBottom: 9 }}>
      <div className="waterfall-legend-row">
        <div className="waterfall-legend-items">
          <span>
            <span className="legend-dot" style={{ background: '#2F81F7' }} />
            Tool verify
          </span>
          <span>
            <span className="legend-dot" style={{ background: '#22C55E' }} />
            Local WS enqueue / ready
          </span>
          <span>
            <span className="legend-dot" style={{ background: '#F22F46' }} />
            Local cancel
          </span>
          {latencies.length > 4 && (
            <button
              type="button"
              className="btn btn-sm"
              style={{ padding: '1px 6px', fontSize: 10 }}
              onClick={() => setShowAll((prev) => !prev)}
            >
              {showAll ? 'Latest 4 turns' : `Show all ${latencies.length} turns (+${hiddenCount})`}
            </button>
          )}
        </div>
        <span className="panel-subtitle tabular">
          STT ingress clock: N/A (no provider timestamp)
        </span>
      </div>

      {/* Desktop SVG proportional waterfall (2-line metric labels guarantee zero SVG text overflow inside 700px viewBox) */}
      <div className="latency-svg-wrap">
        <svg
          width="100%"
          viewBox={`0 0 700 ${svgHeight}`}
          role="img"
          aria-label="Sub-turn latency waterfall"
          className="latency-svg"
        >
          {visibleLatencies.map((sample, idx) => {
            const y = 7 + idx * rowHeight;
            const barX = 72;
            const barAreaW = 200;
            const toolVal = sample.toolVerifyMs ?? 0;
            const readyVal = sample.responseReadyMs;
            const sendVal = sample.firstSocketSendMs;
            const barPrimaryVal = sendVal ?? readyVal ?? 0;
            const toolW =
              sample.toolVerifyMs !== null && toolVal > 0
                ? Math.max(4, (toolVal / maxTurnMs) * barAreaW)
                : 0;
            const primaryW = barPrimaryVal > 0 ? Math.max(6, (barPrimaryVal / maxTurnMs) * barAreaW) : 2;
            const abortW =
              sample.bargeInAbortMs !== null
                ? Math.max(3, (sample.bargeInAbortMs / maxTurnMs) * barAreaW)
                : 0;

            const line1Parts = [
              sample.toolVerifyMs !== null ? `tool ${sample.toolVerifyMs.toFixed(1)}ms` : 'tool N/A',
              sendVal !== null
                ? `enqueue ${sendVal.toFixed(1)}ms`
                : sample.outcome === 'CANCELLED'
                  ? 'cancelled'
                  : readyVal !== null
                    ? `ready ${readyVal.toFixed(1)}ms (not sent)`
                    : 'pending',
            ];
            const line2Parts: string[] = [];
            if (sample.llmTtftMs !== null) {
              line2Parts.push(`ttft ${sample.llmTtftMs.toFixed(0)}ms`);
            }
            if (sample.bargeInAbortMs !== null) {
              line2Parts.push(`cancel ${sample.bargeInAbortMs.toFixed(1)}ms`);
            }
            if (sample.replanMs !== null) {
              line2Parts.push(`replan ${sample.replanMs.toFixed(1)}ms`);
            }

            return (
              <g key={sample.turnEpoch}>
                <text
                  x="10"
                  y={y + 13}
                  fill="#8B949E"
                  fontSize="11"
                  fontFamily="ui-monospace, SFMono-Regular, Menlo, monospace"
                >
                  Epoch {sample.turnEpoch}
                </text>

                <rect x={barX} y={y + 3} width={barAreaW} height="13" rx="3" fill="#111922" />
                <rect
                  x={barX}
                  y={y + 3}
                  width={Math.min(barAreaW, primaryW)}
                  height="13"
                  rx="3"
                  fill={sendVal !== null ? 'rgba(34, 197, 94, 0.42)' : 'rgba(148, 163, 184, 0.35)'}
                />
                {toolW > 0 && (
                  <rect
                    x={barX}
                    y={y + 3}
                    width={Math.min(barAreaW, toolW)}
                    height="13"
                    rx="3"
                    fill="#2F81F7"
                  />
                )}
                {sample.bargeInAbortMs !== null && (
                  <rect
                    x={barX}
                    y={y + 13}
                    width={Math.min(barAreaW, abortW)}
                    height="4"
                    rx="1.5"
                    fill="#F22F46"
                  />
                )}

                <text
                  x={barX + barAreaW + 12}
                  y={line2Parts.length > 0 ? y + 11 : y + 14}
                  fill="#F0F6FC"
                  fontSize="11"
                  fontFamily="ui-monospace, SFMono-Regular, Menlo, monospace"
                >
                  {line1Parts.join(' | ')}
                </text>
                {line2Parts.length > 0 && (
                  <text
                    x={barX + barAreaW + 12}
                    y={y + 24}
                    fill="#93C5FD"
                    fontSize="10.5"
                    fontFamily="ui-monospace, SFMono-Regular, Menlo, monospace"
                  >
                    {line2Parts.join(' | ')}
                  </text>
                )}
              </g>
            );
          })}
        </svg>
      </div>

      {/* Mobile legible stacked telemetry list */}
      <div className="latency-mobile-list">
        {visibleLatencies.map((sample) => (
          <div key={sample.turnEpoch} className="latency-mobile-row">
            <div className="latency-mobile-head">
              <span className="tabular" style={{ fontWeight: 600 }}>
                Epoch {sample.turnEpoch} ({sample.outcome})
              </span>
              <span className="tabular" style={{ color: 'var(--text-muted)', fontSize: 11 }}>
                {sample.firstSocketSendMs !== null
                  ? `Enqueue ${sample.firstSocketSendMs.toFixed(2)} ms`
                  : 'WS enqueue: Not recorded'}
              </span>
            </div>
            <div className="latency-mobile-metrics tabular">
              <span>
                Tool {sample.toolVerifyMs !== null ? `${sample.toolVerifyMs.toFixed(2)} ms` : 'N/A'}
              </span>
              <span>
                Ready {sample.responseReadyMs !== null ? `${sample.responseReadyMs.toFixed(2)} ms` : 'N/A'}
              </span>
              {sample.llmTtftMs !== null && (
                <span>TTFT {sample.llmTtftMs.toFixed(0)} ms</span>
              )}
              {sample.bargeInAbortMs !== null && (
                <span style={{ color: '#ff8a98' }}>
                  Cancel {sample.bargeInAbortMs.toFixed(2)} ms
                </span>
              )}
              {sample.replanMs !== null && (
                <span>Replan {sample.replanMs.toFixed(1)} ms</span>
              )}
            </div>
          </div>
        ))}
      </div>
    </div>
  );
}
