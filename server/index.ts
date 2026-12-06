import crypto from 'node:crypto';
import http from 'node:http';
import { fileURLToPath } from 'node:url';
import OpenAI from 'openai';
import twilio from 'twilio';
import WebSocket, { WebSocketServer } from 'ws';
import {
  ConversationRelayOrchestrator,
  type OptionalLlmEnhancer,
} from '../src/engine/agentOrchestrator.js';
import {
  createInitialFreightLedger,
  type FreightLedgerSnapshot,
} from '../src/engine/freightLedger.js';
import { parseInboundRelayMessage } from '../src/engine/protocol.js';
import { PROTOCOL_SCENARIOS } from '../src/engine/scenarios.js';
import type {
  CallSessionState,
  HandoffCallbackOutcome,
  ProvenanceMode,
} from '../src/engine/types.js';

export interface ServerConfig {
  port: number;
  host: string;
  publicDomain: string;
  twilioAccountSid: string;
  twilioAuthToken: string;
  twilioPhoneNumber: string;
  twilioValidateSignature: boolean;
  twilioTtsProvider: string;
  twilioVoiceId: string;
  twilioSttProvider: string;
  openaiApiKey: string;
  openaiVoiceModel: string;
  handoffTransferNumber: string;
  allowLocalHarness: boolean;
  requirePinForDockMutation: boolean;
}

const MAX_HTTP_BODY_BYTES = 64 * 1024;
const MAX_RETAINED_SESSIONS = 50;

export function loadConfigFromEnv(env: NodeJS.ProcessEnv = process.env): ServerConfig {
  return {
    port: Number(env.PORT ?? 8788),
    host: env.HOST ?? '127.0.0.1',
    publicDomain: (env.PUBLIC_DOMAIN ?? '').trim(),
    twilioAccountSid: (env.TWILIO_ACCOUNT_SID ?? '').trim(),
    twilioAuthToken: (env.TWILIO_AUTH_TOKEN ?? '').trim(),
    twilioPhoneNumber: (env.TWILIO_PHONE_NUMBER ?? '').trim(),
    twilioValidateSignature: (env.TWILIO_VALIDATE_SIGNATURE ?? 'true').toLowerCase() !== 'false',
    twilioTtsProvider: (env.TWILIO_TTS_PROVIDER ?? 'ElevenLabs').trim(),
    twilioVoiceId: (env.TWILIO_VOICE_ID ?? 'FGY2WhTYpPnrIDTdsKH5').trim(),
    twilioSttProvider: (env.TWILIO_STT_PROVIDER ?? 'Deepgram').trim(),
    openaiApiKey: (env.OPENAI_API_KEY ?? '').trim(),
    openaiVoiceModel: (env.OPENAI_VOICE_MODEL ?? 'gpt-4o-mini').trim(),
    handoffTransferNumber: (env.HANDOFF_TRANSFER_NUMBER ?? '').trim(),
    allowLocalHarness: (env.ALLOW_LOCAL_HARNESS ?? 'true').toLowerCase() !== 'false',
    requirePinForDockMutation: (env.REQUIRE_PIN_FOR_DOCK ?? 'false').toLowerCase() === 'true',
  };
}

function isDirectLoopbackRequest(req: http.IncomingMessage): boolean {
  const remoteAddress = req.socket.remoteAddress;
  if (!remoteAddress) return false;
  const isLoopbackAddr =
    remoteAddress === '127.0.0.1' ||
    remoteAddress === '::1' ||
    remoteAddress === '::ffff:127.0.0.1';
  if (!isLoopbackAddr) return false;
  if (req.headers['x-forwarded-for'] || req.headers.forwarded) return false;
  return true;
}

function isAllowedLoopbackOrigin(origin: string | undefined): boolean {
  if (!origin) return true;
  try {
    const parsed = new URL(origin);
    return parsed.hostname === '127.0.0.1' || parsed.hostname === 'localhost';
  } catch {
    return false;
  }
}

function readRawBody(req: http.IncomingMessage): Promise<string> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let totalBytes = 0;
    req.on('data', (chunk: Buffer) => {
      totalBytes += chunk.length;
      if (totalBytes > MAX_HTTP_BODY_BYTES) {
        req.destroy();
        reject(new Error('PAYLOAD_TOO_LARGE'));
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
}

function parseFormUrlEncoded(raw: string): Record<string, string> {
  const params = new URLSearchParams(raw);
  const out: Record<string, string> = {};
  for (const [k, v] of params.entries()) {
    out[k] = v;
  }
  return out;
}

function validateTwilioRequest(
  config: ServerConfig,
  signature: string | undefined,
  url: string,
  params: Record<string, string>
): boolean {
  if (!config.twilioValidateSignature) {
    return true;
  }
  if (!config.twilioAuthToken || !signature) {
    return false;
  }
  if (twilio.validateRequest(config.twilioAuthToken, signature, url, params)) {
    return true;
  }
  const altUrl = url.endsWith('/') ? url.slice(0, -1) : `${url}/`;
  return twilio.validateRequest(config.twilioAuthToken, signature, altUrl, params);
}

export function redactLedgerForTelemetry(ledger: FreightLedgerSnapshot): FreightLedgerSnapshot {
  const copy = structuredClone(ledger);
  for (const shp of Object.values(copy.shipments)) {
    shp.carrierPin = '****';
  }
  return copy;
}

export function redactSessionForTelemetry(snapshot: CallSessionState): CallSessionState {
  const copy = structuredClone(snapshot);
  copy.ledger = redactLedgerForTelemetry(copy.ledger);
  return copy;
}

function buildOpenAiEnhancer(config: ServerConfig): OptionalLlmEnhancer | undefined {
  if (!config.openaiApiKey) {
    return undefined;
  }
  const client = new OpenAI({ apiKey: config.openaiApiKey });

  // Streams deltas internally to measure genuine OpenAI TTFT while buffering the short
  // 2-sentence candidate so the synchronous Verbal Commitment Guard validates the full
  // utterance before ConversationRelay TTS speaks any word (safety-over-partial-leakage).
  return async ({ session, promptText, verifiedReceipts, baselinePlan, heardTranscriptContext, signal }) => {
    const t0 = performance.now();
    const receiptLines =
      verifiedReceipts.length > 0
        ? verifiedReceipts.map((r) => `- ${r.tool}: ${r.authoritativeStatus} (${r.summary})`).join('\n')
        : '- No tool receipt generated for this turn.';

    const heardHistoryLines = heardTranscriptContext
      .slice(-4)
      .map((entry) => `- [Epoch ${entry.turnEpoch}] ${entry.speaker}: ${entry.text}`)
      .join('\n');

    const stream = await client.chat.completions.create(
      {
        model: config.openaiVoiceModel,
        stream: true,
        max_tokens: 120,
        temperature: 0.2,
        messages: [
          {
            role: 'system',
            content:
              'You are PortRelay, a concise cross-border freight & cold-chain voice dispatcher. Reply in max 2 short spoken sentences suitable for TTS. Preserve every verified constraint, hold status, conflict, or PIN requirement from the baseline draft. NEVER invent bay reservations, customs clearance, or waivers. Match language: ' +
              session.language,
          },
          {
            role: 'user',
            content: `Heard Call History (unsaid interrupted tails excluded):\n${heardHistoryLines || '(none)'}\n\nCaller just said: "${promptText}"\nVerified Tool Receipts:\n${receiptLines}\nTyped Grounded Baseline: "${baselinePlan}"`,
          },
        ],
      },
      { signal }
    );

    let ttftMs: number | null = null;
    let assembled = '';
    for await (const part of stream) {
      if (signal.aborted) {
        throw new Error('LLM stream aborted by ConversationRelay interrupt');
      }
      const delta = part.choices[0]?.delta?.content ?? '';
      if (delta) {
        if (ttftMs === null) {
          ttftMs = Math.round((performance.now() - t0) * 100) / 100;
        }
        assembled += delta;
      }
    }

    return {
      text: assembled.trim() || baselinePlan,
      ttftMs,
    };
  };
}

export function buildConversationRelayTwiml(
  config: ServerConfig,
  effectiveHost: string,
  useTls: boolean
): string {
  const VoiceResponse = twilio.twiml.VoiceResponse;
  const response = new VoiceResponse();
  const wsProto = useTls ? 'wss' : 'ws';
  const httpProto = useTls ? 'https' : 'http';

  const connect = response.connect({
    action: `${httpProto}://${effectiveHost}/twiml/handoff`,
    method: 'POST',
  });

  connect.conversationRelay({
    url: `${wsProto}://${effectiveHost}/ws/conversation-relay`,
    welcomeGreeting:
      'PortRelay Dispatch online. State your five-digit shipment ID or press your carrier PIN.',
    ttsProvider: config.twilioTtsProvider,
    voice: config.twilioVoiceId,
    transcriptionProvider: config.twilioSttProvider,
    interruptible: 'any',
    welcomeGreetingInterruptible: 'any',
    interruptSensitivity: 'medium',
    dtmfDetection: true,
    partialPrompts: true,
  });

  return response.toString();
}

export interface PortRelayServerHandle {
  server: http.Server;
  port: number;
  close: () => Promise<void>;
  getSessions: () => CallSessionState[];
  getSharedLedger: () => FreightLedgerSnapshot;
}

export async function createPortRelayServer(
  customConfig?: Partial<ServerConfig> & { llmEnhancerOverride?: OptionalLlmEnhancer }
): Promise<PortRelayServerHandle> {
  const { llmEnhancerOverride, ...configOverrides } = customConfig ?? {};
  const config: ServerConfig = {
    ...loadConfigFromEnv(),
    ...configOverrides,
  };

  if (config.publicDomain && config.twilioValidateSignature && !config.twilioAuthToken) {
    throw new Error(
      'Refusing to start public ConversationRelay server with TWILIO_VALIDATE_SIGNATURE=true and empty TWILIO_AUTH_TOKEN'
    );
  }

  let sharedYardLedger = createInitialFreightLedger();
  const sessionHistory = new Map<string, CallSessionState>();
  // Tracks monotonic stateVersion high-water marks across MAX_RETAINED_SESSIONS eviction
  const sessionHighWaterVersion = new Map<string, number>();
  const activeOrchestrators = new Map<
    string,
    { ownerToken: string; orchestrator: ConversationRelayOrchestrator; useShared: boolean }
  >();
  const sessionListeners = new Map<string, Set<(s: CallSessionState) => void>>();
  const telemetryClients = new Set<WebSocket>();
  const llmEnhancer = llmEnhancerOverride ?? buildOpenAiEnhancer(config);

  const retainSession = (snapshot: CallSessionState) => {
    const prevHw = sessionHighWaterVersion.get(snapshot.sessionId) ?? -1;
    if (snapshot.stateVersion > prevHw) {
      sessionHighWaterVersion.set(snapshot.sessionId, snapshot.stateVersion);
    }
    sessionHistory.delete(snapshot.sessionId);
    sessionHistory.set(snapshot.sessionId, snapshot);
    while (sessionHistory.size > MAX_RETAINED_SESSIONS) {
      const oldestKey = sessionHistory.keys().next().value;
      if (oldestKey) {
        sessionHistory.delete(oldestKey);
      }
    }
  };

  const broadcastSession = (snapshot: CallSessionState) => {
    const existing = sessionHistory.get(snapshot.sessionId);
    if (existing && existing.stateVersion > snapshot.stateVersion) {
      return;
    }

    const safeSnapshot = redactSessionForTelemetry(snapshot);
    retainSession(safeSnapshot);

    const listeners = sessionListeners.get(safeSnapshot.sessionId);
    if (listeners) {
      for (const cb of listeners) {
        cb(safeSnapshot);
      }
    }

    const envelope = JSON.stringify({ type: 'session_update', session: safeSnapshot });
    for (const client of telemetryClients) {
      if (client.readyState === WebSocket.OPEN && client.bufferedAmount < 1_000_000) {
        client.send(envelope);
      }
    }
  };

  const server = http.createServer(async (req, res) => {
    const reqUrl = new URL(req.url ?? '/', `http://${req.headers.host ?? `${config.host}:${config.port}`}`);

    const origin = req.headers.origin;
    if (origin && isAllowedLoopbackOrigin(origin)) {
      res.setHeader('Access-Control-Allow-Origin', origin);
      res.setHeader('Vary', 'Origin');
    }
    res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
    res.setHeader('Access-Control-Allow-Headers', 'Content-Type, X-Twilio-Signature');

    if (req.method === 'OPTIONS') {
      res.writeHead(204);
      res.end();
      return;
    }

    if (reqUrl.pathname === '/health' && req.method === 'GET') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          ok: true,
          service: 'portrelay-conversation-relay',
          twilioConfigured: Boolean(config.twilioAccountSid && config.twilioAuthToken && config.twilioPhoneNumber),
          twilioValidateSignature: config.twilioValidateSignature,
          openaiConfigured: Boolean(config.openaiApiKey),
          publicDomainConfigured: Boolean(config.publicDomain),
          plannerMode: config.openaiApiKey || llmEnhancerOverride ? 'OPENAI_STREAMING' : 'DETERMINISTIC_POLICY_PLANNER',
          activeSessionCount: activeOrchestrators.size,
          retainedSessionCount: sessionHistory.size,
        })
      );
      return;
    }

    if (reqUrl.pathname === '/twiml' && (req.method === 'POST' || req.method === 'GET')) {
      let rawBody = '';
      try {
        rawBody = req.method === 'POST' ? await readRawBody(req) : '';
      } catch {
        res.writeHead(413, { 'Content-Type': 'text/plain' });
        res.end('Payload Too Large');
        return;
      }

      const params = req.method === 'POST' ? parseFormUrlEncoded(rawBody) : {};
      const effectiveHost = config.publicDomain || req.headers.host || `${config.host}:${config.port}`;
      const useTls = Boolean(config.publicDomain);
      const expectedUrl = `${useTls ? 'https' : 'http'}://${effectiveHost}${reqUrl.pathname}${reqUrl.search}`;
      const sig = req.headers['x-twilio-signature'] as string | undefined;

      const allowLocalPreview =
        req.method === 'GET' && !config.publicDomain && !config.twilioAuthToken && isDirectLoopbackRequest(req);

      if (!allowLocalPreview && !validateTwilioRequest(config, sig, expectedUrl, params)) {
        res.writeHead(403, { 'Content-Type': 'text/plain' });
        res.end('Forbidden: Invalid X-Twilio-Signature');
        return;
      }

      const xml = buildConversationRelayTwiml(config, effectiveHost, useTls);
      res.writeHead(200, { 'Content-Type': 'text/xml; charset=utf-8' });
      res.end(xml);
      return;
    }

    if (reqUrl.pathname === '/twiml/handoff' && req.method === 'POST') {
      let rawBody = '';
      try {
        rawBody = await readRawBody(req);
      } catch {
        res.writeHead(413, { 'Content-Type': 'text/plain' });
        res.end('Payload Too Large');
        return;
      }

      const params = parseFormUrlEncoded(rawBody);
      const effectiveHost = config.publicDomain || req.headers.host || `${config.host}:${config.port}`;
      const useTls = Boolean(config.publicDomain);
      const expectedUrl = `${useTls ? 'https' : 'http'}://${effectiveHost}${reqUrl.pathname}${reqUrl.search}`;
      const sig = req.headers['x-twilio-signature'] as string | undefined;

      if (!validateTwilioRequest(config, sig, expectedUrl, params)) {
        res.writeHead(403, { 'Content-Type': 'text/plain' });
        res.end('Forbidden: Invalid X-Twilio-Signature');
        return;
      }

      const VoiceResponse = twilio.twiml.VoiceResponse;

      // Parse incoming HandoffData BEFORE checking replay so changed payloads never reuse prior <Dial>
      let parsedRuleId: string | null = null;
      let parsedQueue: string | null = null;
      let parsedShipmentId: string | null = null;
      let parsedSessionId: string | null = null;
      let incomingDigest: string | null = null;
      let malformedHandoff = false;

      const hasHandoffData = Boolean(params.HandoffData && params.HandoffData.trim().length > 0);
      if (hasHandoffData) {
        try {
          const parsedHandoff = JSON.parse(params.HandoffData) as Record<string, unknown>;
          if (
            typeof parsedHandoff.ruleId === 'string' &&
            parsedHandoff.ruleId.trim().length > 0 &&
            typeof parsedHandoff.escalationQueue === 'string' &&
            parsedHandoff.escalationQueue.trim().length > 0 &&
            typeof parsedHandoff.sessionId === 'string' &&
            parsedHandoff.sessionId.trim().length > 0
          ) {
            parsedRuleId = parsedHandoff.ruleId.trim();
            parsedQueue = parsedHandoff.escalationQueue.trim();
            parsedShipmentId =
              typeof parsedHandoff.shipmentId === 'string' ? parsedHandoff.shipmentId : null;
            parsedSessionId = parsedHandoff.sessionId.trim();
            // Canonical SHA-256 digest of all parsed HandoffData keys sorted deterministically
            const canonicalKeys = Object.keys(parsedHandoff).sort();
            const canonicalPayload: Record<string, unknown> = {};
            for (const k of canonicalKeys) {
              canonicalPayload[k] = parsedHandoff[k];
            }
            incomingDigest = crypto
              .createHash('sha256')
              .update(JSON.stringify(canonicalPayload))
              .digest('hex');
          } else {
            malformedHandoff = true;
          }
        } catch {
          malformedHandoff = true;
        }
      }

      const matchingSessions = params.CallSid
        ? Array.from(sessionHistory.values()).filter((s) => s.callSid === params.CallSid)
        : [];
      const primarySession = matchingSessions[0] ?? null;

      // Digest-bound replay: ONLY replay persisted TwiML if full canonical payload digest matches
      if (primarySession?.handoffOutcome) {
        const prev = primarySession.handoffOutcome;
        const identicalRetry =
          !malformedHandoff &&
          prev.payloadDigest === incomingDigest &&
          prev.ruleId === parsedRuleId &&
          prev.escalationQueue === parsedQueue &&
          prev.shipmentId === parsedShipmentId &&
          prev.sessionId === parsedSessionId;

        if (identicalRetry) {
          res.writeHead(200, { 'Content-Type': 'text/xml; charset=utf-8' });
          res.end(prev.twimlIssued);
          return;
        }

        const rejectVr = new VoiceResponse();
        rejectVr.say('Handoff replay rejected due to payload mismatch.');
        rejectVr.hangup();
        res.writeHead(200, { 'Content-Type': 'text/xml; charset=utf-8' });
        res.end(rejectVr.toString());
        return;
      }

      const vr = new VoiceResponse();
      const storedHandoff = primarySession?.handoff ?? null;
      const missingStoredEscalationPayload =
        !hasHandoffData && primarySession !== null && primarySession.status === 'ESCALATED' && storedHandoff !== null;

      let storedDigest: string | null = null;
      if (storedHandoff) {
        const storedObj = storedHandoff as unknown as Record<string, unknown>;
        const storedKeys = Object.keys(storedObj).sort();
        const canonicalStored: Record<string, unknown> = {};
        for (const k of storedKeys) {
          canonicalStored[k] = storedObj[k];
        }
        storedDigest = crypto
          .createHash('sha256')
          .update(JSON.stringify(canonicalStored))
          .digest('hex');
      }

      const reconciledEscalation =
        hasHandoffData &&
        !malformedHandoff &&
        primarySession !== null &&
        matchingSessions.length === 1 &&
        primarySession.status === 'ESCALATED' &&
        storedHandoff !== null &&
        storedDigest !== null &&
        incomingDigest === storedDigest;

      let outcomeStatus: HandoffCallbackOutcome['status'] = 'ORDINARY_CALL_END';

      if (malformedHandoff) {
        outcomeStatus = 'MALFORMED_HANDOFF_DATA';
        vr.say('Dispatch handoff metadata was malformed. Logging fallback notice and closing call.');
        vr.hangup();
      } else if (missingStoredEscalationPayload) {
        outcomeStatus = 'MISSING_ESCALATION_HANDOFF_DATA';
        vr.say('Escalated call ended without HandoffData. Logged for manual dispatch follow-up.');
        vr.hangup();
      } else if (hasHandoffData && !reconciledEscalation) {
        outcomeStatus = 'RECONCILIATION_MISMATCH';
        vr.say('Handoff reconciliation mismatch. Automated transfer blocked and logged for manual dispatch review.');
        vr.hangup();
      } else if (reconciledEscalation && config.handoffTransferNumber) {
        outcomeStatus = 'DIAL_INSTRUCTED_DESK';
        vr.say(
          `Connecting you to the PortRelay ${parsedQueue ?? 'senior dispatch'} desk${parsedShipmentId ? ` for ${parsedShipmentId}` : ''}.`
        );
        vr.dial(config.handoffTransferNumber);
      } else if (reconciledEscalation) {
        outcomeStatus = 'NO_TRANSFER_NUMBER_HANGUP';
        vr.say(
          `Escalation summary logged for ${parsedQueue ?? 'dispatch desk'}. No external transfer number is configured in this environment.`
        );
        vr.hangup();
      } else {
        outcomeStatus = 'ORDINARY_CALL_END';
        vr.hangup();
      }

      const twimlIssued = vr.toString();
      res.writeHead(200, { 'Content-Type': 'text/xml; charset=utf-8' });
      res.end(twimlIssued);

      const nowIso = new Date().toISOString();
      const outcome: HandoffCallbackOutcome = {
        status: outcomeStatus,
        reconciled: hasHandoffData
          ? reconciledEscalation
          : !malformedHandoff && !missingStoredEscalationPayload,
        ruleId: parsedRuleId,
        escalationQueue: parsedQueue,
        shipmentId: parsedShipmentId,
        sessionId: parsedSessionId,
        payloadDigest: incomingDigest,
        dialTargetConfigured: Boolean(config.handoffTransferNumber),
        twimlIssued,
        receivedAtIso: nowIso,
      };

      for (const s of matchingSessions) {
        const activeEntry = activeOrchestrators.get(s.sessionId);
        if (activeEntry) {
          const updated = activeEntry.orchestrator.recordHandoffOutcome(outcome);
          broadcastSession(updated);
        } else if (!s.handoffOutcome) {
          const updated: CallSessionState = {
            ...s,
            stateVersion: s.stateVersion + 1,
            status: s.status === 'ESCALATED' ? 'ESCALATED' : 'ENDED',
            endedAtIso: s.endedAtIso ?? nowIso,
            handoffOutcome: outcome,
          };
          broadcastSession(updated);
        }
      }
      return;
    }

    if (!isDirectLoopbackRequest(req) || !isAllowedLoopbackOrigin(req.headers.origin)) {
      res.writeHead(403, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'Local workbench endpoints restricted to direct loopback origin' }));
      return;
    }

    if (reqUrl.pathname === '/api/sessions' && req.method === 'GET') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ sessions: Array.from(sessionHistory.values()) }));
      return;
    }

    if (reqUrl.pathname === '/api/ledger/reset' && req.method === 'POST') {
      const hasActiveSharedCalls = Array.from(activeOrchestrators.values()).some(
        (entry) => entry.useShared && !entry.orchestrator.isTerminal()
      );
      if (hasActiveSharedCalls) {
        res.writeHead(409, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'Cannot reset shared ledger while active shared calls are running' }));
        return;
      }
      sharedYardLedger = createInitialFreightLedger();
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true, ledger: redactLedgerForTelemetry(sharedYardLedger) }));
      return;
    }

    if (reqUrl.pathname === '/api/harness/run' && req.method === 'POST') {
      if (!config.allowLocalHarness) {
        res.writeHead(403, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'Local harness disabled' }));
        return;
      }
      try {
        const bodyRaw = await readRawBody(req);
        const parsed = bodyRaw ? (JSON.parse(bodyRaw) as { scenarioId?: string }) : {};
        const scenario =
          PROTOCOL_SCENARIOS.find((s) => s.id === parsed.scenarioId) ?? PROTOCOL_SCENARIOS[0];
        const addr = server.address();
        const boundPort = typeof addr === 'object' && addr ? addr.port : config.port;
        const completed = await runRealLocalWebSocketHarness(boundPort, scenario.id);
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ session: completed }));
      } catch (err) {
        res.writeHead(500, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            error: err instanceof Error ? err.message : 'Local WebSocket harness failed',
          })
        );
      }
      return;
    }

    res.writeHead(404, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ error: 'Not found' }));
  });

  const liveRelayWss = new WebSocketServer({ noServer: true });
  const harnessRelayWss = new WebSocketServer({ noServer: true });
  const telemetryWss = new WebSocketServer({ noServer: true });

  telemetryWss.on('connection', (ws) => {
    telemetryClients.add(ws);
    ws.send(
      JSON.stringify({
        type: 'sessions_list',
        sessions: Array.from(sessionHistory.values()),
      })
    );
    ws.on('close', () => {
      telemetryClients.delete(ws);
    });
  });

  const attachOrchestrator = (
    ws: WebSocket,
    provenance: ProvenanceMode,
    useSharedAuthority: boolean,
    deterministicOnly = false
  ) => {
    const ownerToken = crypto.randomUUID();
    const tempId = `HARNESS-LOCAL-${ownerToken.slice(0, 8).toUpperCase()}`;
    let orchestrator = new ConversationRelayOrchestrator({
      sessionId: tempId,
      callSid: tempId,
      provenance,
      plannerMode:
        !deterministicOnly && llmEnhancer
          ? 'OPENAI_STREAMING'
          : 'DETERMINISTIC_POLICY_PLANNER',
      llmEnhancer: deterministicOnly ? undefined : llmEnhancer,
      sendSetupGreeting: provenance !== 'LIVE_TWILIO_CONVERSATIONRELAY',
      sharedLedger: useSharedAuthority ? sharedYardLedger : undefined,
      requirePinForDockMutation: config.requirePinForDockMutation,
    });

    let boundSessionId: string | null = null;
    let rejectedOwnership = false;

    ws.on('message', async (rawData) => {
      if (rejectedOwnership) return;
      const rawText = rawData.toString('utf8');
      if (rawText.length > 32 * 1024) {
        if (ws.readyState === WebSocket.OPEN) {
          ws.close(1009, 'Inbound frame exceeds 32KB limit');
        }
        return;
      }
      if (orchestrator.isTerminal()) {
        if (ws.readyState === WebSocket.OPEN) {
          ws.close(1008, 'Session already terminal');
        }
        return;
      }

      try {
        const parsed = parseInboundRelayMessage(rawText);

        if (parsed.type === 'setup' && !orchestrator.hasCompletedSetup()) {
          const existingActive = activeOrchestrators.get(parsed.sessionId);
          if (
            existingActive &&
            existingActive.ownerToken !== ownerToken &&
            !existingActive.orchestrator.isTerminal()
          ) {
            rejectedOwnership = true;
            if (ws.readyState === WebSocket.OPEN) {
              ws.close(1008, 'Duplicate active sessionId ownership conflict');
            }
            return;
          }

          // Bind current sharedYardLedger at accepted setup (not stale pre-setup socket open snapshot)
          // and preserve monotonic stateVersion even after sessionHistory eviction.
          const highWater = sessionHighWaterVersion.get(parsed.sessionId) ?? -1;
          orchestrator = new ConversationRelayOrchestrator({
            sessionId: parsed.sessionId,
            callSid: parsed.callSid,
            provenance,
            plannerMode:
              !deterministicOnly && llmEnhancer
                ? 'OPENAI_STREAMING'
                : 'DETERMINISTIC_POLICY_PLANNER',
            llmEnhancer: deterministicOnly ? undefined : llmEnhancer,
            sendSetupGreeting: provenance !== 'LIVE_TWILIO_CONVERSATIONRELAY',
            sharedLedger: useSharedAuthority ? sharedYardLedger : undefined,
            requirePinForDockMutation: config.requirePinForDockMutation,
            initialStateVersion: highWater + 1,
          });

          boundSessionId = parsed.sessionId;
          activeOrchestrators.set(boundSessionId, {
            ownerToken,
            orchestrator,
            useShared: useSharedAuthority,
          });
        }

        const result = await orchestrator.handleMessage(parsed);
        const epochStillCurrent = result.turnEpoch === orchestrator.getCurrentEpoch();
        if (!result.aborted && epochStillCurrent && ws.readyState === WebSocket.OPEN) {
          let firstTextSendPerfNow: number | null = null;
          let anySent = false;
          for (const frame of result.outboundFrames) {
            if (ws.readyState === WebSocket.OPEN && result.turnEpoch === orchestrator.getCurrentEpoch()) {
              if (firstTextSendPerfNow === null && frame.type === 'text') {
                firstTextSendPerfNow = performance.now();
              }
              ws.send(JSON.stringify(frame));
              anySent = true;
            }
          }
          if (anySent) {
            orchestrator.recordFirstSocketSend(
              result.turnEpoch,
              firstTextSendPerfNow ?? performance.now()
            );
          } else if (result.outboundFrames.length > 0) {
            orchestrator.markOutboundTurnDropped(result.turnEpoch);
          }
          broadcastSession(orchestrator.getSnapshot());
        } else if (!result.aborted && result.outboundFrames.length > 0) {
          orchestrator.markOutboundTurnDropped(result.turnEpoch);
          broadcastSession(orchestrator.getSnapshot());
        } else if (result.session.status === 'INTERRUPTED' || parsed.type === 'interrupt') {
          broadcastSession(result.session);
        }
      } catch (err) {
        console.error(
          'ConversationRelay frame handling diagnostic:',
          err instanceof Error ? err.message : err
        );
        if (ws.readyState === WebSocket.OPEN) {
          ws.close(1003, 'Invalid ConversationRelay frame');
        }
      }
    });

    ws.on('close', () => {
      if (!boundSessionId || rejectedOwnership) return;
      const activeEntry = activeOrchestrators.get(boundSessionId);
      if (activeEntry && activeEntry.ownerToken !== ownerToken) {
        return;
      }
      const endedSnapshot = orchestrator.markEnded();
      broadcastSession(endedSnapshot);
      activeOrchestrators.delete(boundSessionId);
    });
  };

  liveRelayWss.on('connection', (ws) => {
    const provenance: ProvenanceMode = config.twilioValidateSignature
      ? 'LIVE_TWILIO_CONVERSATIONRELAY'
      : 'LOCAL_WEBSOCKET_HARNESS';
    attachOrchestrator(ws, provenance, true, false);
  });

  harnessRelayWss.on('connection', (ws, req) => {
    const reqUrl = new URL(req.url ?? '/ws/harness', `http://${req.headers.host ?? '127.0.0.1'}`);
    const useShared = reqUrl.searchParams.get('ledger') !== 'isolated';
    const deterministicOnly = reqUrl.searchParams.get('enhancer') === 'deterministic';
    attachOrchestrator(ws, 'LOCAL_WEBSOCKET_HARNESS', useShared, deterministicOnly);
  });

  server.on('upgrade', (req, socket, head) => {
    const reqUrl = new URL(req.url ?? '/', `http://${req.headers.host ?? `${config.host}:${config.port}`}`);

    if (reqUrl.pathname === '/ws/telemetry') {
      if (!isDirectLoopbackRequest(req) || !isAllowedLoopbackOrigin(req.headers.origin)) {
        socket.write('HTTP/1.1 403 Forbidden\r\n\r\n');
        socket.destroy();
        return;
      }
      telemetryWss.handleUpgrade(req, socket, head, (ws) => {
        telemetryWss.emit('connection', ws, req);
      });
      return;
    }

    if (reqUrl.pathname === '/ws/harness') {
      if (
        !config.allowLocalHarness ||
        !isDirectLoopbackRequest(req) ||
        !isAllowedLoopbackOrigin(req.headers.origin)
      ) {
        socket.write('HTTP/1.1 403 Forbidden\r\n\r\n');
        socket.destroy();
        return;
      }
      harnessRelayWss.handleUpgrade(req, socket, head, (ws) => {
        harnessRelayWss.emit('connection', ws, req);
      });
      return;
    }

    if (reqUrl.pathname === '/ws/conversation-relay') {
      if (config.twilioValidateSignature) {
        const effectiveHost = config.publicDomain || req.headers.host || `${config.host}:${config.port}`;
        const wsUrl = `${config.publicDomain ? 'wss' : 'ws'}://${effectiveHost}${reqUrl.pathname}${reqUrl.search}`;
        const sig = req.headers['x-twilio-signature'] as string | undefined;
        if (!validateTwilioRequest(config, sig, wsUrl, {})) {
          socket.write('HTTP/1.1 403 Forbidden\r\n\r\n');
          socket.destroy();
          return;
        }
      }

      liveRelayWss.handleUpgrade(req, socket, head, (ws) => {
        liveRelayWss.emit('connection', ws, req);
      });
      return;
    }

    socket.destroy();
  });

  async function waitForSessionPredicate(
    sessionId: string,
    predicate: (s: CallSessionState) => boolean,
    timeoutMs = 4000
  ): Promise<CallSessionState> {
    const existing = sessionHistory.get(sessionId);
    if (existing && predicate(existing)) {
      return existing;
    }

    return new Promise<CallSessionState>((resolve, reject) => {
      const timer = setTimeout(() => {
        cleanup();
        reject(new Error(`Timed out waiting for predicate on session ${sessionId}`));
      }, timeoutMs);

      const listener = (s: CallSessionState) => {
        if (predicate(s)) {
          cleanup();
          resolve(s);
        }
      };

      const cleanup = () => {
        clearTimeout(timer);
        const set = sessionListeners.get(sessionId);
        if (set) {
          set.delete(listener);
          if (set.size === 0) sessionListeners.delete(sessionId);
        }
      };

      const set = sessionListeners.get(sessionId) ?? new Set();
      set.add(listener);
      sessionListeners.set(sessionId, set);
    });
  }

  async function runRealLocalWebSocketHarness(
    boundPort: number,
    scenarioId: string
  ): Promise<CallSessionState> {
    const scenario = PROTOCOL_SCENARIOS.find((s) => s.id === scenarioId) ?? PROTOCOL_SCENARIOS[0];
    const ws = new WebSocket(
      `ws://127.0.0.1:${boundPort}/ws/harness?ledger=isolated&enhancer=deterministic`
    );

    try {
      await new Promise<void>((resolve, reject) => {
        ws.once('open', () => resolve());
        ws.once('error', reject);
      });

      const uniqueSuffix = crypto.randomUUID().slice(0, 8).toUpperCase();
      let sessionId = '';
      let expectedFinalPrompts = 0;
      let expectsEscalation = false;

      for (const step of scenario.steps) {
        const frame = structuredClone(step.frame);
        if (frame.type === 'setup') {
          frame.sessionId = `${frame.sessionId}-${uniqueSuffix}`;
          frame.callSid = `${frame.callSid}-${uniqueSuffix}`;
          sessionId = frame.sessionId;
        } else if (frame.type === 'prompt' && frame.last !== false) {
          expectedFinalPrompts += 1;
          if (scenario.id === 'bilingual-waiver-escalation' && expectedFinalPrompts >= 2) {
            expectsEscalation = true;
          }
        }

        ws.send(JSON.stringify(frame));
        await new Promise((r) => setTimeout(r, step.delayMs));
      }

      await waitForSessionPredicate(
        sessionId,
        (s) => {
          if (expectsEscalation) {
            return s.status === 'ESCALATED' && s.frames.some((f) => f.frameType === 'end');
          }
          return (
            s.latencies.length >= expectedFinalPrompts &&
            s.latencies.every((l) => l.outcome !== 'PENDING') &&
            s.status !== 'STREAMING'
          );
        },
        5000
      );

      ws.close();
      const closed = await waitForSessionPredicate(
        sessionId,
        (s) => s.status === 'ENDED' || s.status === 'ESCALATED',
        2000
      );
      return closed;
    } finally {
      if (ws.readyState === WebSocket.OPEN || ws.readyState === WebSocket.CONNECTING) {
        ws.close();
      }
    }
  }

  await new Promise<void>((resolve) => {
    server.listen(config.port, config.host, () => resolve());
  });

  const addr = server.address();
  const actualPort = typeof addr === 'object' && addr ? addr.port : config.port;

  return {
    server,
    port: actualPort,
    getSessions: () => Array.from(sessionHistory.values()),
    getSharedLedger: () => structuredClone(sharedYardLedger),
    close: () =>
      new Promise<void>((resolve, reject) => {
        liveRelayWss.close();
        harnessRelayWss.close();
        telemetryWss.close();
        server.close((err) => (err ? reject(err) : resolve()));
      }),
  };
}

const isEntrypoint =
  process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1];

if (isEntrypoint) {
  createPortRelayServer()
    .then(({ port }) => {
      console.log(`PortRelay ConversationRelay server listening on http://127.0.0.1:${port}`);
    })
    .catch((err) => {
      console.error('Failed to start PortRelay server:', err);
      process.exit(1);
    });
}
