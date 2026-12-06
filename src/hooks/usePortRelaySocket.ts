import { useCallback, useEffect, useRef, useState } from 'react';
import { ConversationRelayOrchestrator } from '../engine/agentOrchestrator.js';
import { evaluateCommitmentGuard } from '../engine/commitmentGuard.js';
import {
  createInitialFreightLedger,
  type FreightLedgerSnapshot,
} from '../engine/freightLedger.js';
import { PROTOCOL_SCENARIOS } from '../engine/scenarios.js';
import type {
  CallSessionState,
  CommitmentGuardDecision,
  InboundRelayMessage,
  ProvenanceMode,
} from '../engine/types.js';

export interface HealthStatus {
  ok: boolean;
  service: string;
  twilioConfigured: boolean;
  twilioValidateSignature: boolean;
  openaiConfigured: boolean;
  publicDomainConfigured: boolean;
  plannerMode: 'OPENAI_STREAMING' | 'DETERMINISTIC_POLICY_PLANNER';
  activeSessionCount: number;
  retainedSessionCount?: number;
}

export type WsConnectionState = 'CONNECTED' | 'RECONNECTING' | 'DISCONNECTED';

function resolveServerHttpBase(): string {
  if (import.meta.env.VITE_SERVER_ORIGIN) {
    return String(import.meta.env.VITE_SERVER_ORIGIN);
  }
  if (typeof window === 'undefined') {
    return 'http://127.0.0.1:8788';
  }
  const isLocalHost =
    window.location.hostname === '127.0.0.1' || window.location.hostname === 'localhost';
  if (isLocalHost) {
    const targetPort = String(import.meta.env.VITE_SERVER_PORT ?? '8788');
    if (window.location.port && window.location.port !== targetPort) {
      return `http://127.0.0.1:${targetPort}`;
    }
    return window.location.origin;
  }
  return window.location.origin;
}

const DEFAULT_HTTP_BASE = resolveServerHttpBase();
const DEFAULT_WS_BASE = DEFAULT_HTTP_BASE.replace(/^http/, 'ws');

const FALLBACK_TWIML = `<?xml version="1.0" encoding="UTF-8"?>
<Response>
  <Connect action="https://YOUR_PUBLIC_DOMAIN/twiml/handoff" method="POST">
    <ConversationRelay
      url="wss://YOUR_PUBLIC_DOMAIN/ws/conversation-relay"
      welcomeGreeting="PortRelay Dispatch online. State your five-digit shipment ID or press your carrier PIN."
      ttsProvider="ElevenLabs"
      voice="FGY2WhTYpPnrIDTdsKH5"
      transcriptionProvider="Deepgram"
      interruptible="any"
      welcomeGreetingInterruptible="any"
      interruptSensitivity="medium"
      dtmfDetection="true"
      partialPrompts="true"
    />
  </Connect>
</Response>`;

export function usePortRelaySocket() {
  const [health, setHealth] = useState<HealthStatus | null>(null);
  const [wsState, setWsState] = useState<WsConnectionState>('DISCONNECTED');
  const [serverError, setServerError] = useState<string | null>(null);
  const [twimlPreview, setTwimlPreview] = useState<string>(FALLBACK_TWIML);
  const [sessions, setSessions] = useState<CallSessionState[]>([]);
  const [activeSessionId, setActiveSessionId] = useState<string | null>(null);
  const [writableSessionId, setWritableSessionId] = useState<string | null>(null);
  const [ledger, setLedger] = useState<FreightLedgerSnapshot>(() => createInitialFreightLedger());
  const [isRunningHarness, setIsRunningHarness] = useState(false);
  const [syntheticGuardTrial, setSyntheticGuardTrial] =
    useState<CommitmentGuardDecision | null>(null);

  const liveSocketRef = useRef<WebSocket | null>(null);
  const writableSessionRef = useRef<string | null>(null);
  const sessionVersionsRef = useRef<Map<string, number>>(new Map());
  const interactiveSocketGenRef = useRef<number>(0);
  const interactiveSetupPromiseRef = useRef<Promise<void> | null>(null);
  const telemetryWsRef = useRef<WebSocket | null>(null);
  const offlineOrchRef = useRef<ConversationRelayOrchestrator | null>(null);
  const manualSelectionRef = useRef<boolean>(false);
  const reconnectAttemptRef = useRef<number>(0);
  const reconnectTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  const setWritableTarget = useCallback((id: string | null) => {
    writableSessionRef.current = id;
    setWritableSessionId(id);
  }, []);

  const releaseTerminalLiveSocket = useCallback(
    (session: CallSessionState) => {
      if (
        writableSessionRef.current === session.sessionId &&
        (session.status === 'ESCALATED' || session.status === 'ENDED')
      ) {
        if (liveSocketRef.current && liveSocketRef.current.readyState === WebSocket.OPEN) {
          liveSocketRef.current.close(1000, 'Session terminal');
        }
        liveSocketRef.current = null;
        setWritableTarget(null);
      }
    },
    [setWritableTarget]
  );

  const selectSessionManually = useCallback((sessionId: string) => {
    manualSelectionRef.current = true;
    setActiveSessionId(sessionId);
  }, []);

  const mergeSessionsMonotonically = useCallback(
    (incomingList: CallSessionState[], allowAutoSelect: boolean) => {
      const nonEmpty = incomingList.filter((s) => s.frames.length > 0);
      if (nonEmpty.length === 0) return;

      const accepted: CallSessionState[] = [];
      for (const incoming of nonEmpty) {
        const knownVer = sessionVersionsRef.current.get(incoming.sessionId) ?? -1;
        if (incoming.stateVersion >= knownVer) {
          sessionVersionsRef.current.set(incoming.sessionId, incoming.stateVersion);
          accepted.push(incoming);
          releaseTerminalLiveSocket(incoming);
        }
      }
      if (accepted.length === 0) return;

      setSessions((prev) => {
        const byId = new Map(prev.map((s) => [s.sessionId, s]));
        for (const incoming of accepted) {
          const curr = byId.get(incoming.sessionId);
          if (!curr || incoming.stateVersion >= curr.stateVersion) {
            byId.set(incoming.sessionId, incoming);
          }
        }
        return Array.from(byId.values());
      });
      if (allowAutoSelect && !manualSelectionRef.current) {
        setActiveSessionId((curr) =>
          curr && accepted.some((s) => s.sessionId === curr) ? curr : accepted[0].sessionId
        );
      }
      if (accepted[0].ledger && !manualSelectionRef.current) {
        setLedger(accepted[0].ledger);
      }
    },
    [releaseTerminalLiveSocket]
  );

  const upsertSession = useCallback(
    (next: CallSessionState, forceSelect = false) => {
      const knownVer = sessionVersionsRef.current.get(next.sessionId) ?? -1;
      if (knownVer > next.stateVersion) {
        return;
      }
      sessionVersionsRef.current.set(next.sessionId, next.stateVersion);
      releaseTerminalLiveSocket(next);
      setSessions((prev) => {
        const idx = prev.findIndex((s) => s.sessionId === next.sessionId);
        if (idx === -1) return [next, ...prev];
        if (prev[idx].stateVersion > next.stateVersion) {
          return prev;
        }
        const copy = [...prev];
        copy[idx] = next;
        return copy;
      });
      if (next.ledger) {
        setLedger(next.ledger);
      }
      if (forceSelect || !manualSelectionRef.current) {
        setActiveSessionId(next.sessionId);
      }
    },
    [releaseTerminalLiveSocket]
  );

  const probeBackend = useCallback(async () => {
    const isLocalOrigin =
      typeof window !== 'undefined' &&
      (window.location.hostname === '127.0.0.1' || window.location.hostname === 'localhost');

    try {
      const res = await fetch(`${DEFAULT_HTTP_BASE}/health`);
      const contentType = res.headers.get('content-type') ?? '';
      if (!res.ok || !contentType.includes('application/json')) {
        throw new Error(`Backend /health returned HTTP ${res.status}`);
      }
      const data = (await res.json()) as HealthStatus;
      if (!data.ok || data.service !== 'portrelay-conversation-relay') {
        throw new Error('Unexpected /health payload');
      }
      setHealth(data);
      setServerError(null);

      try {
        const twimlRes = await fetch(`${DEFAULT_HTTP_BASE}/twiml`);
        if (twimlRes.ok) {
          setTwimlPreview(await twimlRes.text());
        }
      } catch {
        // Keep template fallback if signature enforcement blocks unauthenticated GET /twiml
      }

      const sessRes = await fetch(`${DEFAULT_HTTP_BASE}/api/sessions`);
      if (sessRes.ok) {
        const list = (await sessRes.json()) as { sessions: CallSessionState[] };
        mergeSessionsMonotonically(list.sessions, true);
      }
    } catch (err) {
      setHealth(null);
      setWsState('DISCONNECTED');
      if (!isLocalOrigin) {
        setServerError('Static web build detected; running isolated Offline Protocol Replay engine.');
        return;
      }
      setServerError(
        `Local WebSocket server unreachable at ${DEFAULT_HTTP_BASE}: ${
          err instanceof Error ? err.message : 'connection refused'
        }. Use "Retry WS" after starting npm run start:server, or run Offline Protocol Replay.`
      );
    }
  }, [mergeSessionsMonotonically]);

  useEffect(() => {
    void probeBackend();
  }, [probeBackend]);

  useEffect(() => {
    if (!health) {
      telemetryWsRef.current?.close();
      telemetryWsRef.current = null;
      setWsState('DISCONNECTED');
      return;
    }

    let disposed = false;

    const connectTelemetry = () => {
      if (disposed) return;
      const ws = new WebSocket(`${DEFAULT_WS_BASE}/ws/telemetry`);
      telemetryWsRef.current = ws;

      ws.onopen = () => {
        if (disposed) return;
        reconnectAttemptRef.current = 0;
        setWsState('CONNECTED');
        setServerError(null);
      };

      ws.onmessage = (evt) => {
        try {
          const msg = JSON.parse(String(evt.data)) as
            | { type: 'sessions_list'; sessions: CallSessionState[] }
            | { type: 'session_update'; session: CallSessionState };

          if (msg.type === 'sessions_list') {
            mergeSessionsMonotonically(msg.sessions, true);
          } else if (msg.type === 'session_update') {
            upsertSession(msg.session, false);
          }
        } catch {
          // Ignore malformed telemetry envelope
        }
      };

      ws.onclose = () => {
        if (disposed) return;
        setWsState('RECONNECTING');
        const attempt = reconnectAttemptRef.current;
        reconnectAttemptRef.current = attempt + 1;
        const delayMs = Math.min(8000, 500 * Math.pow(2, attempt));
        reconnectTimerRef.current = setTimeout(() => {
          connectTelemetry();
        }, delayMs);
      };

      ws.onerror = () => {
        ws.close();
      };
    };

    connectTelemetry();

    return () => {
      disposed = true;
      if (reconnectTimerRef.current) {
        clearTimeout(reconnectTimerRef.current);
      }
      telemetryWsRef.current?.close();
      telemetryWsRef.current = null;
    };
  }, [health, upsertSession]);

  // Seed initial offline replay snapshot if no session exists yet (kept strictly read-only)
  useEffect(() => {
    if (sessions.length > 0) return;
    const initReplay = async () => {
      const orch = new ConversationRelayOrchestrator({
        sessionId: 'OFFLINE-REPLAY-88412',
        callSid: 'OFFLINE-REPLAY-CALL-88412',
        provenance: 'OFFLINE_PROTOCOL_REPLAY',
      });
      for (const step of PROTOCOL_SCENARIOS[0].steps) {
        const frame = structuredClone(step.frame);
        if (frame.type === 'setup') {
          frame.sessionId = 'OFFLINE-REPLAY-88412';
          frame.callSid = 'OFFLINE-REPLAY-CALL-88412';
        }
        await orch.handleMessage(frame);
      }
      const snap = orch.getSnapshot();
      setLedger(orch.getLedgerSnapshot());
      upsertSession(snap, true);
    };
    void initReplay();
  }, [sessions.length, upsertSession]);

  const runScenario = useCallback(
    async (scenarioId: string) => {
      setIsRunningHarness(true);
      manualSelectionRef.current = false;
      try {
        if (health) {
          const res = await fetch(`${DEFAULT_HTTP_BASE}/api/harness/run`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ scenarioId }),
          });
          if (!res.ok) {
            throw new Error(`Harness failed with HTTP ${res.status}`);
          }
          const payload = (await res.json()) as { session: CallSessionState };
          upsertSession(payload.session, true);
          setServerError(null);
        } else {
          const scenario =
            PROTOCOL_SCENARIOS.find((s) => s.id === scenarioId) ?? PROTOCOL_SCENARIOS[0];
          const suffix = Date.now().toString(36).slice(-4).toUpperCase();
          const orch = new ConversationRelayOrchestrator({
            sessionId: `OFFLINE-REPLAY-${scenario.shipmentId}-${suffix}`,
            callSid: `OFFLINE-REPLAY-CALL-${suffix}`,
            provenance: 'OFFLINE_PROTOCOL_REPLAY',
          });
          for (const step of scenario.steps) {
            const frame = structuredClone(step.frame);
            if (frame.type === 'setup') {
              frame.sessionId = `OFFLINE-REPLAY-${scenario.shipmentId}-${suffix}`;
              frame.callSid = `OFFLINE-REPLAY-CALL-${suffix}`;
            }
            await orch.handleMessage(frame);
          }
          setLedger(orch.getLedgerSnapshot());
          upsertSession(orch.getSnapshot(), true);
        }
      } catch (err) {
        setServerError(err instanceof Error ? err.message : 'Scenario execution failed');
      } finally {
        setIsRunningHarness(false);
      }
    },
    [health, upsertSession]
  );

  const startInteractiveSession = useCallback(async () => {
    if (interactiveSetupPromiseRef.current) {
      await interactiveSetupPromiseRef.current;
      return;
    }

    const setupTask = (async () => {
      const gen = ++interactiveSocketGenRef.current;
      // Clear prior writable ownership immediately so concurrent sends or stale terminal telemetry
      // on an older session cannot target or close the replacement socket during setup handshake.
      setWritableTarget(null);
      const priorWs = liveSocketRef.current;
      liveSocketRef.current = null;
      if (priorWs) {
        try {
          priorWs.close(1000, 'Replaced by new interactive session');
        } catch {
          // ignore cleanup errors on prior socket
        }
      }

      manualSelectionRef.current = false;
      const suffix = Date.now().toString(36).slice(-4).toUpperCase();
      const sessionId = health
        ? `HARNESS-LOCAL-INTERACTIVE-${suffix}`
        : `OFFLINE-REPLAY-INTERACTIVE-${suffix}`;
      const callSid = health
        ? `HARNESS-LOCAL-CALL-${suffix}`
        : `OFFLINE-REPLAY-CALL-${suffix}`;

      const setupFrame: InboundRelayMessage = {
        type: 'setup',
        sessionId,
        callSid,
        from: 'WORKBENCH-CALLER',
        to: 'PORTRELAY-DISPATCH',
        customParameters: { interactive: 'true' },
      };

      if (health) {
        const ws = new WebSocket(`${DEFAULT_WS_BASE}/ws/harness`);
        liveSocketRef.current = ws;
        await new Promise<void>((resolve, reject) => {
          let settled = false;
          const timeout = setTimeout(() => {
            if (settled) return;
            settled = true;
            if (interactiveSocketGenRef.current === gen && liveSocketRef.current === ws) {
              liveSocketRef.current = null;
              setWritableTarget(null);
            }
            reject(new Error('Timed out waiting for interactive WebSocket setup acknowledgement.'));
            try {
              ws.close(1000, 'Interactive setup timeout');
            } catch {
              // Ignore socket cleanup errors after rejection
            }
          }, 4500);

          ws.onmessage = (evt) => {
            if (settled) return;
            try {
              const msg = JSON.parse(String(evt.data)) as { type?: string; last?: boolean };
              if (msg.type === 'text' && msg.last === true) {
                settled = true;
                clearTimeout(timeout);
                ws.onmessage = null;
                resolve();
              }
            } catch {
              // ignore non-JSON
            }
          };
          ws.onopen = () => {
            ws.send(JSON.stringify(setupFrame));
          };
          ws.onerror = () => {
            if (settled) return;
            settled = true;
            clearTimeout(timeout);
            reject(new Error('Failed to open live WebSocket session'));
          };
        });
        ws.onclose = () => {
          if (interactiveSocketGenRef.current === gen && liveSocketRef.current === ws) {
            liveSocketRef.current = null;
            if (writableSessionRef.current === sessionId) {
              setWritableTarget(null);
            }
          }
        };
        if (interactiveSocketGenRef.current === gen && liveSocketRef.current === ws) {
          setWritableTarget(sessionId);
          setActiveSessionId(sessionId);
        }
      } else {
        const orch = new ConversationRelayOrchestrator({
          sessionId,
          callSid,
          provenance: 'OFFLINE_PROTOCOL_REPLAY',
        });
        offlineOrchRef.current = orch;
        await orch.handleMessage(setupFrame);
        setWritableTarget(sessionId);
        setLedger(orch.getLedgerSnapshot());
        upsertSession(orch.getSnapshot(), true);
      }
    })();

    interactiveSetupPromiseRef.current = setupTask;
    try {
      await setupTask;
      setServerError(null);
    } catch (err) {
      setServerError(err instanceof Error ? err.message : 'Interactive session setup failed');
      throw err;
    } finally {
      if (interactiveSetupPromiseRef.current === setupTask) {
        interactiveSetupPromiseRef.current = null;
      }
    }
  }, [health, setWritableTarget, upsertSession]);

  const sendInteractiveFrame = useCallback(
    async (frame: InboundRelayMessage) => {
      manualSelectionRef.current = false;
      if (interactiveSetupPromiseRef.current) {
        await interactiveSetupPromiseRef.current;
      }
      if (
        health &&
        writableSessionRef.current &&
        liveSocketRef.current &&
        liveSocketRef.current.readyState === WebSocket.OPEN
      ) {
        liveSocketRef.current.send(JSON.stringify(frame));
        return;
      }

      if (health) {
        await startInteractiveSession();
        if (liveSocketRef.current && liveSocketRef.current.readyState === WebSocket.OPEN) {
          liveSocketRef.current.send(JSON.stringify(frame));
          return;
        }
      }

      if (!offlineOrchRef.current || offlineOrchRef.current.isTerminal()) {
        await startInteractiveSession();
      }
      if (offlineOrchRef.current) {
        await offlineOrchRef.current.handleMessage(frame);
        setLedger(offlineOrchRef.current.getLedgerSnapshot());
        upsertSession(offlineOrchRef.current.getSnapshot(), true);
      }
    },
    [health, startInteractiveSession, upsertSession]
  );

  const runSyntheticGuardTrial = useCallback((session: CallSessionState) => {
    const decision = evaluateCommitmentGuard({
      proposedText:
        'Bay 9 is confirmed at Port of Oakland Gate 4 and load is authorized to proceed through customs.',
      turnEpoch: session.activeEpoch + 1,
      activeShipmentId: session.activeShipmentId ?? 'SHP-88412',
      receipts: session.receipts,
      language: session.language,
    });
    setSyntheticGuardTrial(decision);
  }, []);

  const dismissSyntheticGuardTrial = useCallback(() => {
    setSyntheticGuardTrial(null);
  }, []);

  const activeSession =
    sessions.find((s) => s.sessionId === activeSessionId) ?? sessions[0] ?? null;

  const activeLedger = activeSession?.ledger ?? ledger;

  const activeProvenance: ProvenanceMode =
    activeSession?.provenance ?? (health ? 'LOCAL_WEBSOCKET_HARNESS' : 'OFFLINE_PROTOCOL_REPLAY');

  const isViewingReadOnlyRecording =
    Boolean(activeSession) && activeSession?.sessionId !== writableSessionId;

  return {
    health,
    wsState,
    serverError,
    twimlPreview,
    sessions,
    activeSession,
    writableSessionId,
    isViewingReadOnlyRecording,
    activeProvenance,
    ledger: activeLedger,
    isRunningHarness,
    syntheticGuardTrial,
    setActiveSessionId: selectSessionManually,
    probeBackend,
    runScenario,
    startInteractiveSession,
    sendInteractiveFrame,
    runSyntheticGuardTrial,
    dismissSyntheticGuardTrial,
  };
}
