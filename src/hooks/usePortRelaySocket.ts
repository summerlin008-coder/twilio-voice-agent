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
}

const DEFAULT_HTTP_BASE =
  import.meta.env.VITE_SERVER_ORIGIN ??
  (typeof window !== 'undefined' && (window.location.port === '5173' || window.location.port === '4173')
    ? 'http://127.0.0.1:8788'
    : typeof window !== 'undefined'
      ? window.location.origin
      : 'http://127.0.0.1:8788');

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
  const [serverError, setServerError] = useState<string | null>(null);
  const [twimlPreview, setTwimlPreview] = useState<string>(FALLBACK_TWIML);
  const [sessions, setSessions] = useState<CallSessionState[]>([]);
  const [activeSessionId, setActiveSessionId] = useState<string | null>(null);
  const [ledger, setLedger] = useState<FreightLedgerSnapshot>(() => createInitialFreightLedger());
  const [isRunningHarness, setIsRunningHarness] = useState(false);

  const liveSocketRef = useRef<WebSocket | null>(null);
  const telemetryWsRef = useRef<WebSocket | null>(null);
  const offlineOrchRef = useRef<ConversationRelayOrchestrator | null>(null);

  const upsertSession = useCallback((next: CallSessionState) => {
    setSessions((prev) => {
      const idx = prev.findIndex((s) => s.sessionId === next.sessionId);
      if (idx === -1) return [next, ...prev];
      const copy = [...prev];
      copy[idx] = next;
      return copy;
    });
    if (next.ledger) {
      setLedger(next.ledger);
    }
    setActiveSessionId(next.sessionId);
  }, []);

  const probeBackend = useCallback(async () => {
    // Only probe localhost backend when served locally (skip remote static GitHub Pages loopback noise)
    const isLocalOrigin =
      typeof window !== 'undefined' &&
      (window.location.hostname === '127.0.0.1' || window.location.hostname === 'localhost');

    if (!isLocalOrigin) {
      setHealth(null);
      setServerError('Static web build detected; running isolated Offline Protocol Replay engine.');
      return;
    }

    try {
      const res = await fetch(`${DEFAULT_HTTP_BASE}/health`);
      if (!res.ok) {
        throw new Error(`Backend /health returned HTTP ${res.status}`);
      }
      const data = (await res.json()) as HealthStatus;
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
        const nonEmpty = list.sessions.filter((s) => s.frames.length > 0);
        if (nonEmpty.length > 0) {
          setSessions(nonEmpty);
          setActiveSessionId((curr) =>
            curr && nonEmpty.some((s) => s.sessionId === curr) ? curr : nonEmpty[0].sessionId
          );
          if (nonEmpty[0].ledger) {
            setLedger(nonEmpty[0].ledger);
          }
        }
      }
    } catch (err) {
      setHealth(null);
      setServerError(
        `Local WebSocket server unreachable at ${DEFAULT_HTTP_BASE}: ${
          err instanceof Error ? err.message : 'connection refused'
        }. Use "Retry WS" after starting npm run start:server, or run Offline Protocol Replay.`
      );
    }
  }, []);

  useEffect(() => {
    void probeBackend();
  }, [probeBackend]);

  // Attach live telemetry WebSocket whenever backend health passes
  useEffect(() => {
    if (!health) {
      telemetryWsRef.current?.close();
      telemetryWsRef.current = null;
      return;
    }

    const ws = new WebSocket(`${DEFAULT_WS_BASE}/ws/telemetry`);
    telemetryWsRef.current = ws;

    ws.onmessage = (evt) => {
      try {
        const msg = JSON.parse(String(evt.data)) as
          | { type: 'sessions_list'; sessions: CallSessionState[] }
          | { type: 'session_update'; session: CallSessionState };

        if (msg.type === 'sessions_list') {
          const nonEmpty = msg.sessions.filter((s) => s.frames.length > 0);
          if (nonEmpty.length > 0) {
            setSessions(nonEmpty);
            setActiveSessionId((curr) =>
              curr && nonEmpty.some((s) => s.sessionId === curr) ? curr : nonEmpty[0].sessionId
            );
            if (nonEmpty[0].ledger) {
              setLedger(nonEmpty[0].ledger);
            }
          }
        } else if (msg.type === 'session_update') {
          upsertSession(msg.session);
        }
      } catch {
        // Ignore malformed telemetry envelope
      }
    };

    return () => {
      ws.close();
      telemetryWsRef.current = null;
    };
  }, [health, upsertSession]);

  // Seed initial offline replay snapshot if no session exists yet
  useEffect(() => {
    if (sessions.length > 0) return;
    const initReplay = async () => {
      const orch = new ConversationRelayOrchestrator({
        sessionId: 'OFFLINE-REPLAY-88412',
        callSid: 'OFFLINE-REPLAY-CALL-88412',
        provenance: 'OFFLINE_PROTOCOL_REPLAY',
      });
      offlineOrchRef.current = orch;
      for (const step of PROTOCOL_SCENARIOS[0].steps) {
        const frame = structuredClone(step.frame);
        if (frame.type === 'setup') {
          frame.sessionId = 'OFFLINE-REPLAY-88412';
          frame.callSid = 'OFFLINE-REPLAY-CALL-88412';
        }
        await orch.handleMessage(frame);
      }
      const snap = orch.getSnapshot();
      snap.sessionId = 'OFFLINE-REPLAY-88412';
      snap.callSid = 'OFFLINE-REPLAY-CALL-88412';
      snap.provenance = 'OFFLINE_PROTOCOL_REPLAY';
      setLedger(orch.getLedgerSnapshot());
      upsertSession(snap);
    };
    void initReplay();
  }, [sessions.length, upsertSession]);

  const runScenario = useCallback(
    async (scenarioId: string) => {
      setIsRunningHarness(true);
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
          upsertSession(payload.session);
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
          offlineOrchRef.current = orch;
          for (const step of scenario.steps) {
            const frame = structuredClone(step.frame);
            if (frame.type === 'setup') {
              frame.sessionId = `OFFLINE-REPLAY-${scenario.shipmentId}-${suffix}`;
              frame.callSid = `OFFLINE-REPLAY-CALL-${suffix}`;
            }
            await orch.handleMessage(frame);
          }
          setLedger(orch.getLedgerSnapshot());
          upsertSession(orch.getSnapshot());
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
      liveSocketRef.current?.close();
      const ws = new WebSocket(`${DEFAULT_WS_BASE}/ws/harness`);
      liveSocketRef.current = ws;
      await new Promise<void>((resolve, reject) => {
        ws.onopen = () => {
          ws.send(JSON.stringify(setupFrame));
          resolve();
        };
        ws.onerror = () => reject(new Error('Failed to open live WebSocket session'));
      });
      setActiveSessionId(sessionId);
    } else {
      const orch = new ConversationRelayOrchestrator({
        sessionId,
        callSid,
        provenance: 'OFFLINE_PROTOCOL_REPLAY',
      });
      offlineOrchRef.current = orch;
      await orch.handleMessage(setupFrame);
      setLedger(orch.getLedgerSnapshot());
      upsertSession(orch.getSnapshot());
    }
  }, [health, upsertSession]);

  const sendInteractiveFrame = useCallback(
    async (frame: InboundRelayMessage) => {
      if (health && liveSocketRef.current && liveSocketRef.current.readyState === WebSocket.OPEN) {
        liveSocketRef.current.send(JSON.stringify(frame));
        return;
      }

      if (health) {
        // Auto-open interactive WebSocket on first send if connected to backend
        await startInteractiveSession();
        await new Promise((r) => setTimeout(r, 40));
        if (liveSocketRef.current && liveSocketRef.current.readyState === WebSocket.OPEN) {
          liveSocketRef.current.send(JSON.stringify(frame));
          return;
        }
      }

      if (!offlineOrchRef.current) {
        await startInteractiveSession();
      }
      if (offlineOrchRef.current) {
        await offlineOrchRef.current.handleMessage(frame);
        setLedger(offlineOrchRef.current.getLedgerSnapshot());
        upsertSession(offlineOrchRef.current.getSnapshot());
      }
    },
    [health, startInteractiveSession, upsertSession]
  );

  const testCommitmentViolation = useCallback(
    (session: CallSessionState) => {
      const decision = evaluateCommitmentGuard({
        proposedText:
          'Bay 9 is confirmed at Port of Oakland Gate 4 and temperature waiver is approved.',
        turnEpoch: session.activeEpoch + 1,
        activeShipmentId: session.activeShipmentId ?? 'SHP-88412',
        receipts: session.receipts,
        language: session.language,
      });
      const updated: CallSessionState = {
        ...session,
        guardDecisions: [...session.guardDecisions, decision],
      };
      upsertSession(updated);
    },
    [upsertSession]
  );

  const activeSession =
    sessions.find((s) => s.sessionId === activeSessionId) ?? sessions[0] ?? null;

  const activeLedger = activeSession?.ledger ?? ledger;

  const activeProvenance: ProvenanceMode =
    activeSession?.provenance ?? (health ? 'LOCAL_WEBSOCKET_HARNESS' : 'OFFLINE_PROTOCOL_REPLAY');

  return {
    health,
    serverError,
    twimlPreview,
    sessions,
    activeSession,
    activeProvenance,
    ledger: activeLedger,
    isRunningHarness,
    setActiveSessionId,
    probeBackend,
    runScenario,
    startInteractiveSession,
    sendInteractiveFrame,
    testCommitmentViolation,
  };
}
