import { useEffect, useRef } from 'react';
import type { OutboundDeliveryState, TurnTranscriptEntry } from '../engine/types.js';

interface Props {
  transcript: TurnTranscriptEntry[];
}

function deliveryLabel(state?: OutboundDeliveryState): { label: string; cls: string } | null {
  switch (state) {
    case 'ENQUEUED_WS':
      return { label: 'WS Enqueued', cls: 'badge-ok' };
    case 'DROPPED_STALE':
      return { label: 'Dropped (Stale)', cls: 'badge-blocked' };
    case 'OFFLINE_REPLAY':
      return { label: 'Offline Replay', cls: 'badge-warn' };
    case 'PLANNED':
      return { label: 'Planned', cls: 'badge-neutral' };
    default:
      return null;
  }
}

export function TranscriptPanel({ transcript }: Props) {
  const listRef = useRef<HTMLDivElement | null>(null);
  const stickToBottomRef = useRef(true);

  const handleScroll = () => {
    const el = listRef.current;
    if (!el) return;
    stickToBottomRef.current = el.scrollHeight - el.scrollTop - el.clientHeight < 36;
  };

  useEffect(() => {
    const el = listRef.current;
    if (el && stickToBottomRef.current) {
      el.scrollTop = el.scrollHeight;
    }
  }, [transcript.length]);

  if (transcript.length === 0) {
    return (
      <div className="panel-body" style={{ color: 'var(--text-muted)' }}>
        No voice call turns yet. Launch a WebSocket call scenario or type a caller prompt on the right rail.
      </div>
    );
  }

  return (
    <div className="panel-body" style={{ paddingTop: 9, paddingBottom: 9 }}>
      <div className="transcript-list" ref={listRef} onScroll={handleScroll}>
        {transcript.map((item) => {
          const isAlignmentUnknown = item.interrupted && item.truncationMode === 'ALIGNMENT_UNKNOWN';
          const isDropped = item.speaker === 'agent' && item.deliveryState === 'DROPPED_STALE';
          const deliv = item.speaker === 'agent' ? deliveryLabel(item.deliveryState) : null;
          return (
            <div
              key={item.id}
              className={`transcript-item ${item.interrupted || isDropped ? 'interrupted' : ''}`}
            >
              <div className="transcript-meta">
                <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
                  <span className={`speaker-tag ${item.speaker}`}>
                    {item.speaker === 'caller'
                      ? 'Caller'
                      : item.speaker === 'agent'
                        ? 'PortRelay Agent'
                        : 'System'}
                  </span>
                  <span className="tabular" style={{ color: 'var(--text-muted)' }}>
                    Epoch {item.turnEpoch}
                  </span>
                  <span className="tabular" style={{ color: 'var(--text-muted)' }}>
                    {item.language}
                  </span>
                  {deliv && (
                    <span className={`badge ${deliv.cls}`} style={{ fontSize: 10, padding: '1px 5px' }}>
                      {deliv.label}
                    </span>
                  )}
                </div>
                {item.interrupted && (
                  <span
                    className={`tabular ${isAlignmentUnknown ? 'badge badge-warn' : 'interrupt-badge'}`}
                  >
                    {isAlignmentUnknown
                      ? 'Alignment unknown'
                      : `Interrupted${item.durationUntilInterruptMs !== undefined ? ` at ${item.durationUntilInterruptMs} ms` : ''}`}
                  </span>
                )}
              </div>

              {isDropped ? (
                <div style={{ color: 'var(--text-muted)', fontSize: 12 }}>
                  <span>Not transmitted over socket:</span>
                  <span className="unsaid-tail">{item.plannedText}</span>
                </div>
              ) : isAlignmentUnknown ? (
                <div className="alignment-mismatch-box">
                  <div>
                    <span className="mismatch-label">Provider heard report:</span>{' '}
                    <span style={{ color: '#fde047' }}>
                      {item.rawReportedInterrupt || '(empty)'}
                    </span>
                  </div>
                  <div>
                    <span className="mismatch-label">Server full plan (unsplit):</span>{' '}
                    <span style={{ color: 'var(--text-secondary)' }}>{item.plannedText}</span>
                  </div>
                </div>
              ) : (
                <div style={{ color: 'var(--text-primary)' }}>
                  <span>{item.spokenText}</span>
                  {item.interrupted && item.unsaidTail && (
                    <span
                      className="unsaid-tail"
                      title="Unsaid TTS words excluded from subsequent turn context on interrupt"
                    >
                      {item.unsaidTail}
                    </span>
                  )}
                </div>
              )}
            </div>
          );
        })}
      </div>
    </div>
  );
}
