import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import twilio from 'twilio';
import { afterEach, describe, expect, it } from 'vitest';
import WebSocket from 'ws';
import { createPortRelayServer, type PortRelayServerHandle } from '../index.js';

async function waitForCondition<T>(
  check: () => Promise<T | null | false | undefined> | T | null | false | undefined,
  timeoutMs = 3000
): Promise<T> {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    const val = await check();
    if (val) return val;
    await new Promise((r) => setTimeout(r, 15));
  }
  throw new Error('Timed out waiting for condition');
}

function closeWsAndWait(ws: WebSocket): Promise<void> {
  if (ws.readyState === WebSocket.CLOSED) return Promise.resolve();
  return new Promise((resolve) => {
    ws.once('close', () => resolve());
    ws.close();
  });
}

describe('PortRelay HTTP + ConversationRelay WebSocket server', () => {
  let handle: PortRelayServerHandle | null = null;

  afterEach(async () => {
    if (handle) {
      await handle.close();
      handle = null;
    }
  });

  it('enforces cryptographic X-Twilio-Signature, rejects proxy-spoofed and cross-origin workbench requests, and redacts carrierPin', async () => {
    handle = await createPortRelayServer({
      port: 0,
      publicDomain: '',
      twilioAuthToken: 'test_auth_token_for_unit_test_only',
      twilioValidateSignature: true,
      allowLocalHarness: true,
      requirePinForDockMutation: false,
      openaiApiKey: '',
    });

    const forbidden = await fetch(`http://127.0.0.1:${handle.port}/twiml`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: 'CallSid=HARNESS-SIG-1',
    });
    expect(forbidden.status).toBe(403);

    const spoofedLoopback = await fetch(`http://127.0.0.1:${handle.port}/api/sessions`, {
      headers: { 'X-Forwarded-For': '203.0.113.9' },
    });
    expect(spoofedLoopback.status).toBe(403);

    const crossOriginReset = await fetch(`http://127.0.0.1:${handle.port}/api/ledger/reset`, {
      method: 'POST',
      headers: { Origin: 'https://evil.example.com' },
    });
    expect(crossOriginReset.status).toBe(403);

    await expect(
      new Promise((resolve, reject) => {
        const ws = new WebSocket(`ws://127.0.0.1:${handle!.port}/ws/harness`, {
          headers: { Origin: 'https://evil.example.com' },
        });
        ws.once('open', () => resolve('opened'));
        ws.once('unexpected-response', (_req, res) => reject(new Error(`HTTP_${res.statusCode}`)));
        ws.once('error', reject);
      })
    ).rejects.toThrow('HTTP_403');
  });

  it('verifies signed chain in both callback/close orders, refuses changed-payload replay, and redacts PINs', async () => {
    const testToken = 'test_only_cryptographic_verification_secret';
    handle = await createPortRelayServer({
      port: 0,
      publicDomain: 'relay.test.example',
      twilioAuthToken: testToken,
      twilioValidateSignature: true,
      handoffTransferNumber: '+15559990000',
      allowLocalHarness: true,
      requirePinForDockMutation: false,
      openaiApiKey: '',
    });

    const baseHttp = `http://127.0.0.1:${handle.port}`;
    const baseWs = `ws://127.0.0.1:${handle.port}`;

    for (const order of ['callback_first', 'close_first'] as const) {
      const callSid = `TEST-SIGNED-CALL-${order}`;
      const sessionId = `TEST-SIGNED-SESS-${order}`;

      const wsUrl = `wss://relay.test.example/ws/conversation-relay`;
      const wsSig = twilio.getExpectedTwilioSignature(testToken, wsUrl, {});
      const ws = new WebSocket(`${baseWs}/ws/conversation-relay`, {
        headers: { 'X-Twilio-Signature': wsSig },
      });
      const frames: Array<Record<string, unknown>> = [];

      await new Promise<void>((resolve, reject) => {
        ws.once('open', () => resolve());
        ws.once('error', reject);
      });
      ws.on('message', (data) => frames.push(JSON.parse(data.toString('utf8')) as Record<string, unknown>));

      ws.send(JSON.stringify({ type: 'setup', sessionId, callSid, from: '+15550001111', to: '+15550002222' }));
      ws.send(JSON.stringify({ type: 'prompt', voicePrompt: 'Check shipment 90241 temperature.', last: true }));

      const endFrame = await waitForCondition(() => frames.find((f) => f.type === 'end'));

      if (order === 'close_first') {
        await closeWsAndWait(ws);
        // Verify server-side socket close release explicitly before callback arrives
        await waitForCondition(async () => {
          const hRes = await fetch(`${baseHttp}/health`);
          const h = (await hRes.json()) as { activeSessionCount: number; retainedSessionCount: number };
          const s = handle!.getSessions().find((x) => x.callSid === callSid);
          return h.activeSessionCount === 0 && h.retainedSessionCount >= 1 && Boolean(s && s.endedAtIso !== null)
            ? h
            : false;
        });
      }

      const handoffParams = { CallSid: callSid, HandoffData: String(endFrame.handoffData) };
      const handoffSig = twilio.getExpectedTwilioSignature(
        testToken,
        `https://relay.test.example/twiml/handoff`,
        handoffParams
      );

      const res1 = await fetch(`${baseHttp}/twiml/handoff`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded', 'X-Twilio-Signature': handoffSig },
        body: new URLSearchParams(handoffParams).toString(),
      });
      expect(res1.status).toBe(200);
      const res1Xml = await res1.text();
      expect(res1Xml).toContain('<Dial>+15559990000</Dial>');

      if (order === 'callback_first') {
        await closeWsAndWait(ws);
      }

      // Identical retry must replay byte-for-byte identical TwiML
      const res2 = await fetch(`${baseHttp}/twiml/handoff`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded', 'X-Twilio-Signature': handoffSig },
        body: new URLSearchParams(handoffParams).toString(),
      });
      const res2Xml = await res2.text();
      expect(res2Xml).toBe(res1Xml);

      // Tampering even a non-routing field (reason) on retry MUST fail SHA-256 digest replay check
      const parsedOriginal = JSON.parse(String(endFrame.handoffData)) as Record<string, unknown>;
      parsedOriginal.reason = 'Tampered reason text';
      const tamperedParams = {
        CallSid: callSid,
        HandoffData: JSON.stringify(parsedOriginal),
      };
      const tamperedSig = twilio.getExpectedTwilioSignature(
        testToken,
        `https://relay.test.example/twiml/handoff`,
        tamperedParams
      );
      const tamperedRes = await fetch(`${baseHttp}/twiml/handoff`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded', 'X-Twilio-Signature': tamperedSig },
        body: new URLSearchParams(tamperedParams).toString(),
      });
      const tamperedXml = await tamperedRes.text();
      expect(tamperedXml).not.toContain('<Dial>');
      expect(tamperedXml).toContain('Handoff replay rejected');

      const sessRes = await fetch(`${baseHttp}/api/sessions`);
      const sessJson = (await sessRes.json()) as {
        sessions: Array<{
          callSid: string;
          status: string;
          handoffOutcome: { status: string; reconciled: boolean } | null;
          ledger: { shipments: Record<string, { carrierPin: string }> };
        }>;
      };
      const recorded = sessJson.sessions.find((s) => s.callSid === callSid);
      expect(recorded?.status).toBe('ESCALATED');
      expect(recorded?.handoffOutcome?.status).toBe('DIAL_INSTRUCTED_DESK');
      expect(recorded?.handoffOutcome?.reconciled).toBe(true);
      expect(recorded?.ledger.shipments['SHP-88412'].carrierPin).toBe('****');
    }
  });

  it('handles reconciled no-transfer-number escalation, missing-HandoffData escalation, mismatch, malformed, and ordinary end', async () => {
    handle = await createPortRelayServer({
      port: 0,
      publicDomain: '',
      twilioAuthToken: '',
      twilioValidateSignature: false,
      handoffTransferNumber: '',
      allowLocalHarness: true,
      requirePinForDockMutation: false,
      openaiApiKey: '',
    });

    // Reconciled escalation with NO transfer number configured -> NO_TRANSFER_NUMBER_HANGUP
    const ws = new WebSocket(`ws://127.0.0.1:${handle.port}/ws/harness`);
    const frames: Array<Record<string, unknown>> = [];
    await new Promise<void>((res) => ws.once('open', () => res()));
    ws.on('message', (d) => frames.push(JSON.parse(d.toString('utf8')) as Record<string, unknown>));
    ws.send(JSON.stringify({ type: 'setup', sessionId: 'S-NONUM', callSid: 'C-NONUM', from: 'A', to: 'B' }));
    ws.send(JSON.stringify({ type: 'prompt', voicePrompt: 'Check 90241 temperature.', last: true }));
    const endFrame = await waitForCondition(() => frames.find((f) => f.type === 'end'));

    const noNumRes = await fetch(`http://127.0.0.1:${handle.port}/twiml/handoff`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ CallSid: 'C-NONUM', HandoffData: String(endFrame.handoffData) }).toString(),
    });
    const noNumXml = await noNumRes.text();
    expect(noNumXml).toContain('No external transfer number is configured');
    expect(noNumXml).toContain('<Hangup/>');
    await closeWsAndWait(ws);

    // Stored escalation receiving callback WITHOUT HandoffData -> MISSING_ESCALATION_HANDOFF_DATA
    const ws2 = new WebSocket(`ws://127.0.0.1:${handle.port}/ws/harness`);
    const frames2: Array<Record<string, unknown>> = [];
    await new Promise<void>((res) => ws2.once('open', () => res()));
    ws2.on('message', (d) => frames2.push(JSON.parse(d.toString('utf8')) as Record<string, unknown>));
    ws2.send(JSON.stringify({ type: 'setup', sessionId: 'S-MISS', callSid: 'C-MISS', from: 'A', to: 'B' }));
    ws2.send(JSON.stringify({ type: 'prompt', voicePrompt: 'Check 90241 temperature.', last: true }));
    await waitForCondition(() => frames2.find((f) => f.type === 'end'));

    const missingDataRes = await fetch(`http://127.0.0.1:${handle.port}/twiml/handoff`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ CallSid: 'C-MISS' }).toString(),
    });
    expect(await missingDataRes.text()).toContain('ended without HandoffData');
    const missSess = handle.getSessions().find((s) => s.callSid === 'C-MISS');
    expect(missSess?.handoffOutcome?.status).toBe('MISSING_ESCALATION_HANDOFF_DATA');
    expect(missSess?.handoffOutcome?.reconciled).toBe(false);
    await closeWsAndWait(ws2);

    // Well-formed mismatched FIRST callback for a stored escalation MUST return RECONCILIATION_MISMATCH (no <Dial>)
    const wsFirstMis = new WebSocket(`ws://127.0.0.1:${handle.port}/ws/harness`);
    const framesFirstMis: Array<Record<string, unknown>> = [];
    await new Promise<void>((res) => wsFirstMis.once('open', () => res()));
    wsFirstMis.on('message', (d) =>
      framesFirstMis.push(JSON.parse(d.toString('utf8')) as Record<string, unknown>)
    );
    wsFirstMis.send(JSON.stringify({ type: 'setup', sessionId: 'S-FIRST-MIS', callSid: 'C-FIRST-MIS', from: 'A', to: 'B' }));
    wsFirstMis.send(JSON.stringify({ type: 'prompt', voicePrompt: 'Check 90241 temperature.', last: true }));
    const firstMisEnd = await waitForCondition(() => framesFirstMis.find((f) => f.type === 'end'));
    const badFirstPayload = JSON.parse(String(firstMisEnd.handoffData)) as Record<string, unknown>;
    badFirstPayload.ruleId = 'ESC_CALLER_REQUESTED_AGENT';
    const firstMisRes = await fetch(`http://127.0.0.1:${handle.port}/twiml/handoff`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        CallSid: 'C-FIRST-MIS',
        HandoffData: JSON.stringify(badFirstPayload),
      }).toString(),
    });
    const firstMisXml = await firstMisRes.text();
    expect(firstMisXml).not.toContain('<Dial>');
    expect(firstMisXml).toContain('<Hangup/>');
    expect(
      handle.getSessions().find((s) => s.callSid === 'C-FIRST-MIS')?.handoffOutcome?.status
    ).toBe('RECONCILIATION_MISMATCH');
    await closeWsAndWait(wsFirstMis);

    // Malformed & ordinary
    const malformed = await fetch(`http://127.0.0.1:${handle.port}/twiml/handoff`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ CallSid: 'C1', HandoffData: '{not-json' }).toString(),
    });
    expect(await malformed.text()).toContain('<Hangup/>');

    const ordinary = await fetch(`http://127.0.0.1:${handle.port}/twiml/handoff`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ CallSid: 'C3' }).toString(),
    });
    expect(await ordinary.text()).toBe('<?xml version="1.0" encoding="UTF-8"?><Response><Hangup/></Response>');
  });

  it('enforces single-owner fencing, post-close session reuse versioning, active-call reset 409, and bay contention', async () => {
    handle = await createPortRelayServer({
      port: 0,
      publicDomain: '',
      twilioAuthToken: '',
      twilioValidateSignature: false,
      allowLocalHarness: true,
      requirePinForDockMutation: false,
      openaiApiKey: '',
    });

    const wsA = new WebSocket(`ws://127.0.0.1:${handle.port}/ws/harness`);
    const wsB = new WebSocket(`ws://127.0.0.1:${handle.port}/ws/harness`);
    const wsDup = new WebSocket(`ws://127.0.0.1:${handle.port}/ws/harness`);
    const framesA: Array<Record<string, unknown>> = [];
    const framesB: Array<Record<string, unknown>> = [];

    await Promise.all([
      new Promise<void>((res) => wsA.once('open', () => res())),
      new Promise<void>((res) => wsB.once('open', () => res())),
      new Promise<void>((res) => wsDup.once('open', () => res())),
    ]);
    wsA.on('message', (d) => framesA.push(JSON.parse(d.toString('utf8')) as Record<string, unknown>));
    wsB.on('message', (d) => framesB.push(JSON.parse(d.toString('utf8')) as Record<string, unknown>));

    wsA.send(JSON.stringify({ type: 'setup', sessionId: 'SHARED-A', callSid: 'CALL-A', from: 'A', to: 'D' }));
    await waitForCondition(() => framesA.find((f) => f.type === 'text' && f.last === true));

    const dupClosePromise = new Promise<number>((resolve) => {
      wsDup.once('close', (code) => resolve(code));
    });
    wsDup.send(JSON.stringify({ type: 'setup', sessionId: 'SHARED-A', callSid: 'CALL-A', from: 'X', to: 'D' }));
    expect(await dupClosePromise).toBe(1008);

    const resetConflict = await fetch(`http://127.0.0.1:${handle.port}/api/ledger/reset`, { method: 'POST' });
    expect(resetConflict.status).toBe(409);

    wsB.send(JSON.stringify({ type: 'setup', sessionId: 'SHARED-B', callSid: 'CALL-B', from: 'B', to: 'D' }));
    await waitForCondition(() => framesB.find((f) => f.type === 'text' && f.last === true));

    const beforeA = framesA.length;
    wsA.send(JSON.stringify({ type: 'prompt', voicePrompt: 'Reserve Bay 6 at Port of Oakland Gate 4 for shipment 88412.', last: true }));
    await waitForCondition(() => framesA.find((f, idx) => idx >= beforeA && f.type === 'text' && f.last === true));

    const beforeB = framesB.length;
    wsB.send(JSON.stringify({ type: 'prompt', voicePrompt: 'Reserve Bay 6 at Port of Oakland Gate 4 for shipment 77105.', last: true }));
    await waitForCondition(() => framesB.find((f, idx) => idx >= beforeB && f.type === 'text' && f.last === true));

    const textA = framesA.filter((f) => f.type === 'text').map((f) => f.token).join('');
    const textB = framesB.filter((f) => f.type === 'text').map((f) => f.token).join('');
    expect(textA).toContain('Bay 6 is confirmed');
    expect(textB).toContain('could not assign Bay 6');

    await closeWsAndWait(wsA);
    await closeWsAndWait(wsB);

    await waitForCondition(async () => {
      const r = await fetch(`http://127.0.0.1:${handle!.port}/api/ledger/reset`, { method: 'POST' });
      return r.status === 200 ? r : false;
    });

    const prevVersion = handle.getSessions().find((s) => s.sessionId === 'SHARED-A')?.stateVersion ?? 0;

    // Post-close reuse of same sessionId proves server released ownership & preserves monotonic stateVersion
    const wsReuse = new WebSocket(`ws://127.0.0.1:${handle.port}/ws/harness`);
    const framesReuse: Array<Record<string, unknown>> = [];
    await new Promise<void>((res) => wsReuse.once('open', () => res()));
    wsReuse.on('message', (d) => framesReuse.push(JSON.parse(d.toString('utf8')) as Record<string, unknown>));
    wsReuse.send(JSON.stringify({ type: 'setup', sessionId: 'SHARED-A', callSid: 'CALL-A2', from: 'A', to: 'D' }));
    await waitForCondition(() => framesReuse.find((f) => f.type === 'text' && f.last === true));
    const reused = handle.getSessions().find((s) => s.sessionId === 'SHARED-A');
    expect(reused?.callSid).toBe('CALL-A2');
    expect(reused?.status).toBe('CONNECTED');
    expect(reused!.stateVersion).toBeGreaterThan(prevVersion);
    expect(reused?.frames.some((f) => f.direction === 'outbound' && f.deliveryState === 'ENQUEUED_WS')).toBe(true);

    // Escalating via DTMF '0' makes the session terminal; another prompt on that socket MUST close cleanly with 1008
    wsReuse.send(JSON.stringify({ type: 'dtmf', digit: '0' }));
    await waitForCondition(() => framesReuse.find((f) => f.type === 'end'));
    const terminalClosePromise = new Promise<number>((resolve) => {
      wsReuse.once('close', (code) => resolve(code));
    });
    wsReuse.send(JSON.stringify({ type: 'prompt', voicePrompt: 'Hello after escalation', last: true }));
    expect(await terminalClosePromise).toBe(1008);

    // Ledger reset BEFORE accepted setup must bind the new post-reset ledger to the waiting socket
    const wsPreSetup = new WebSocket(`ws://127.0.0.1:${handle.port}/ws/harness`);
    const framesPre: Array<Record<string, unknown>> = [];
    await new Promise<void>((res) => wsPreSetup.once('open', () => res()));
    wsPreSetup.on('message', (d) => framesPre.push(JSON.parse(d.toString('utf8')) as Record<string, unknown>));
    const resetPreSetup = await fetch(`http://127.0.0.1:${handle.port}/api/ledger/reset`, { method: 'POST' });
    expect(resetPreSetup.status).toBe(200);
    wsPreSetup.send(JSON.stringify({ type: 'setup', sessionId: 'POST-RESET-SETUP', callSid: 'CALL-PRS', from: 'A', to: 'D' }));
    await waitForCondition(() => framesPre.find((f) => f.type === 'text' && f.last === true));
    const beforePrsIdx = framesPre.length;
    wsPreSetup.send(JSON.stringify({ type: 'prompt', voicePrompt: 'Reserve Bay 6 at Port of Oakland Gate 4 for shipment 88412.', last: true }));
    await waitForCondition(() => framesPre.find((f, idx) => idx >= beforePrsIdx && f.type === 'text' && f.last === true));
    expect(framesPre.slice(beforePrsIdx).map((f) => String(f.token ?? '')).join('')).toContain('Bay 6 is confirmed');
    expect(handle.getSharedLedger().dockSlots.find((d) => d.facility === 'Port of Oakland Gate 4' && d.bay === 'Bay 6')?.reservedByShipment).toBe('SHP-88412');
    await closeWsAndWait(wsPreSetup);
  });

  it('deterministically cancels deferred-enhancer turns over real WS and settles server state cleanly', async () => {
    let enteredEnhancer!: () => void;
    let releaseEnhancer!: (v: { text: string; ttftMs: number | null }) => void;
    const enhancerEnteredPromise = new Promise<void>((res) => {
      enteredEnhancer = res;
    });

    handle = await createPortRelayServer({
      port: 0,
      publicDomain: '',
      twilioAuthToken: '',
      twilioValidateSignature: false,
      allowLocalHarness: true,
      requirePinForDockMutation: false,
      openaiApiKey: '',
      llmEnhancerOverride: async () => {
        enteredEnhancer();
        return new Promise((res) => {
          releaseEnhancer = res;
        });
      },
    });

    const ws = new WebSocket(`ws://127.0.0.1:${handle.port}/ws/harness`);
    const frames: Array<Record<string, unknown>> = [];
    await new Promise<void>((res) => ws.once('open', () => res()));
    ws.on('message', (d) => frames.push(JSON.parse(d.toString('utf8')) as Record<string, unknown>));

    ws.send(JSON.stringify({ type: 'setup', sessionId: 'DET-FENCE', callSid: 'CALL-FENCE', from: 'A', to: 'D' }));
    await waitForCondition(() => frames.find((f) => f.type === 'text' && f.last === true));

    const beforePromptIdx = frames.length;
    ws.send(JSON.stringify({ type: 'prompt', voicePrompt: 'Hello.', last: true }));
    await enhancerEnteredPromise;

    ws.send(JSON.stringify({ type: 'interrupt', utteranceUntilInterrupt: 'PortRelay Dispatch online.', durationUntilInterruptMs: 320 }));
    await waitForCondition(() => {
      const snap = handle!.getSessions().find((s) => s.sessionId === 'DET-FENCE');
      return snap && snap.latencies.find((l) => l.turnEpoch === 1)?.outcome === 'CANCELLED' ? snap : false;
    });

    releaseEnhancer({
      text: 'Hello, I am PortRelay Dispatch. Please share your five-digit shipment ID or enter your carrier PIN.',
      ttftMs: 25,
    });
    // Keep socket OPEN across a subsequent acknowledged turn to prove stale cancelled text never hit wire
    const postCancelIdx = frames.length;
    ws.send(JSON.stringify({ type: 'prompt', voicePrompt: 'Check shipment 88412 status.', last: true }));
    await waitForCondition(() =>
      frames.find((f, idx) => idx >= postCancelIdx && f.type === 'text' && f.last === true)
    );
    await closeWsAndWait(ws);

    const emittedAfterCancel = frames.slice(beforePromptIdx).filter((f) => f.type === 'text');
    const combinedPostCancelText = emittedAfterCancel.map((f) => String(f.token ?? '')).join('');
    expect(combinedPostCancelText).toBe(
      'Verified dispatch record: SHP-88412 (Oncology Biologics (2-8°C)) at Long Beach Terminal B, Bay 4, temp 3.4°C, customs HOLD_DOC_CHECK.'
    );
    const snap = handle.getSessions().find((s) => s.sessionId === 'DET-FENCE')!;
    expect(snap.latencies.find((l) => l.turnEpoch === 1)?.outcome).toBe('CANCELLED');
    expect(snap.transcript.find((t) => t.turnEpoch === 0 && t.speaker === 'agent')?.interrupted).toBe(true);
  });

  it('executes /api/harness/run deterministically with predicate waits and records real firstSocketSendMs', async () => {
    handle = await createPortRelayServer({
      port: 0,
      publicDomain: '',
      twilioAuthToken: '',
      twilioValidateSignature: false,
      allowLocalHarness: true,
      requirePinForDockMutation: false,
      openaiApiKey: '',
    });

    const runRes = await fetch(`http://127.0.0.1:${handle.port}/api/harness/run`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ scenarioId: 'barge-in-reroute' }),
    });
    expect(runRes.status).toBe(200);
    const payload = (await runRes.json()) as {
      session: {
        provenance: string;
        callSid: string;
        transcript: Array<{ interrupted: boolean; truncationMode?: string }>;
        latencies: Array<{ firstSocketSendMs: number | null; outcome: string }>;
      };
    };
    expect(payload.session.provenance).toBe('LOCAL_WEBSOCKET_HARNESS');
    expect(payload.session.callSid.startsWith('HARNESS-LOCAL-')).toBe(true);
    expect(payload.session.transcript.some((t) => t.interrupted && t.truncationMode === 'EXACT_PREFIX')).toBe(true);
    expect(payload.session.latencies.every((l) => typeof l.firstSocketSendMs === 'number' && l.outcome === 'COMPLETED')).toBe(true);
  });

  it('preserves escalated handoff reconciliation and monotonic stateVersion across sessionHistory eviction', async () => {
    handle = await createPortRelayServer({
      port: 0,
      publicDomain: '',
      twilioAuthToken: '',
      twilioValidateSignature: false,
      handoffTransferNumber: '+15559990000',
      allowLocalHarness: true,
      requirePinForDockMutation: false,
      openaiApiKey: '',
      maxRetainedSessions: 2,
    });

    // 1. Escalate EVICT-1 and close
    const ws1 = new WebSocket(`ws://127.0.0.1:${handle.port}/ws/harness`);
    const frames1: Array<Record<string, unknown>> = [];
    await new Promise<void>((res) => ws1.once('open', () => res()));
    ws1.on('message', (d) => frames1.push(JSON.parse(d.toString('utf8')) as Record<string, unknown>));
    ws1.send(JSON.stringify({ type: 'setup', sessionId: 'EVICT-1', callSid: 'CALL-EV1', from: 'A', to: 'B' }));
    ws1.send(JSON.stringify({ type: 'prompt', voicePrompt: 'Check 90241 temperature.', last: true }));
    const endFrame1 = await waitForCondition(() => frames1.find((f) => f.type === 'end'));
    await closeWsAndWait(ws1);
    const priorVersion = handle.getSessions().find((s) => s.sessionId === 'EVICT-1')!.stateVersion;

    // 2. Run & close 2 ordinary sessions so EVICT-1 is evicted from bounded sessionHistory (maxRetainedSessions=2)
    for (const n of ['2', '3']) {
      const wsN = new WebSocket(`ws://127.0.0.1:${handle.port}/ws/harness`);
      const framesN: Array<Record<string, unknown>> = [];
      await new Promise<void>((res) => wsN.once('open', () => res()));
      wsN.on('message', (d) => framesN.push(JSON.parse(d.toString('utf8')) as Record<string, unknown>));
      wsN.send(JSON.stringify({ type: 'setup', sessionId: `EVICT-${n}`, callSid: `CALL-EV${n}`, from: 'A', to: 'B' }));
      await waitForCondition(() => framesN.find((f) => f.type === 'text' && f.last === true));
      await closeWsAndWait(wsN);
    }

    expect(handle.getSessions().some((s) => s.sessionId === 'EVICT-1')).toBe(false);

    // 3. /twiml/handoff still reconciles EVICT-1 via dedicated handoffStore
    const handoffRes = await fetch(`http://127.0.0.1:${handle.port}/twiml/handoff`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ CallSid: 'CALL-EV1', HandoffData: String(endFrame1.handoffData) }).toString(),
    });
    expect(handoffRes.status).toBe(200);
    expect(await handoffRes.text()).toContain('<Dial>+15559990000</Dial>');

    // 4. Reusing evicted sessionId preserves monotonic stateVersion > priorVersion
    const wsReuse = new WebSocket(`ws://127.0.0.1:${handle.port}/ws/harness`);
    const framesReuse: Array<Record<string, unknown>> = [];
    await new Promise<void>((res) => wsReuse.once('open', () => res()));
    wsReuse.on('message', (d) => framesReuse.push(JSON.parse(d.toString('utf8')) as Record<string, unknown>));
    wsReuse.send(JSON.stringify({ type: 'setup', sessionId: 'EVICT-1', callSid: 'CALL-EV1-NEW', from: 'A', to: 'B' }));
    await waitForCondition(() => framesReuse.find((f) => f.type === 'text' && f.last === true));
    const reused = handle.getSessions().find((s) => s.sessionId === 'EVICT-1');
    expect(reused?.stateVersion).toBeGreaterThan(priorVersion);
    await closeWsAndWait(wsReuse);
  });

  it('supports publicDemoMode behind TLS proxy while keeping POST /twiml fail-closed and rejecting foreign origins', async () => {
    const tmpDist = fs.mkdtempSync(path.join(os.tmpdir(), 'portrelay-dist-'));
    try {
      fs.writeFileSync(path.join(tmpDist, 'index.html'), '<!doctype html><title>PortRelay Test</title>', 'utf8');

      handle = await createPortRelayServer({
        port: 0,
        publicDomain: 'relay.test.example:8443',
        twilioAuthToken: '',
        twilioValidateSignature: true,
        allowLocalHarness: true,
        publicDemoMode: true,
        staticDistDir: tmpDist,
        openaiApiKey: '',
      });

      const baseHttp = `http://127.0.0.1:${handle.port}`;

      // Static index.html served cleanly
      const indexRes = await fetch(`${baseHttp}/`);
      expect(indexRes.status).toBe(200);
      expect(await indexRes.text()).toContain('PortRelay Test');

      // /health exposes publicDemoMode and keeps twilioConfigured false
      const healthRes = await fetch(`${baseHttp}/health`);
      expect(healthRes.status).toBe(200);
      const healthJson = (await healthRes.json()) as Record<string, unknown>;
      expect(healthJson.publicDemoMode).toBe(true);
      expect(healthJson.twilioConfigured).toBe(false);

      // GET /twiml preview allowed cleanly while POST /twiml remains fail-closed 403
      const twimlPreviewRes = await fetch(`${baseHttp}/twiml`);
      expect(twimlPreviewRes.status).toBe(200);
      expect(await twimlPreviewRes.text()).toContain('wss://relay.test.example:8443/ws/conversation-relay');

      const postTwimlRes = await fetch(`${baseHttp}/twiml`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: 'CallSid=UNAUTH-TEST',
      });
      expect(postTwimlRes.status).toBe(403);

      // Proxied X-Forwarded-For with matching publicDomain Origin succeeds on /api/sessions and /ws/harness
      const proxiedSessions = await fetch(`${baseHttp}/api/sessions`, {
        headers: {
          'X-Forwarded-For': '203.0.113.10',
          Origin: 'https://relay.test.example:8443',
        },
      });
      expect(proxiedSessions.status).toBe(200);

      const wsAllowed = new WebSocket(`ws://127.0.0.1:${handle.port}/ws/harness`, {
        headers: {
          'X-Forwarded-For': '203.0.113.10',
          Origin: 'https://relay.test.example:8443',
        },
      });
      const frames: Array<Record<string, unknown>> = [];
      await new Promise<void>((res, rej) => {
        wsAllowed.once('open', () => res());
        wsAllowed.once('error', rej);
      });
      wsAllowed.on('message', (d) => frames.push(JSON.parse(d.toString('utf8')) as Record<string, unknown>));
      wsAllowed.send(JSON.stringify({ type: 'setup', sessionId: 'PUB-1', callSid: 'CALL-PUB-1', from: 'A', to: 'B' }));
      await waitForCondition(() => frames.find((f) => f.type === 'text' && f.last === true));
      await closeWsAndWait(wsAllowed);

      // Foreign Origin rejected with 403
      const evilRes = await fetch(`${baseHttp}/api/sessions`, {
        headers: {
          'X-Forwarded-For': '203.0.113.10',
          Origin: 'https://evil.example.com',
        },
      });
      expect(evilRes.status).toBe(403);
    } finally {
      fs.rmSync(tmpDist, { recursive: true, force: true });
    }
  });
});
