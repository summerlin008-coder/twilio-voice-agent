import type { LatencySample } from '../engine/types.js';

interface Props {
  latencies: LatencySample[];
}

export function LatencyWaterfall({ latencies }: Props) {
  if (latencies.length === 0) {
    return (
      <div className="panel-body" style={{ color: 'var(--text-muted)' }}>
        No sub-turn latency samples recorded yet. Run a local WebSocket call or send a prompt to capture millisecond telemetry.
      </div>
    );
  }

  // Scale bars against actual server processing latency (tool verify + egress) separately from
  // caller-initiated replan gap, so sub-millisecond dispatch spans remain clearly legible.
  const maxTurnMs = Math.max(
    4,
    ...latencies.map((l) => Math.max(l.firstTokenEgressMs ?? 0, l.toolVerifyMs ?? 0, l.llmTtftMs ?? 0))
  );

  const rowHeight = 28;
  const svgHeight = Math.max(48, latencies.length * rowHeight + 14);

  return (
    <div className="panel-body" style={{ paddingTop: 10, paddingBottom: 10 }}>
      <div
        style={{
          display: 'flex',
          justifyContent: 'space-between',
          alignItems: 'center',
          marginBottom: 8,
          gap: 8,
          flexWrap: 'wrap',
        }}
      >
        <div style={{ display: 'flex', gap: 14, fontSize: 11, color: 'var(--text-secondary)', flexWrap: 'wrap' }}>
          <span>
            <span style={{ display: 'inline-block', width: 8, height: 8, borderRadius: 2, background: '#2F81F7', marginRight: 5 }} />
            Tool verify
          </span>
          <span>
            <span style={{ display: 'inline-block', width: 8, height: 8, borderRadius: 2, background: '#22C55E', marginRight: 5 }} />
            First token egress
          </span>
          <span>
            <span style={{ display: 'inline-block', width: 8, height: 8, borderRadius: 2, background: '#F22F46', marginRight: 5 }} />
            Barge-in abort / replan
          </span>
        </div>
        <span className="panel-subtitle tabular">
          STT ingress clock: N/A (prompt lacks provider timestamp)
        </span>
      </div>

      <svg
        width="100%"
        viewBox={`0 0 840 ${svgHeight}`}
        role="img"
        aria-label="Sub-turn latency waterfall"
        style={{
          display: 'block',
          background: 'var(--bg-well)',
          border: '1px solid var(--border-hairline)',
          borderRadius: 6,
        }}
      >
        {latencies.map((sample, idx) => {
          const y = 10 + idx * rowHeight;
          const barX = 88;
          const barAreaW = 410;
          const toolW = Math.max(8, ((sample.toolVerifyMs ?? 0) / maxTurnMs) * barAreaW);
          const egressW = Math.max(14, ((sample.firstTokenEgressMs ?? 0) / maxTurnMs) * barAreaW);
          const abortMarker = sample.bargeInAbortMs !== null;

          const labelParts = [
            `tool ${(sample.toolVerifyMs ?? 0).toFixed(1)}ms`,
            `egress ${(sample.firstTokenEgressMs ?? 0).toFixed(1)}ms`,
          ];
          if (sample.bargeInAbortMs !== null) {
            labelParts.push(`abort ${sample.bargeInAbortMs.toFixed(1)}ms`);
          }
          if (sample.replanMs !== null) {
            labelParts.push(`replan ${sample.replanMs.toFixed(1)}ms`);
          }

          return (
            <g key={sample.turnEpoch}>
              <text
                x="12"
                y={y + 13}
                fill="#8B949E"
                fontSize="11"
                fontFamily="ui-monospace, SFMono-Regular, Menlo, monospace"
              >
                Epoch {sample.turnEpoch}
              </text>

              <rect x={barX} y={y + 2} width={barAreaW} height="14" rx="3" fill="#111922" />
              <rect
                x={barX}
                y={y + 2}
                width={Math.min(barAreaW, egressW)}
                height="14"
                rx="3"
                fill="rgba(34, 197, 94, 0.38)"
              />
              <rect
                x={barX}
                y={y + 2}
                width={Math.min(barAreaW, toolW)}
                height="14"
                rx="3"
                fill="#2F81F7"
              />
              {abortMarker && (
                <rect
                  x={barX + Math.min(barAreaW - 6, egressW)}
                  y={y + 1}
                  width="5"
                  height="16"
                  rx="2"
                  fill="#F22F46"
                />
              )}

              <text
                x={barX + barAreaW + 14}
                y={y + 13}
                fill="#F0F6FC"
                fontSize="11"
                fontFamily="ui-monospace, SFMono-Regular, Menlo, monospace"
              >
                {labelParts.join(' | ')}
              </text>
            </g>
          );
        })}
      </svg>
    </div>
  );
}
