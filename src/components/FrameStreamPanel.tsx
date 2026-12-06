import { useState } from 'react';
import type { ProtocolFrameEvent } from '../engine/types.js';

interface Props {
  frames: ProtocolFrameEvent[];
}

type FrameFilter = 'all' | 'inbound' | 'outbound' | 'interrupt' | 'control';

function summarizePayload(event: ProtocolFrameEvent): string {
  const p = event.payload;
  switch (p.type) {
    case 'setup':
      return `sessionId=${p.sessionId} callSid=${p.callSid}`;
    case 'prompt':
      return p.voicePrompt ?? p.text ?? '';
    case 'interrupt':
      return `heard="${p.utteranceUntilInterrupt}" (${
        typeof p.durationUntilInterruptMs === 'number' ? `${p.durationUntilInterruptMs} ms` : 'duration N/A'
      })`;
    case 'dtmf':
      return `digit="${p.digit}"`;
    case 'error':
      return p.description;
    case 'text':
      return `${p.token}${p.last ? ' [last=true]' : ''}`;
    case 'language':
      return `tts=${p.ttsLanguage ?? '-'} stt=${p.transcriptionLanguage ?? '-'}`;
    case 'sendDigits':
      return `digits=${p.digits}`;
    case 'play':
      return `play=${p.source}`;
    case 'end':
      return p.handoffData ? `handoffData=${p.handoffData.slice(0, 72)}` : 'end call';
  }
}

function formatInspectorPayload(event: ProtocolFrameEvent): string {
  const payload = event.payload;
  const deliveryPrefix =
    event.direction === 'outbound' && event.deliveryState
      ? { deliveryState: event.deliveryState }
      : {};
  if (payload.type === 'end' && payload.handoffData) {
    try {
      const parsedHandoff = JSON.parse(payload.handoffData) as unknown;
      return JSON.stringify(
        {
          ...deliveryPrefix,
          type: 'end',
          handoffDataParsed: parsedHandoff,
        },
        null,
        2
      );
    } catch {
      return JSON.stringify({ ...deliveryPrefix, ...payload }, null, 2);
    }
  }
  return JSON.stringify({ ...deliveryPrefix, ...payload }, null, 2);
}

export function FrameStreamPanel({ frames }: Props) {
  const [filter, setFilter] = useState<FrameFilter>('all');
  const [selectedSeq, setSelectedSeq] = useState<number | null>(null);

  const filtered = frames.filter((f) => {
    if (filter === 'inbound') return f.direction === 'inbound';
    if (filter === 'outbound') return f.direction === 'outbound';
    if (filter === 'interrupt') return f.frameType === 'interrupt';
    if (filter === 'control') {
      return (
        f.frameType === 'setup' ||
        f.frameType === 'language' ||
        f.frameType === 'end' ||
        f.frameType === 'dtmf'
      );
    }
    return true;
  });

  // Default selection prefers the latest interrupt/end frame when available so key evidence is immediately visible
  const defaultFrame =
    [...filtered].reverse().find((f) => f.frameType === 'interrupt' || f.frameType === 'end') ??
    filtered.at(-1) ??
    null;
  const activeFrame = filtered.find((f) => f.seq === selectedSeq) ?? defaultFrame;

  const enqueuedCount = frames.filter(
    (f) => f.direction === 'outbound' && f.deliveryState === 'ENQUEUED_WS'
  ).length;
  const droppedCount = frames.filter(
    (f) => f.direction === 'outbound' && f.deliveryState === 'DROPPED_STALE'
  ).length;
  const outboundCount = frames.filter((f) => f.direction === 'outbound').length;

  return (
    <div className="panel">
      <div className="panel-header">
        <div>
          <h2 className="panel-title">ConversationRelay WebSocket Frame Stream</h2>
          <span className="panel-subtitle tabular">
            {frames.length} recorded frames ({enqueuedCount}/{outboundCount} outbound WS enqueued
            {droppedCount > 0 ? `, ${droppedCount} dropped` : ''})
          </span>
        </div>
        <div className="filter-row">
          {(
            [
              ['all', 'All'],
              ['inbound', 'Inbound'],
              ['outbound', 'Outbound'],
              ['interrupt', 'Interrupts'],
              ['control', 'Control & End'],
            ] as const
          ).map(([key, label]) => (
            <button
              key={key}
              type="button"
              className={`filter-pill ${filter === key ? 'active' : ''}`}
              onClick={() => setFilter(key)}
            >
              {label}
            </button>
          ))}
        </div>
      </div>

      {filtered.length === 0 ? (
        <div className="panel-body" style={{ color: 'var(--text-muted)' }}>
          No matching WebSocket frames for the current filter.
        </div>
      ) : (
        <div className="frame-split">
          <div className="frame-list">
            {filtered.map((item) => {
              const highlightStyle =
                item.frameType === 'interrupt'
                  ? { borderLeft: '3px solid #F22F46' }
                  : item.frameType === 'end' || item.frameType === 'language'
                    ? { borderLeft: '3px solid #EAB308' }
                    : undefined;
              return (
                <button
                  key={item.seq}
                  type="button"
                  style={highlightStyle}
                  className={`frame-row ${activeFrame?.seq === item.seq ? 'selected' : ''}`}
                  onClick={() => setSelectedSeq(item.seq)}
                >
                  <span className="tabular" style={{ color: 'var(--text-muted)' }}>
                    #{item.seq}
                  </span>
                  <span className={`tabular ${item.direction === 'inbound' ? 'dir-in' : 'dir-out'}`}>
                    {item.direction === 'inbound' ? 'IN' : 'OUT'}
                  </span>
                  <span
                    className={`tabular ${
                      item.frameType === 'interrupt'
                        ? 'type-interrupt'
                        : item.frameType === 'end'
                          ? 'type-end'
                          : ''
                    }`}
                  >
                    {item.frameType}
                  </span>
                  <span className="frame-preview">{summarizePayload(item)}</span>
                  <span className="tabular" style={{ color: 'var(--text-muted)', textAlign: 'right' }}>
                    {item.relativeMs.toFixed(0)} ms
                  </span>
                </button>
              );
            })}
          </div>

          <pre className="json-inspector">
            {activeFrame ? formatInspectorPayload(activeFrame) : 'Select a frame'}
          </pre>
        </div>
      )}
    </div>
  );
}
