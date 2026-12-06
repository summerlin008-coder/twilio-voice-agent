import { useState } from 'react';
import {
  Activity,
  AlertTriangle,
  PhoneCall,
  RefreshCw,
  ShieldCheck,
  Slash,
} from 'lucide-react';
import { FrameStreamPanel } from './components/FrameStreamPanel.js';
import { LatencyWaterfall } from './components/LatencyWaterfall.js';
import { LedgerAnalyticsView } from './components/LedgerAnalyticsView.js';
import { TranscriptPanel } from './components/TranscriptPanel.js';
import { TwimlSetupView } from './components/TwimlSetupView.js';
import { PROTOCOL_SCENARIOS } from './engine/scenarios.js';
import type { HandoffCallbackOutcome, ProvenanceMode } from './engine/types.js';
import { usePortRelaySocket } from './hooks/usePortRelaySocket.js';

type ActiveTab = 'workbench' | 'analytics' | 'twiml';

function provenanceDisplay(mode: ProvenanceMode): { label: string; shortLabel: string; className: string } {
  switch (mode) {
    case 'LIVE_TWILIO_CONVERSATIONRELAY':
      return {
        label: 'LIVE TWILIO CONVERSATIONRELAY',
        shortLabel: 'LIVE TWILIO',
        className: 'provenance-pill provenance-live',
      };
    case 'LOCAL_WEBSOCKET_HARNESS':
      return {
        label: 'LOCAL WEBSOCKET PROTOCOL HARNESS',
        shortLabel: 'LOCAL WS HARNESS',
        className: 'provenance-pill provenance-harness',
      };
    case 'OFFLINE_PROTOCOL_REPLAY':
      return {
        label: 'OFFLINE PROTOCOL REPLAY',
        shortLabel: 'OFFLINE REPLAY',
        className: 'provenance-pill provenance-offline',
      };
  }
}

function handoffOutcomeBadgeClass(outcome: HandoffCallbackOutcome | null): string {
  if (!outcome) return 'badge-warn';
  if (
    outcome.status === 'RECONCILIATION_MISMATCH' ||
    outcome.status === 'MALFORMED_HANDOFF_DATA' ||
    !outcome.reconciled
  ) {
    return 'badge-blocked';
  }
  return 'badge-ok';
}

export function App() {
  const {
    health,
    wsState,
    serverError,
    twimlPreview,
    sessions,
    activeSession,
    writableSessionId,
    isViewingReadOnlyRecording,
    activeProvenance,
    ledger,
    isRunningHarness,
    syntheticGuardTrial,
    setActiveSessionId,
    probeBackend,
    runScenario,
    startInteractiveSession,
    sendInteractiveFrame,
    runSyntheticGuardTrial,
    dismissSyntheticGuardTrial,
  } = usePortRelaySocket();

  const [activeTab, setActiveTab] = useState<ActiveTab>('workbench');
  const [selectedScenario, setSelectedScenario] = useState(PROTOCOL_SCENARIOS[0].id);
  const [promptInput, setPromptInput] = useState(
    'Stop, I was rerouted to Port of Oakland Gate 4. Reserve Bay 6 and check reefer temp at 6.4 C.'
  );
  const [interruptPrefix, setInterruptPrefix] = useState(
    'Verified dispatch record: SHP-88412'
  );

  const prov = provenanceDisplay(activeProvenance);

  const handleSendPrompt = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!promptInput.trim()) return;
    try {
      await sendInteractiveFrame({
        type: 'prompt',
        voicePrompt: promptInput.trim(),
        lang: activeSession?.language ?? 'en-US',
        last: true,
        confidence: 0.96,
      });
    } catch {
      // Surfacing occurs via serverError state inside usePortRelaySocket
    }
  };

  const handleInterruptNow = async () => {
    try {
      await sendInteractiveFrame({
        type: 'interrupt',
        utteranceUntilInterrupt: interruptPrefix,
        durationUntilInterruptMs: 680,
      });
    } catch {
      // Surfacing occurs via serverError state inside usePortRelaySocket
    }
  };

  const handleDtmfDigit = async (digit: string) => {
    try {
      await sendInteractiveFrame({
        type: 'dtmf',
        digit,
      });
    } catch {
      // Surfacing occurs via serverError state inside usePortRelaySocket
    }
  };

  const latestInterruptFrame = activeSession?.frames
    .filter((f) => f.frameType === 'interrupt')
    .at(-1);

  const activeShipmentPinVerified =
    activeSession?.activeShipmentId != null &&
    activeSession.verifiedPinShipmentIds.includes(activeSession.activeShipmentId);

  return (
    <div>
      <header className="topbar">
        <div className="brand-group">
          <div className="brand-mark" aria-hidden="true">
            <svg width="18" height="18" viewBox="0 0 24 24" fill="none">
              <circle cx="12" cy="12" r="9" stroke="#2F81F7" strokeWidth="1.8" />
              <path
                d="M6 12h3l2-5 2.5 10 2-5H18"
                stroke="#F22F46"
                strokeWidth="1.9"
                strokeLinecap="round"
                strokeLinejoin="round"
              />
            </svg>
          </div>
          <h1 className="brand-title">PortRelay</h1>
          <span className={prov.className} data-testid="provenance-badge">
            <span className="provenance-dot" />
            <span className="prov-label-full">{prov.label}</span>
            <span className="prov-label-short">{prov.shortLabel}</span>
          </span>
        </div>

        <nav className="nav-tabs" aria-label="Primary workbench views">
          <button
            type="button"
            className={`nav-tab ${activeTab === 'workbench' ? 'active' : ''}`}
            onClick={() => setActiveTab('workbench')}
          >
            Workbench
          </button>
          <button
            type="button"
            className={`nav-tab ${activeTab === 'analytics' ? 'active' : ''}`}
            onClick={() => setActiveTab('analytics')}
          >
            Latency & Guard
          </button>
          <button
            type="button"
            className={`nav-tab ${activeTab === 'twiml' ? 'active' : ''}`}
            onClick={() => setActiveTab('twiml')}
          >
            TwiML Setup
          </button>
        </nav>

        <div className="topbar-right">
          <span className="conn-pill tabular">
            <span
              className={`conn-dot ${
                wsState === 'CONNECTED'
                  ? 'conn-ok'
                  : wsState === 'RECONNECTING'
                    ? 'conn-warn'
                    : 'conn-off'
              }`}
            />
            <span className="conn-text-full">
              {health
                ? wsState === 'CONNECTED'
                  ? `WS Live (${sessions.length})`
                  : wsState === 'RECONNECTING'
                    ? 'Reconnecting WS'
                    : 'WS Closed'
                : 'Static Replay'}
            </span>
            <span className="conn-text-short">
              {health ? (wsState === 'CONNECTED' ? 'WS' : wsState === 'RECONNECTING' ? 'Reconn' : 'Off') : 'Replay'}
            </span>
          </span>
          <button
            type="button"
            className="btn btn-sm"
            onClick={() => void probeBackend()}
            title="Retry connection to local Node ConversationRelay WebSocket server"
          >
            <RefreshCw size={12} />
            <span className="retry-text">Retry WS</span>
          </button>
        </div>
      </header>

      {serverError && (
        <div className="banner-wrap">
          <div className="warning-banner">
            <span style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
              <AlertTriangle size={14} style={{ flexShrink: 0 }} />
              <span>{serverError}</span>
            </span>
          </div>
        </div>
      )}

      {activeTab === 'analytics' && activeSession && (
        <LedgerAnalyticsView session={activeSession} ledger={ledger} />
      )}

      {activeTab === 'twiml' && (
        <TwimlSetupView health={health} twimlPreview={twimlPreview} />
      )}

      {activeTab === 'workbench' && (
        <main className="workspace-shell">
          <section className="focal-column">
            <div className="panel">
              <div className="panel-header">
                <div style={{ minWidth: 0 }}>
                  <h2 className="panel-title">
                    <PhoneCall size={14} color="#2F81F7" />
                    Call Session Telemetry
                  </h2>
                  <span className="panel-subtitle tabular">
                    {activeSession
                      ? `${activeSession.callSid} | ${activeSession.plannerMode} | ${activeSession.epochLedgerMode}`
                      : 'No call session loaded'}
                  </span>
                </div>
                {sessions.length > 1 && (
                  <select
                    className="select-field"
                    style={{ width: 'auto', maxWidth: 250, minWidth: 0, flexShrink: 0 }}
                    aria-label="Select recorded call session"
                    value={activeSession?.sessionId ?? ''}
                    onChange={(e) => setActiveSessionId(e.target.value)}
                  >
                    {sessions.map((s) => (
                      <option key={s.sessionId} value={s.sessionId}>
                        {s.sessionId} ({s.status})
                      </option>
                    ))}
                  </select>
                )}
              </div>

              {activeSession && (
                <div className="session-metrics">
                  <div className="metric-cell">
                    <div className="metric-label">Call Status</div>
                    <div className="metric-value tabular">{activeSession.status}</div>
                  </div>
                  <div className="metric-cell">
                    <div className="metric-label">Turn Epoch</div>
                    <div className="metric-value tabular">#{activeSession.activeEpoch}</div>
                  </div>
                  <div className="metric-cell">
                    <div className="metric-label">Active Shipment</div>
                    <div className="metric-value tabular">
                      {activeSession.activeShipmentId ?? 'Unassigned'}
                    </div>
                  </div>
                  <div className="metric-cell">
                    <div className="metric-label">Active Language</div>
                    <div className="metric-value tabular">{activeSession.language}</div>
                  </div>
                  <div className="metric-cell">
                    <div className="metric-label">Active Shipment PIN</div>
                    <div className="metric-value tabular">
                      {activeShipmentPinVerified ? 'VERIFIED' : 'PENDING'}
                    </div>
                  </div>
                </div>
              )}

              <LatencyWaterfall latencies={activeSession?.latencies ?? []} />

              {latestInterruptFrame && latestInterruptFrame.payload.type === 'interrupt' && (
                <div className="pinned-interrupt-strip tabular" data-testid="pinned-interrupt-strip">
                  <span className="badge badge-blocked">
                    Barge-in Frame #{latestInterruptFrame.seq}
                  </span>
                  <span className="pinned-interrupt-text">
                    heard="{latestInterruptFrame.payload.utteranceUntilInterrupt}"
                  </span>
                  <span
                    className="badge badge-neutral tabular"
                    style={{ flex: '0 0 auto', whiteSpace: 'nowrap' }}
                  >
                    {typeof latestInterruptFrame.payload.durationUntilInterruptMs === 'number'
                      ? `${latestInterruptFrame.payload.durationUntilInterruptMs} ms`
                      : 'duration N/A'}
                  </span>
                </div>
              )}

              {activeSession?.handoff && (
                <div className="pinned-handoff-strip tabular" data-testid="pinned-handoff-strip">
                  <span className="badge badge-blocked">{activeSession.handoff.ruleId}</span>
                  <span className="pinned-interrupt-text">
                    Queue: {activeSession.handoff.escalationQueue} ({activeSession.handoff.severity})
                  </span>
                  <span className={`badge ${handoffOutcomeBadgeClass(activeSession.handoffOutcome)}`}>
                    {activeSession.handoffOutcome
                      ? activeSession.handoffOutcome.status
                      : activeSession.provenance === 'OFFLINE_PROTOCOL_REPLAY'
                        ? 'NOT APPLICABLE — OFFLINE REPLAY'
                        : activeSession.provenance === 'LOCAL_WEBSOCKET_HARNESS'
                          ? 'CALLBACK NOT EXERCISED BY HARNESS'
                          : 'AWAITING /twiml/handoff'}
                  </span>
                </div>
              )}
            </div>

            <div className="panel">
              <div className="panel-header">
                <div>
                  <h2 className="panel-title">
                    <Slash size={14} color="#F22F46" />
                    Transcript and Barge-In Context Truncation
                  </h2>
                  <span className="panel-subtitle">
                    Unsaid TTS words excluded from subsequent turn context on interrupt
                  </span>
                </div>
              </div>
              <TranscriptPanel transcript={activeSession?.transcript ?? []} />
            </div>

            <FrameStreamPanel frames={activeSession?.frames ?? []} />
          </section>

          <aside className="rail-column">
            <div className="panel">
              <div className="panel-header">
                <h2 className="panel-title">
                  <Activity size={14} color="#2F81F7" />
                  Protocol Harness & Live Call Input
                </h2>
              </div>
              <div className="panel-body" style={{ display: 'flex', flexDirection: 'column', gap: 9 }}>
                <div>
                  <label
                    htmlFor="scenario-select"
                    style={{ display: 'block', fontSize: 11, color: 'var(--text-muted)', marginBottom: 4 }}
                  >
                    Freight Exception Scenario
                  </label>
                  <select
                    id="scenario-select"
                    className="select-field"
                    value={selectedScenario}
                    onChange={(e) => setSelectedScenario(e.target.value)}
                  >
                    {PROTOCOL_SCENARIOS.map((sc) => (
                      <option key={sc.id} value={sc.id}>
                        {sc.title}
                      </option>
                    ))}
                  </select>
                </div>

                <div style={{ display: 'flex', gap: 8 }}>
                  <button
                    type="button"
                    className="btn btn-primary"
                    style={{ flex: 1 }}
                    disabled={isRunningHarness}
                    onClick={() => void runScenario(selectedScenario)}
                  >
                    {isRunningHarness
                      ? 'Streaming WS frames...'
                      : health
                        ? 'Run local WS call'
                        : 'Replay protocol scenario'}
                  </button>
                  <button
                    type="button"
                    className="btn"
                    onClick={() => void startInteractiveSession().catch(() => {})}
                  >
                    New session
                  </button>
                </div>

                <div className="target-session-note tabular">
                  {isViewingReadOnlyRecording
                    ? `Viewing read-only session. Live controls target ${writableSessionId ?? 'a new interactive session'}.`
                    : `Interactive target: ${writableSessionId ?? 'Auto-opens on send'}`}
                </div>

                <form
                  onSubmit={(e) => void handleSendPrompt(e)}
                  style={{
                    display: 'flex',
                    flexDirection: 'column',
                    gap: 6,
                    paddingTop: 6,
                    borderTop: '1px solid var(--border-hairline)',
                  }}
                >
                  <label htmlFor="prompt-input" style={{ fontSize: 11, color: 'var(--text-muted)' }}>
                    Send Caller Voice Prompt
                  </label>
                  <textarea
                    id="prompt-input"
                    rows={2}
                    className="input-field"
                    value={promptInput}
                    onChange={(e) => setPromptInput(e.target.value)}
                  />
                  <div style={{ display: 'flex', gap: 6 }}>
                    <button type="submit" className="btn btn-primary btn-sm" style={{ flex: 1 }}>
                      Send prompt
                    </button>
                    <button
                      type="button"
                      className="btn btn-sm"
                      onClick={() =>
                        void sendInteractiveFrame({
                          type: 'prompt',
                          voicePrompt: 'Cambiar a español por favor',
                          lang: 'es-ES',
                          last: true,
                        }).catch(() => {})
                      }
                    >
                      Switch to Spanish
                    </button>
                  </div>
                </form>

                <div
                  style={{
                    display: 'flex',
                    flexDirection: 'column',
                    gap: 6,
                    paddingTop: 6,
                    borderTop: '1px solid var(--border-hairline)',
                  }}
                >
                  <label htmlFor="interrupt-input" style={{ fontSize: 11, color: 'var(--text-muted)' }}>
                    Barge-In Interrupt (utteranceUntilInterrupt)
                  </label>
                  <input
                    id="interrupt-input"
                    className="input-field"
                    value={interruptPrefix}
                    onChange={(e) => setInterruptPrefix(e.target.value)}
                  />
                  <div style={{ display: 'flex', gap: 6 }}>
                    <button
                      type="button"
                      className="btn btn-danger btn-sm"
                      style={{ flex: 1 }}
                      onClick={() => void handleInterruptNow()}
                    >
                      Interrupt mid-stream
                    </button>
                    <button
                      type="button"
                      className="btn btn-sm"
                      onClick={() =>
                        void sendInteractiveFrame({
                          type: 'error',
                          description: 'Twilio TTS synthesis stream timeout (simulated fault)',
                        }).catch(() => {})
                      }
                    >
                      Inject fault
                    </button>
                  </div>
                </div>

                <div style={{ paddingTop: 6, borderTop: '1px solid var(--border-hairline)' }}>
                  <div style={{ fontSize: 11, color: 'var(--text-muted)', marginBottom: 6 }}>
                    DTMF Keypad (PIN 4492 or 0 for Broker)
                  </div>
                  <div className="dtmf-grid">
                    {['1', '2', '3', '4', '5', '6', '7', '8', '9', '*', '0', '#'].map((digit) => (
                      <button
                        key={digit}
                        type="button"
                        className="dtmf-key"
                        onClick={() => void handleDtmfDigit(digit)}
                      >
                        {digit}
                      </button>
                    ))}
                  </div>
                </div>
              </div>
            </div>

            <div className="panel">
              <div className="panel-header">
                <h2 className="panel-title">
                  <ShieldCheck size={14} color="#22C55E" />
                  Verbal Commitment Guard
                </h2>
                {activeSession && (
                  <button
                    type="button"
                    className="btn btn-sm"
                    onClick={() => runSyntheticGuardTrial(activeSession)}
                  >
                    Test guard block
                  </button>
                )}
              </div>
              <div className="panel-body" style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
                {syntheticGuardTrial && (
                  <div className="synthetic-guard-card">
                    <div
                      style={{
                        display: 'flex',
                        justifyContent: 'space-between',
                        alignItems: 'center',
                        marginBottom: 4,
                        gap: 6,
                      }}
                    >
                      <span className="badge badge-warn">ISOLATED GUARD TRIAL</span>
                      <button
                        type="button"
                        className="btn btn-sm"
                        style={{ padding: '2px 6px', fontSize: 10 }}
                        onClick={dismissSyntheticGuardTrial}
                      >
                        Dismiss
                      </button>
                    </div>
                    <div style={{ fontSize: 11, color: 'var(--text-secondary)' }}>
                      {syntheticGuardTrial.reason}
                    </div>
                  </div>
                )}

                {!activeSession ||
                (activeSession.receipts.length === 0 && activeSession.guardDecisions.length === 0) ? (
                  <span style={{ color: 'var(--text-muted)', fontSize: 12 }}>
                    No tool receipts or commitment checks recorded in this call yet.
                  </span>
                ) : (
                  <>
                    {[...activeSession.guardDecisions].reverse().map((g) => {
                      const badgeCls =
                        g.outcome === 'BLOCKED_UNVERIFIED'
                          ? 'badge-blocked'
                          : g.outcome === 'VERIFIED_CLAIM'
                            ? 'badge-ok'
                            : 'badge-neutral';
                      const badgeLabel =
                        g.outcome === 'BLOCKED_UNVERIFIED'
                          ? 'BLOCKED UNVERIFIED'
                          : g.outcome === 'VERIFIED_CLAIM'
                            ? 'VERIFIED'
                            : 'NO PROTECTED CLAIM';
                      return (
                        <div
                          key={g.id}
                          style={{
                            border: `1px solid ${g.blocked ? 'rgba(242, 47, 70, 0.45)' : 'var(--border-hairline)'}`,
                            background: 'var(--bg-well)',
                            borderRadius: 6,
                            padding: 8,
                          }}
                        >
                          <div
                            style={{
                              display: 'flex',
                              justifyContent: 'space-between',
                              alignItems: 'center',
                              marginBottom: 4,
                            }}
                          >
                            <span className="tabular" style={{ fontSize: 11, fontWeight: 600 }}>
                              Guard Epoch {g.turnEpoch}
                            </span>
                            <span className={`badge ${badgeCls}`}>{badgeLabel}</span>
                          </div>
                          <div style={{ fontSize: 11, color: 'var(--text-secondary)' }}>{g.reason}</div>
                        </div>
                      );
                    })}

                    {activeSession.receipts.map((r) => (
                      <div
                        key={r.receiptId}
                        style={{
                          border: '1px solid var(--border-hairline)',
                          background: 'var(--bg-well)',
                          borderRadius: 6,
                          padding: 8,
                        }}
                      >
                        <div
                          style={{
                            display: 'flex',
                            justifyContent: 'space-between',
                            alignItems: 'center',
                            marginBottom: 4,
                          }}
                        >
                          <span className="tabular" style={{ fontSize: 11, fontWeight: 600 }}>
                            {r.tool}
                          </span>
                          <span className={`badge ${r.verified ? 'badge-ok' : 'badge-blocked'}`}>
                            {r.authoritativeStatus}
                          </span>
                        </div>
                        <div style={{ fontSize: 11, color: 'var(--text-secondary)' }}>{r.summary}</div>
                      </div>
                    ))}
                  </>
                )}
              </div>
            </div>

            {activeSession?.handoff && (
              <div className="panel" style={{ borderColor: 'rgba(242, 47, 70, 0.5)' }}>
                <div className="panel-header">
                  <h2 className="panel-title">Deterministic Escalation Handoff</h2>
                  <span className="badge badge-blocked">{activeSession.handoff.ruleId}</span>
                </div>
                {activeSession.handoffOutcome && (
                  <div
                    style={{
                      padding: '6px 12px',
                      borderBottom: '1px solid var(--border-hairline)',
                      background: 'var(--bg-well)',
                      fontSize: 11,
                      display: 'flex',
                      justifyContent: 'space-between',
                      gap: 8,
                    }}
                  >
                    <span className="tabular">Action Callback</span>
                    <span
                      className={`badge ${handoffOutcomeBadgeClass(activeSession.handoffOutcome)} tabular`}
                    >
                      {activeSession.handoffOutcome.status}
                    </span>
                  </div>
                )}
                <pre className="json-inspector" style={{ maxHeight: 200 }}>
                  {JSON.stringify(activeSession.handoff, null, 2)}
                </pre>
              </div>
            )}
          </aside>
        </main>
      )}
    </div>
  );
}
export default App;
