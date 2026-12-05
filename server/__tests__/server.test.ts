import { afterEach, describe, expect, it } from 'vitest';
import WebSocket from 'ws';
import { createPortRelayServer, type PortRelayServerHandle } from '../index.js';

describe('PortRelay HTTP + ConversationRelay WebSocket server', () => {
  let handle: PortRelayServerHandle | null = null;

  afterEach(async () => {
    if (handle) {
      await handle.close();
      handle = null;
    }
  });

  it('rejects unsigned requests on /twiml and /ws/conversation-relay even with spoofed harness headers', async () => {
    handle = await createPortRelayServer({
      port: 0,
      twilioAuthToken: 'test_auth_token_for_unit_test_only',
      twilioValidateSignature: true,
    });

    const forbidden = await fetch(`http://127.0.0.1:${handle.port}/twiml`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: 'CallSid=CA12345',
    });
    expect(forbidden.status).toBe(403);

    // Attempt header-spoofing bypass on public /ws/conversation-relay — must be rejected
    await expect(
      new Promise((resolve, reject) => {
        const ws = new WebSocket(
          `ws://127.0.0.1:${handle!.port}/ws/conversation-relay?mode=harness`,
          { headers: { 'X-PortRelay-Mode': 'LOCAL_WEBSOCKET_HARNESS' } }
        );
        ws.once('open', () => resolve('opened'));
        ws.once('unexpected-response', (_req, res) => reject(new Error(`HTTP_${res.statusCode}`)));
        ws.once('error', reject);
      })
    ).rejects.toThrow('HTTP_403');
  });

  it('serves valid <Connect><ConversationRelay> TwiML in local dev mode', async () => {
    handle = await createPortRelayServer({
      port: 0,
      twilioAuthToken: '',
      twilioValidateSignature: false,
    });

    const twimlRes = await fetch(`http://127.0.0.1:${handle.port}/twiml`, { method: 'POST' });
    expect(twimlRes.status).toBe(200);
    const xml = await twimlRes.text();
    expect(xml).toContain('<Connect');
    expect(xml).toContain('<ConversationRelay');
    expect(xml).toContain('/ws/conversation-relay');
    expect(xml).toContain('dtmfDetection="true"');
  });

  it('executes real WebSocket protocol harness end-to-end on /ws/harness and isolates provenance', async () => {
    handle = await createPortRelayServer({
      port: 0,
      twilioAuthToken: '',
      twilioValidateSignature: false,
      openaiApiKey: '',
    });

    const runRes = await fetch(`http://127.0.0.1:${handle.port}/api/harness/run`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ scenarioId: 'barge-in-reroute' }),
    });
    expect(runRes.status).toBe(200);
    const payload = (await runRes.json()) as {
      session: { provenance: string; callSid: string; transcript: Array<{ interrupted: boolean }> };
    };
    expect(payload.session.provenance).toBe('LOCAL_WEBSOCKET_HARNESS');
    expect(payload.session.callSid.startsWith('HARNESS-LOCAL-')).toBe(true);
    expect(payload.session.transcript.some((t) => t.interrupted)).toBe(true);
  });

  it('streams outbound text tokens over real WebSocket client on /ws/harness and truncates on interrupt', async () => {
    handle = await createPortRelayServer({
      port: 0,
      twilioAuthToken: '',
      twilioValidateSignature: false,
      openaiApiKey: '',
    });

    const ws = new WebSocket(`ws://127.0.0.1:${handle.port}/ws/harness`);
    const received: Array<Record<string, unknown>> = [];

    await new Promise<void>((resolve, reject) => {
      ws.once('open', () => resolve());
      ws.once('error', reject);
    });

    ws.on('message', (data) => {
      received.push(JSON.parse(data.toString('utf8')) as Record<string, unknown>);
    });

    ws.send(
      JSON.stringify({
        type: 'setup',
        sessionId: 'HARNESS-LOCAL-WS-DIRECT',
        callSid: 'HARNESS-LOCAL-CALL-DIRECT',
        from: 'HARNESS-A',
        to: 'HARNESS-B',
      })
    );
    await new Promise((r) => setTimeout(r, 40));

    ws.send(
      JSON.stringify({
        type: 'prompt',
        voicePrompt: 'Check shipment 88412',
        last: true,
      })
    );
    await new Promise((r) => setTimeout(r, 50));

    ws.send(
      JSON.stringify({
        type: 'interrupt',
        utteranceUntilInterrupt: 'Verified dispatch record:',
        durationUntilInterruptMs: 510,
      })
    );
    await new Promise((r) => setTimeout(r, 40));

    expect(received.some((f) => f.type === 'text' && f.last === true)).toBe(true);
    const sessions = handle.getSessions();
    const direct = sessions.find((s) => s.sessionId === 'HARNESS-LOCAL-WS-DIRECT');
    expect(
      direct?.transcript.some((t) => t.interrupted && t.spokenText === 'Verified dispatch record:')
    ).toBe(true);

    ws.close();
  });
});
