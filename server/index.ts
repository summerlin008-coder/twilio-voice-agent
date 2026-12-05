import http from 'node:http';
import { fileURLToPath } from 'node:url';
import OpenAI from 'openai';
import twilio from 'twilio';
import WebSocket, { WebSocketServer } from 'ws';
import {
  ConversationRelayOrchestrator,
  type OptionalLlmEnhancer,
} from '../src/engine/agentOrchestrator.js';
import { PROTOCOL_SCENARIOS } from '../src/engine/scenarios.js';
import type { CallSessionState, ProvenanceMode } from '../src/engine/types.js';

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
}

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
  };
}

function readRawBody(req: http.IncomingMessage): Promise<string> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    req.on('data', (chunk: Buffer) => chunks.push(chunk));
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
  if (!config.twilioValidateSignature || !config.twilioAuthToken) {
    return true;
  }
  if (!signature) {
    return false;
  }
  if (twilio.validateRequest(config.twilioAuthToken, signature, url, params)) {
    return true;
  }
  // Twilio documented trailing-slash validation fallback
  const altUrl = url.endsWith('/') ? url.slice(0, -1) : `${url}/`;
  return twilio.validateRequest(config.twilioAuthToken, signature, altUrl, params);
}

function buildOpenAiEnhancer(config: ServerConfig): OptionalLlmEnhancer | undefined {
  if (!config.openaiApiKey) {
    return undefined;
  }
  const client = new OpenAI({ apiKey: config.openaiApiKey });

  return async ({ session, promptText, verifiedReceipts, baselinePlan, signal }) => {
    const t0 = performance.now();
    const receiptLines =
      verifiedReceipts.length > 0
        ? verifiedReceipts.map((r) => `- ${r.tool}: ${r.authoritativeStatus} (${r.summary})`).join('\n')
        : '- No tool receipt generated for this turn.';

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
              'You are PortRelay, a concise cross-border freight & cold-chain voice dispatcher. Reply in max 2 short spoken sentences suitable for TTS. NEVER invent bay reservations, customs clearance, or waivers not explicitly verified in tool receipts below. Match language: ' +
              session.language,
          },
          {
            role: 'user',
            content: `Caller said: "${promptText}"\nVerified Tool Receipts:\n${receiptLines}\nGrounded fallback draft: "${baselinePlan}"`,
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
}

export async function createPortRelayServer(
  customConfig?: Partial<ServerConfig>
): Promise<PortRelayServerHandle> {
  const config: ServerConfig = {
    ...loadConfigFromEnv(),
    ...customConfig,
  };

  const sessions = new Map<string, CallSessionState>();
  const telemetryClients = new Set<WebSocket>();
  const llmEnhancer = buildOpenAiEnhancer(config);

  const broadcastSession = (snapshot: CallSessionState) => {
    sessions.set(snapshot.sessionId, snapshot);
    const envelope = JSON.stringify({ type: 'session_update', session: snapshot });
    for (const client of telemetryClients) {
      if (client.readyState === WebSocket.OPEN) {
        client.send(envelope);
      }
    }
  };

  const server = http.createServer(async (req, res) => {
    const reqUrl = new URL(req.url ?? '/', `http://${req.headers.host ?? `${config.host}:${config.port}`}`);

    // CORS headers for Vite dev/preview cross-origin checks on localhost
    res.setHeader('Access-Control-Allow-Origin', '*');
    res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
    res.setHeader('Access-Control-Allow-Headers', 'Content-Type, X-Twilio-Signature, X-PortRelay-Mode');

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
          plannerMode: config.openaiApiKey ? 'OPENAI_STREAMING' : 'DETERMINISTIC_POLICY_PLANNER',
          activeSessionCount: sessions.size,
        })
      );
      return;
    }

    if (reqUrl.pathname === '/twiml' && (req.method === 'POST' || req.method === 'GET')) {
      const rawBody = req.method === 'POST' ? await readRawBody(req) : '';
      const params = req.method === 'POST' ? parseFormUrlEncoded(rawBody) : {};
      const effectiveHost = config.publicDomain || req.headers.host || `${config.host}:${config.port}`;
      const useTls = Boolean(config.publicDomain);
      const expectedUrl = `${useTls ? 'https' : 'http'}://${effectiveHost}${reqUrl.pathname}${reqUrl.search}`;
      const sig = req.headers['x-twilio-signature'] as string | undefined;

      if (!validateTwilioRequest(config, sig, expectedUrl, params)) {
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
      const rawBody = await readRawBody(req);
      const params = parseFormUrlEncoded(rawBody);
      const VoiceResponse = twilio.twiml.VoiceResponse;
      const vr = new VoiceResponse();

      if (config.handoffTransferNumber) {
        vr.say('Connecting you to the PortRelay senior customs and cold chain desk now.');
        vr.dial(config.handoffTransferNumber);
      } else {
        vr.say(
          'Your dispatch packet has been queued for a licensed broker callback. No transfer number is configured in this local environment.'
        );
        vr.hangup();
      }

      res.writeHead(200, { 'Content-Type': 'text/xml; charset=utf-8' });
      res.end(vr.toString());
      // Record handoff notification cleanly if CallSid matches an active session
      if (params.CallSid) {
        for (const s of sessions.values()) {
          if (s.callSid === params.CallSid) {
            s.status = 'ENDED';
            s.endedAtIso = new Date().toISOString();
            broadcastSession(s);
          }
        }
      }
      return;
    }

    if (reqUrl.pathname === '/api/sessions' && req.method === 'GET') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ sessions: Array.from(sessions.values()) }));
      return;
    }

    if (reqUrl.pathname === '/api/harness/run' && req.method === 'POST') {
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

  const relayWss = new WebSocketServer({ noServer: true });
  const telemetryWss = new WebSocketServer({ noServer: true });

  telemetryWss.on('connection', (ws) => {
    telemetryClients.add(ws);
    ws.send(
      JSON.stringify({
        type: 'sessions_list',
        sessions: Array.from(sessions.values()),
      })
    );
    ws.on('close', () => {
      telemetryClients.delete(ws);
    });
  });

  relayWss.on('connection', (ws, req) => {
    const reqUrl = new URL(req.url ?? '/', `http://${req.headers.host ?? '127.0.0.1'}`);
    const isLocalHarness =
      reqUrl.searchParams.get('mode') === 'harness' ||
      req.headers['x-portrelay-mode'] === 'LOCAL_WEBSOCKET_HARNESS';

    const initialProvenance: ProvenanceMode = isLocalHarness
      ? 'LOCAL_WEBSOCKET_HARNESS'
      : req.headers['x-twilio-signature']
        ? 'LIVE_TWILIO_CONVERSATIONRELAY'
        : 'LOCAL_WEBSOCKET_HARNESS';

    const tempId = `HARNESS-LOCAL-${Date.now().toString(36)}`;
    const orchestrator = new ConversationRelayOrchestrator({
      sessionId: tempId,
      callSid: tempId,
      provenance: initialProvenance,
      plannerMode: llmEnhancer ? 'OPENAI_STREAMING' : 'DETERMINISTIC_POLICY_PLANNER',
      llmEnhancer,
    });

    let hasInboundFrames = false;

    ws.on('message', async (rawData) => {
      hasInboundFrames = true;
      const rawText = rawData.toString('utf8');
      try {
        const result = await orchestrator.handleRawJson(rawText);
        if (!result.aborted) {
          for (const frame of result.outboundFrames) {
            if (ws.readyState === WebSocket.OPEN) {
              ws.send(JSON.stringify(frame));
            }
          }
        }
        broadcastSession(result.session);
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        if (ws.readyState === WebSocket.OPEN) {
          ws.send(JSON.stringify({ type: 'error', description: msg }));
        }
      }
    });

    ws.on('close', () => {
      if (!hasInboundFrames) return;
      const snap = orchestrator.getSnapshot();
      if (snap.status !== 'ESCALATED' && snap.status !== 'ENDED') {
        snap.status = 'ENDED';
        snap.endedAtIso = new Date().toISOString();
      }
      broadcastSession(snap);
    });
  });

  server.on('upgrade', (req, socket, head) => {
    const reqUrl = new URL(req.url ?? '/', `http://${req.headers.host ?? `${config.host}:${config.port}`}`);

    if (reqUrl.pathname === '/ws/telemetry') {
      telemetryWss.handleUpgrade(req, socket, head, (ws) => {
        telemetryWss.emit('connection', ws, req);
      });
      return;
    }

    if (reqUrl.pathname === '/ws/conversation-relay') {
      const isHarness =
        reqUrl.searchParams.get('mode') === 'harness' ||
        req.headers['x-portrelay-mode'] === 'LOCAL_WEBSOCKET_HARNESS';

      // Enforce X-Twilio-Signature on live Twilio upgrade requests when configured
      if (!isHarness && config.twilioValidateSignature && config.twilioAuthToken) {
        const effectiveHost = config.publicDomain || req.headers.host || `${config.host}:${config.port}`;
        const wsUrl = `${config.publicDomain ? 'wss' : 'ws'}://${effectiveHost}${reqUrl.pathname}${reqUrl.search}`;
        const sig = req.headers['x-twilio-signature'] as string | undefined;
        if (!validateTwilioRequest(config, sig, wsUrl, {})) {
          socket.write('HTTP/1.1 403 Forbidden\r\n\r\n');
          socket.destroy();
          return;
        }
      }

      relayWss.handleUpgrade(req, socket, head, (ws) => {
        relayWss.emit('connection', ws, req);
      });
      return;
    }

    socket.destroy();
  });

  async function runRealLocalWebSocketHarness(
    boundPort: number,
    scenarioId: string
  ): Promise<CallSessionState> {
    const scenario = PROTOCOL_SCENARIOS.find((s) => s.id === scenarioId) ?? PROTOCOL_SCENARIOS[0];
    const ws = new WebSocket(`ws://127.0.0.1:${boundPort}/ws/conversation-relay?mode=harness`, {
      headers: { 'X-PortRelay-Mode': 'LOCAL_WEBSOCKET_HARNESS' },
    });

    await new Promise<void>((resolve, reject) => {
      ws.once('open', () => resolve());
      ws.once('error', reject);
    });

    const uniqueSuffix = Date.now().toString(36).slice(-4).toUpperCase();
    let sessionId = '';

    for (const step of scenario.steps) {
      const frame = structuredClone(step.frame);
      if (frame.type === 'setup') {
        frame.sessionId = `${frame.sessionId}-${uniqueSuffix}`;
        frame.callSid = `${frame.callSid}-${uniqueSuffix}`;
        sessionId = frame.sessionId;
      }
      ws.send(JSON.stringify(frame));
      await new Promise((r) => setTimeout(r, step.delayMs));
    }

    await new Promise((r) => setTimeout(r, 80));
    ws.close();
    await new Promise((r) => setTimeout(r, 40));

    const found = sessions.get(sessionId);
    if (!found) {
      throw new Error(`Harness session ${sessionId} was not recorded`);
    }
    return found;
  }

  await new Promise<void>((resolve) => {
    server.listen(config.port, config.host, () => resolve());
  });

  const addr = server.address();
  const actualPort = typeof addr === 'object' && addr ? addr.port : config.port;

  return {
    server,
    port: actualPort,
    getSessions: () => Array.from(sessions.values()),
    close: () =>
      new Promise<void>((resolve, reject) => {
        relayWss.close();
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
