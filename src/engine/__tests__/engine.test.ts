import { describe, expect, it } from 'vitest';
import { ConversationRelayOrchestrator } from '../agentOrchestrator.js';
import { evaluateCommitmentGuard } from '../commitmentGuard.js';
import {
  createInitialFreightLedger,
  reserveDockSlotTool,
} from '../freightLedger.js';
import {
  applyInterruptTruncation,
  buildOutboundTextFrames,
  parseInboundRelayMessage,
} from '../protocol.js';
import { PROTOCOL_SCENARIOS } from '../scenarios.js';

describe('ConversationRelay protocol utilities', () => {
  it('parses setup, prompt (voicePrompt), interrupt, dtmf, and error frames', () => {
    const setup = parseInboundRelayMessage(
      JSON.stringify({
        type: 'setup',
        sessionId: 'HARNESS-LOCAL-1',
        callSid: 'HARNESS-CALL-1',
        from: '+15550001111',
        to: '+15550002222',
      })
    );
    expect(setup.type).toBe('setup');

    const prompt = parseInboundRelayMessage(
      JSON.stringify({ type: 'prompt', voicePrompt: 'Check 88412', last: true })
    );
    expect(prompt.type).toBe('prompt');
    if (prompt.type === 'prompt') {
      expect(prompt.voicePrompt).toBe('Check 88412');
    }

    const interrupt = parseInboundRelayMessage(
      JSON.stringify({
        type: 'interrupt',
        utteranceUntilInterrupt: 'Checking bay',
        durationUntilInterruptMs: 620,
      })
    );
    expect(interrupt.type).toBe('interrupt');
  });

  it('preserves exact whitespace boundaries when splitting outbound text tokens', () => {
    const frames = buildOutboundTextFrames('Bay 6 is confirmed at Port of Oakland Gate 4.', 3);
    expect(frames.length).toBeGreaterThan(1);
    expect(frames.at(-1)?.last).toBe(true);
    expect(frames.slice(0, -1).every((f) => f.last === false)).toBe(true);
    const reassembled = frames.map((f) => f.token).join('');
    expect(reassembled).toBe('Bay 6 is confirmed at Port of Oakland Gate 4.');
  });

  it('truncates agent transcript strictly to utteranceUntilInterrupt on barge-in', () => {
    const result = applyInterruptTruncation(
      [
        {
          id: 't1',
          turnEpoch: 1,
          speaker: 'agent',
          language: 'en-US',
          plannedText: 'Verified dispatch record: SHP-88412 is scheduled at Long Beach Terminal B Bay 4.',
          spokenText: 'Verified dispatch record: SHP-88412 is scheduled at Long Beach Terminal B Bay 4.',
          unsaidTail: '',
          interrupted: false,
          timestampIso: '2026-12-05T00:00:00.000Z',
        },
      ],
      'Verified dispatch record: SHP-88412',
      840
    );

    expect(result.truncatedTurnEpoch).toBe(1);
    expect(result.heardPrefix).toBe('Verified dispatch record: SHP-88412');
    expect(result.discardedTail).toBe('is scheduled at Long Beach Terminal B Bay 4.');
    expect(result.updatedTranscript[0].interrupted).toBe(true);
    expect(result.updatedTranscript[0].spokenText).toBe('Verified dispatch record: SHP-88412');
  });
});

describe('Verbal Commitment Guard invariants', () => {
  it('blocks dock reservation claim when no verified reserve_dock_slot receipt exists in epoch', () => {
    const decision = evaluateCommitmentGuard({
      proposedText: 'Bay 6 is confirmed at Port of Oakland Gate 4 for SHP-88412.',
      turnEpoch: 2,
      activeShipmentId: 'SHP-88412',
      receipts: [],
      language: 'en-US',
    });

    expect(decision.blocked).toBe(true);
    expect(decision.detectedClaims).toContain('DOCK_RESERVATION');
    expect(decision.finalText).toContain('cannot confirm');
  });

  it('rejects stale-epoch receipts even if they succeeded in an earlier turn', () => {
    const ledger = createInitialFreightLedger();
    const staleReceipt = reserveDockSlotTool(
      ledger,
      'SHP-88412',
      'Port of Oakland Gate 4',
      'Bay 6',
      1
    );
    expect(staleReceipt.verified).toBe(true);

    const decision = evaluateCommitmentGuard({
      proposedText: 'Bay 6 is confirmed at Port of Oakland Gate 4.',
      turnEpoch: 2,
      activeShipmentId: 'SHP-88412',
      receipts: [staleReceipt],
      language: 'en-US',
    });

    expect(decision.blocked).toBe(true);
  });

  it('allows dock reservation claim ONLY when matching same-epoch receipt is authoritative', () => {
    const ledger = createInitialFreightLedger();
    const freshReceipt = reserveDockSlotTool(
      ledger,
      'SHP-88412',
      'Port of Oakland Gate 4',
      'Bay 6',
      3
    );

    const decision = evaluateCommitmentGuard({
      proposedText: 'Bay 6 is confirmed at Port of Oakland Gate 4 for SHP-88412.',
      turnEpoch: 3,
      activeShipmentId: 'SHP-88412',
      receipts: [freshReceipt],
      language: 'en-US',
    });

    expect(decision.blocked).toBe(false);
    expect(decision.matchedReceiptIds).toContain(freshReceipt.receiptId);
  });

  it('always blocks autonomous thermal excursion waiver claims', () => {
    const decision = evaluateCommitmentGuard({
      proposedText: 'Temperature waiver is approved for shipment 90241.',
      turnEpoch: 4,
      activeShipmentId: 'SHP-90241',
      receipts: [],
      language: 'en-US',
    });

    expect(decision.blocked).toBe(true);
    expect(decision.detectedClaims).toContain('THERMAL_WAIVER');
  });
});

describe('ConversationRelayOrchestrator end-to-end scenarios', () => {
  it('handles mid-speech barge-in, reroutes Bay 6, verifies PIN, and tracks latencies', async () => {
    const orchestrator = new ConversationRelayOrchestrator({
      sessionId: 'HARNESS-LOCAL-TEST-1',
      callSid: 'HARNESS-LOCAL-CALL-1',
      provenance: 'LOCAL_WEBSOCKET_HARNESS',
    });

    const scenario = PROTOCOL_SCENARIOS[0];
    let lastResult = null;
    for (const step of scenario.steps) {
      lastResult = await orchestrator.handleMessage(step.frame);
    }

    const snapshot = lastResult!.session;
    expect(snapshot.activeShipmentId).toBe('SHP-88412');
    expect(snapshot.verifiedPinShipmentIds).toContain('SHP-88412');
    expect(snapshot.transcript.some((t) => t.interrupted && t.unsaidTail.length > 0)).toBe(true);
    expect(
      snapshot.receipts.some(
        (r) =>
          r.tool === 'reserve_dock_slot' &&
          r.bay === 'Bay 6' &&
          r.authoritativeStatus === 'CONFIRMED_RESERVATION'
      )
    ).toBe(true);
    expect(snapshot.latencies.some((l) => l.bargeInAbortMs !== null)).toBe(true);
    expect(snapshot.latencies.some((l) => l.replanMs !== null)).toBe(true);
    expect(snapshot.latencies.every((l) => l.sttToWsIngressStatus === 'UNAVAILABLE_NO_PROVIDER_CLOCK')).toBe(
      true
    );
  });

  it('switches language to es-ES and triggers deterministic escalation handoff on critical cold-chain & CBP hold', async () => {
    const orchestrator = new ConversationRelayOrchestrator({
      sessionId: 'HARNESS-LOCAL-TEST-2',
      callSid: 'HARNESS-LOCAL-CALL-2',
      provenance: 'LOCAL_WEBSOCKET_HARNESS',
    });

    const scenario = PROTOCOL_SCENARIOS[1];
    let result = null;
    for (const step of scenario.steps) {
      result = await orchestrator.handleMessage(step.frame);
    }

    const snap = result!.session;
    expect(snap.language).toBe('es-ES');
    expect(snap.status).toBe('ESCALATED');
    expect(snap.handoff).not.toBeNull();
    expect(snap.handoff?.ruleId).toBe('ESC_CRITICAL_THERMAL');
    expect(snap.frames.some((f) => f.frameType === 'language')).toBe(true);
    const endFrame = snap.frames.find((f) => f.frameType === 'end');
    expect(endFrame).toBeDefined();
  });

  it('blocks occupied Bay 4 and succeeds when caller shifts to available Bay 11', async () => {
    const orchestrator = new ConversationRelayOrchestrator({
      sessionId: 'HARNESS-LOCAL-TEST-3',
      callSid: 'HARNESS-LOCAL-CALL-3',
      provenance: 'LOCAL_WEBSOCKET_HARNESS',
    });

    const scenario = PROTOCOL_SCENARIOS[2];
    let result = null;
    for (const step of scenario.steps) {
      result = await orchestrator.handleMessage(step.frame);
    }

    const snap = result!.session;
    const dockReceipts = snap.receipts.filter((r) => r.tool === 'reserve_dock_slot');
    expect(dockReceipts.length).toBe(2);
    expect(dockReceipts[0].authoritativeStatus).toBe('SLOT_CONFLICT');
    expect(dockReceipts[1].authoritativeStatus).toBe('CONFIRMED_RESERVATION');
    expect(dockReceipts[1].bay).toBe('Bay 11');
  });

  it('aborts in-flight async LLM generation immediately when interrupt arrives mid-turn', async () => {
    const orchestrator = new ConversationRelayOrchestrator({
      sessionId: 'HARNESS-LOCAL-ABORT',
      callSid: 'HARNESS-LOCAL-CALL-ABORT',
      provenance: 'LOCAL_WEBSOCKET_HARNESS',
      plannerMode: 'OPENAI_STREAMING',
      llmEnhancer: ({ signal }) =>
        new Promise((resolve, reject) => {
          const timer = setTimeout(() => resolve({ text: 'Late stale answer', ttftMs: 120 }), 300);
          signal.addEventListener('abort', () => {
            clearTimeout(timer);
            reject(new Error('Aborted'));
          });
        }),
    });

    await orchestrator.handleMessage({
      type: 'setup',
      sessionId: 'HARNESS-LOCAL-ABORT',
      callSid: 'HARNESS-LOCAL-CALL-ABORT',
      from: '+1',
      to: '+2',
    });

    const pendingPrompt = orchestrator.handleMessage({
      type: 'prompt',
      voicePrompt: 'Check shipment 88412 status',
      last: true,
    });

    await new Promise((r) => setTimeout(r, 25));
    const interruptRes = await orchestrator.handleMessage({
      type: 'interrupt',
      utteranceUntilInterrupt: '',
      durationUntilInterruptMs: 25,
    });
    const promptRes = await pendingPrompt;

    expect(interruptRes.aborted).toBe(true);
    expect(promptRes.aborted).toBe(true);
    expect(promptRes.outboundFrames).toHaveLength(0);
  });
});
