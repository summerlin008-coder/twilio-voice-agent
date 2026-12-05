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

  const maxMs = Math.max(
    40,
    ...latencies.map((l) =>
      Math.max(
        l.firstTokenEgressMs ?? 0,
        (l.toolVerifyMs ?? 0) + (l.llmTtftMs ?? 0),
        l.replanMs ?? 0
      )
    )
  );

  return (
    <div className="panel-body">
      <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: 10, gap: 8, flexWrap: 'wrap' }}>
        <div style={{ display: 'flex', gap: 14, fontSize: 11, color: 'var(--text-secondary)', flexWrap: 'wrap' }}>
          <span>
            <span style={{ display: 'inline-block', width: 9, height: 9, borderRadius: 2, background: '#2F81F7', marginRight: 5 }} />
            Tool verify (ms)
          </span>
          <span>
            <span style={{ display: 'inline-block', width: 9, height: 9, borderRadius: 2, background: '#22C55E', marginRight: 5 }} />
            First token egress (ms)
          </span>
          <span>
            <span style={{ display: 'inline-block', width: 9, height: 9, borderRadius: 2, background: '#F22F46', marginRight: 5 }} />
            Barge-in abort / replan (ms)
          </span>
        </div>
        <span className="panel-subtitle tabular">
          STT ingress clock: N/A (prompt frame lacks provider timestamp)
        </span>
      </div>

      <svg
        width="100%"
        viewBox={`0 0 720 ${Math.max(64, latencies.length * 36 + 18)}`}
        role="img"
        aria-label="Sub-turn latency waterfall"
        style={{ display: 'block', background: 'var(--bg-well)', border: '1px solid var(--border-hairline)', borderRadius: 6 }}
      >
        {latencies.map((sample, idx) => {
          const y = 14 + idx * 36;
          const barX = 110;
          const barAreaW = 470;
          const toolW = Math.max(4, ((sample.toolVerifyMs ?? 0) / maxMs) * barAreaW);
          const egressW = Math.max(6, ((sample.firstTokenEgressMs ?? 0) / maxMs) * barAreaW);
          const abortW = sample.bargeInAbortMs !== null ? Math.max(4, (sample.bargeInAbortMs / maxMs) * barAreaW) : 0;

          return (
            <g key={sample.turnEpoch}>
              <text
                x="12"
                y={y + 15}
                fill="#8B949E"
                fontSize="11"
                fontFamily="ui-monospace, SFMono-Regular, Menlo, monospace"
              >
                Epoch {sample.turnEpoch}
              </text>

              <rect x={barX} y={y + 3} width={barAreaW} height="16" rx="3" fill="#111922" />
              <rect x={barX} y={y + 3} width={Math.min(barAreaW, egressW)} height="16" rx="3" fill="rgba(34, 197, 94, 0.35)" />
              <rect x={barX} y={y + 3} width={Math.min(barAreaW, toolW)} height="16" rx="3" fill="#2F81F7" />
              {abortW > 0 && (
                <rect x={barX} y={y + 20} width={Math.min(barAreaW, abortW)} height="4" rx="2" fill="#F22F46" />
              )}

              <text
                x={barX + barAreaW + 12}
                y={y + 15}
                fill="#F0F6FC"
                fontSize="11"
                fontFamily="ui-monospace, SFMono-Regular, Menlo, monospace"
              >
                {`${(sample.firstTokenEgressMs ?? 0).toFixed(1)} ms`}
                {sample.bargeInAbortMs !== null ? ` | abort ${sample.bargeInAbortMs.toFixed(1)}` : ''}
                {sample.replanMs !== null ? ` | replan ${sample.replanMs.toFixed(1)}` : ''}
              </text>
            </g>
          );
        })}
      </svg>
    </div>
  );
}
