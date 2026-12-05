import { useEffect, useRef } from 'react';
import type { TurnTranscriptEntry } from '../engine/types.js';

interface Props {
  transcript: TurnTranscriptEntry[];
}

export function TranscriptPanel({ transcript }: Props) {
  const listRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    if (listRef.current) {
      listRef.current.scrollTop = listRef.current.scrollHeight;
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
    <div className="panel-body">
      <div className="transcript-list" ref={listRef}>
        {transcript.map((item) => (
          <div
            key={item.id}
            className={`transcript-item ${item.interrupted ? 'interrupted' : ''}`}
          >
            <div className="transcript-meta">
              <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                <span className={`speaker-tag ${item.speaker}`}>
                  {item.speaker === 'caller' ? 'Caller' : item.speaker === 'agent' ? 'PortRelay Agent' : 'System'}
                </span>
                <span className="tabular" style={{ color: 'var(--text-muted)' }}>
                  Epoch {item.turnEpoch}
                </span>
                <span className="tabular" style={{ color: 'var(--text-muted)' }}>
                  {item.language}
                </span>
              </div>
              {item.interrupted && (
                <span className="interrupt-badge tabular">
                  Interrupted{item.durationUntilInterruptMs !== undefined ? ` at ${item.durationUntilInterruptMs} ms` : ''}
                </span>
              )}
            </div>

            <div style={{ color: 'var(--text-primary)' }}>
              <span>{item.spokenText}</span>
              {item.interrupted && item.unsaidTail && (
                <span
                  className="unsaid-tail"
                  title="Discarded from LLM context on ConversationRelay interrupt"
                >
                  {item.unsaidTail}
                </span>
              )}
            </div>
          </div>
        ))}
      </div>
    </div>
  );
}
