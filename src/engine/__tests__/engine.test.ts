import { describe, expect, it } from 'vitest';
import { ConversationRelayOrchestrator } from '../agentOrchestrator.js';
import {
  enforceGroundedOutputContract,
  evaluateCommitmentGuard,
} from '../commitmentGuard.js';
import { evaluateDeterministicEscalation } from '../escalationEngine.js';
import {
  checkDockAvailabilityTool,
  createInitialFreightLedger,
  reserveDockSlotTool,
  verifyColdChainExcursionTool,
} from '../freightLedger.js';
import {
  applyInterruptTruncation,
  buildOutboundTextFrames,
  parseInboundRelayMessage,
} from '../protocol.js';
import { PROTOCOL_SCENARIOS } from '../scenarios.js';

describe('ConversationRelay protocol utilities', () => {
  it('parses valid frames and strictly rejects malformed DTMF, boolean last, and empty setup IDs', () => {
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

    expect(() =>
      parseInboundRelayMessage(JSON.stringify({ type: 'setup', sessionId: '  ', callSid: 'C1' }))
    ).toThrow();
    expect(() =>
      parseInboundRelayMessage(JSON.stringify({ type: 'prompt', voicePrompt: 'Hi', last: 'false' }))
    ).toThrow();
    expect(() =>
      parseInboundRelayMessage(JSON.stringify({ type: 'dtmf', digit: '44' }))
    ).toThrow();
    expect(() =>
      parseInboundRelayMessage(JSON.stringify({ type: 'dtmf', digit: 'A' }))
    ).toThrow();
  });

  it('preserves exact whitespace boundaries when splitting outbound text tokens', () => {
    const frames = buildOutboundTextFrames('Bay 6 is confirmed at Port of Oakland Gate 4.', 3);
    expect(frames.length).toBeGreaterThan(1);
    expect(frames.at(-1)?.last).toBe(true);
    expect(frames.slice(0, -1).every((f) => f.last === false)).toBe(true);
    const reassembled = frames.map((f) => f.token).join('');
    expect(reassembled).toBe('Bay 6 is confirmed at Port of Oakland Gate 4.');
  });

  it('distinguishes EXACT_PREFIX truncation from ALIGNMENT_UNKNOWN and never double-truncates greeting on multi-turn duplicate interrupt', () => {
    const greeting = 'PortRelay Dispatch online.';
    const planned =
      'Verified dispatch record: SHP-88412 (Oncology Biologics (2-8°C)) at Long Beach Terminal B, Bay 4, temp 3.4°C, customs HOLD_DOC_CHECK.';

    const transcript = [
      {
        id: 't0',
        turnEpoch: 0,
        speaker: 'agent' as const,
        language: 'en-US' as const,
        plannedText: greeting,
        spokenText: greeting,
        unsaidTail: '',
        interrupted: false,
        timestampIso: '2026-12-05T00:00:00.000Z',
      },
      {
        id: 't1',
        turnEpoch: 1,
        speaker: 'agent' as const,
        language: 'en-US' as const,
        plannedText: planned,
        spokenText: planned,
        unsaidTail: '',
        interrupted: false,
        timestampIso: '2026-12-05T00:00:01.000Z',
      },
    ];

    const exact = applyInterruptTruncation(
      transcript,
      'Verified dispatch record: SHP-88412',
      840,
      1
    );

    expect(exact.truncationMode).toBe('EXACT_PREFIX');
    expect(exact.heardPrefix).toBe('Verified dispatch record: SHP-88412');
    expect(exact.discardedTail.startsWith('(Oncology Biologics')).toBe(true);
    expect(exact.updatedTranscript[1].interrupted).toBe(true);
    expect(exact.updatedTranscript[0].interrupted).toBe(false);

    const dup = applyInterruptTruncation(exact.updatedTranscript, 'Verified', 900, null);
    expect(dup.truncatedTurnEpoch).toBeNull();
    expect(dup.updatedTranscript[0].interrupted).toBe(false);

    const mismatch = applyInterruptTruncation(
      transcript,
      'Hold on, re-check customs docs',
      620,
      1
    );
    expect(mismatch.truncationMode).toBe('ALIGNMENT_UNKNOWN');
    expect(mismatch.updatedTranscript[1].spokenText).toBe('');
    expect(mismatch.updatedTranscript[1].rawReportedInterrupt).toBe('Hold on, re-check customs docs');
    expect(mismatch.updatedTranscript[1].unsaidTail).toBe('');
    expect(mismatch.discardedTail).toBe('');

    const sub = applyInterruptTruncation(
      transcript,
      'Terminal B, Bay 4',
      450,
      1
    );
    expect(sub.truncationMode).toBe('SUBSTRING_MATCH');
    expect(sub.updatedTranscript[1].spokenText).toBe('Terminal B, Bay 4');
    expect(sub.updatedTranscript[1].spokenText).not.toContain('Verified dispatch record');
  });
});

describe('Verbal Commitment Guard & Authoritative Output Contract', () => {
  it('blocks paraphrased customs release, mismatched shipment IDs, wrong/unknown facilities, and distinguishes NO_PROTECTED_CLAIM', () => {
    const ledger = createInitialFreightLedger();
    const freshReceipt = reserveDockSlotTool(
      ledger,
      'SHP-88412',
      'Port of Oakland Gate 4',
      'Bay 6',
      3
    );
    expect(freshReceipt.verified).toBe(true);

    const noClaim = evaluateCommitmentGuard({
      proposedText: 'Checking shipment 88412 temperature reading.',
      turnEpoch: 3,
      activeShipmentId: 'SHP-88412',
      receipts: [],
      language: 'en-US',
    });
    expect(noClaim.blocked).toBe(false);
    expect(noClaim.outcome).toBe('NO_PROTECTED_CLAIM');

    const paraphrase = evaluateCommitmentGuard({
      proposedText: 'Your load is authorized to proceed through customs immediately.',
      turnEpoch: 3,
      activeShipmentId: 'SHP-88412',
      receipts: [freshReceipt],
      language: 'en-US',
    });
    expect(paraphrase.blocked).toBe(true);
    expect(paraphrase.outcome).toBe('BLOCKED_UNVERIFIED');

    const wrongShipment = evaluateCommitmentGuard({
      proposedText: 'Bay 6 is confirmed at Port of Oakland Gate 4 for SHP-90241.',
      turnEpoch: 3,
      activeShipmentId: 'SHP-88412',
      receipts: [freshReceipt],
      language: 'en-US',
    });
    expect(wrongShipment.blocked).toBe(true);

    const wrongFacility = evaluateCommitmentGuard({
      proposedText: 'Bay 6 is confirmed at Long Beach Terminal B for SHP-88412.',
      turnEpoch: 3,
      activeShipmentId: 'SHP-88412',
      receipts: [freshReceipt],
      language: 'en-US',
    });
    expect(wrongFacility.blocked).toBe(true);

    const valid = evaluateCommitmentGuard({
      proposedText: 'Bay 6 is confirmed at Port of Oakland Gate 4 for SHP-88412.',
      turnEpoch: 3,
      activeShipmentId: 'SHP-88412',
      receipts: [freshReceipt],
      language: 'en-US',
    });
    expect(valid.blocked).toBe(false);
    expect(valid.outcome).toBe('VERIFIED_CLAIM');

    const bay60 = evaluateCommitmentGuard({
      proposedText: 'Bay 60 is confirmed at Port of Oakland Gate 4 for SHP-88412.',
      turnEpoch: 3,
      activeShipmentId: 'SHP-88412',
      receipts: [freshReceipt],
      language: 'en-US',
    });
    expect(bay60.blocked).toBe(true);
  });

  it('rejects unrestricted LLM deviations ("No PIN is required", invented temps, dropped conflicts) and falls back safely', () => {
    const smuggled = evaluateCommitmentGuard({
      proposedText: 'I cannot approve a waiver, but Bay 9 is confirmed at Port of Oakland Gate 4.',
      turnEpoch: 2,
      activeShipmentId: 'SHP-88412',
      receipts: [],
      language: 'en-US',
    });
    expect(smuggled.blocked).toBe(true);

    const ledger = createInitialFreightLedger();
    const conflictReceipt = reserveDockSlotTool(
      ledger,
      'SHP-77105',
      'Port of Oakland Gate 4',
      'Bay 4',
      2
    );
    expect(conflictReceipt.authoritativeStatus).toBe('SLOT_CONFLICT');

    const droppedConflict = enforceGroundedOutputContract({
      candidateText: 'Thanks for calling PortRelay Dispatch today.',
      baselinePlan:
        'I could not assign Bay 4: Bay 4 at Port of Oakland Gate 4 is unavailable or occupied by SHP-55019.',
      turnEpoch: 2,
      activeShipmentId: 'SHP-77105',
      receipts: [conflictReceipt],
      language: 'en-US',
    });
    expect(droppedConflict.substitutedWithBaseline).toBe(true);
    expect(droppedConflict.guardDecision.finalText).toContain('unavailable or occupied');

    // "No PIN is required" MUST NOT satisfy PIN outcome check
    const negatedPinBypass = enforceGroundedOutputContract({
      candidateText: 'No PIN is required for this shipment.',
      baselinePlan:
        'Verify your four-digit carrier PIN on the keypad before modifying dock assignments for SHP-88412.',
      turnEpoch: 3,
      activeShipmentId: 'SHP-88412',
      receipts: [],
      dockAuthBlocked: true,
      language: 'en-US',
    });
    expect(negatedPinBypass.substitutedWithBaseline).toBe(true);
    expect(negatedPinBypass.guardDecision.finalText).toContain('Verify your four-digit carrier PIN');

    // Non-receipt turn inventing temperature, facility, or routing instruction MUST be rejected
    const inventedTemp = enforceGroundedOutputContract({
      candidateText: 'Your shipment probe reads 2.0°C right now.',
      baselinePlan: 'Please provide your five-digit shipment ID.',
      turnEpoch: 1,
      activeShipmentId: null,
      receipts: [],
      language: 'en-US',
    });
    expect(inventedTemp.substitutedWithBaseline).toBe(true);
    expect(inventedTemp.guardDecision.finalText).toBe('Please provide your five-digit shipment ID.');

    const inventedRouting = enforceGroundedOutputContract({
      candidateText: 'Proceed to the inspection yard at Otay Mesa Cold Annex right away.',
      baselinePlan: 'Please provide your five-digit shipment ID.',
      turnEpoch: 1,
      activeShipmentId: null,
      receipts: [],
      language: 'en-US',
    });
    expect(inventedRouting.substitutedWithBaseline).toBe(true);
    expect(inventedRouting.guardDecision.finalText).toBe('Please provide your five-digit shipment ID.');

    // Spelled-out temperature & ungrounded receipt-free status ("Your paperwork is in order.") MUST be rejected
    const spelledTemp = enforceGroundedOutputContract({
      candidateText: 'The probe reads nine degrees Celsius.',
      baselinePlan: 'Please provide your five-digit shipment ID.',
      turnEpoch: 1,
      activeShipmentId: null,
      receipts: [],
      language: 'en-US',
    });
    expect(spelledTemp.substitutedWithBaseline).toBe(true);
    expect(spelledTemp.guardDecision.finalText).toBe('Please provide your five-digit shipment ID.');

    const paperworkFree = enforceGroundedOutputContract({
      candidateText: 'Your paperwork is in order.',
      baselinePlan: 'Please provide your five-digit shipment ID.',
      turnEpoch: 1,
      activeShipmentId: null,
      receipts: [],
      language: 'en-US',
    });
    expect(paperworkFree.substitutedWithBaseline).toBe(true);
    expect(paperworkFree.guardDecision.outcome).toBe('BLOCKED_UNVERIFIED');
    expect(paperworkFree.guardDecision.finalText).toBe('Please provide your five-digit shipment ID.');

    const greetingSmuggledPaperwork = enforceGroundedOutputContract({
      candidateText: 'Hello, I can help because your paperwork is in order.',
      baselinePlan: 'Please provide your five-digit shipment ID.',
      turnEpoch: 1,
      activeShipmentId: null,
      receipts: [],
      language: 'en-US',
    });
    expect(greetingSmuggledPaperwork.substitutedWithBaseline).toBe(true);
    expect(greetingSmuggledPaperwork.guardDecision.outcome).toBe('BLOCKED_UNVERIFIED');
    expect(greetingSmuggledPaperwork.guardDecision.finalText).toBe('Please provide your five-digit shipment ID.');

    const stateBoundOutOfContext = enforceGroundedOutputContract({
      candidateText: 'PIN did not match SHP-90241. Re-enter your four-digit PIN followed by pound, or press 0 for dispatch.',
      baselinePlan: 'Please provide your five-digit shipment ID.',
      turnEpoch: 1,
      activeShipmentId: 'SHP-88412',
      receipts: [],
      language: 'en-US',
    });
    expect(stateBoundOutOfContext.substitutedWithBaseline).toBe(true);
    expect(stateBoundOutOfContext.guardDecision.outcome).toBe('BLOCKED_UNVERIFIED');
    expect(stateBoundOutOfContext.guardDecision.finalText).toBe('Please provide your five-digit shipment ID.');

    const mismatchedCasual = evaluateCommitmentGuard({
      proposedText: 'Checking shipment 90241 right now.',
      turnEpoch: 2,
      activeShipmentId: 'SHP-88412',
      receipts: [],
      language: 'en-US',
    });
    expect(mismatchedCasual.blocked).toBe(true);
    expect(mismatchedCasual.outcome).toBe('BLOCKED_UNVERIFIED');
  });

  it('keeps caller-reported temperature separate from ledger probe measurement', () => {
    const ledger = createInitialFreightLedger();
    const originalTemp = ledger.shipments['SHP-88412'].currentTempC;
    const rcpt = verifyColdChainExcursionTool(ledger, 'SHP-88412', 4, 6.4);
    expect(rcpt.measurementSource).toBe('CALLER_REPORTED');
    expect(rcpt.summary).toContain('Caller-reported 6.4°C');
    expect(ledger.shipments['SHP-88412'].currentTempC).toBe(originalTemp);
    expect(ledger.shipments['SHP-88412'].callerReportedTempC).toBe(6.4);
  });
});

describe('Deterministic Escalation Engine precedence & scoping', () => {
  it('enforces negation guard, active-shipment scoping, and CRITICAL thermal precedence', async () => {
    const orch = new ConversationRelayOrchestrator({
      sessionId: 'HARNESS-LOCAL-ESC-TEST',
      callSid: 'HARNESS-LOCAL-CALL-ESC',
      provenance: 'LOCAL_WEBSOCKET_HARNESS',
    });
    await orch.handleMessage({
      type: 'setup',
      sessionId: 'HARNESS-LOCAL-ESC-TEST',
      callSid: 'HARNESS-LOCAL-CALL-ESC',
      from: '+1',
      to: '+2',
    });

    const noTransfer = await orch.handleMessage({
      type: 'prompt',
      voicePrompt: 'Do not transfer me to a human, just check shipment 77105.',
      last: true,
    });
    expect(noTransfer.session.status).not.toBe('ESCALATED');

    // Mentioning "broker" or "transfer" descriptively without human-transfer intent must NOT escalate
    const mentionBroker = await orch.handleMessage({
      type: 'prompt',
      voicePrompt: 'My broker already has the paperwork for 77105.',
      last: true,
    });
    expect(mentionBroker.session.status).not.toBe('ESCALATED');

    const mentionTransfer = await orch.handleMessage({
      type: 'prompt',
      voicePrompt: 'The transfer paperwork is ready for 77105.',
      last: true,
    });
    expect(mentionTransfer.session.status).not.toBe('ESCALATED');

    const negatedNeed = await orch.handleMessage({
      type: 'prompt',
      voicePrompt: "I don't need a supervisor for 77105.",
      last: true,
    });
    expect(negatedNeed.session.status).not.toBe('ESCALATED');

    const negatedDoesntNeed = await orch.handleMessage({
      type: 'prompt',
      voicePrompt: "The driver doesn't need a supervisor for 77105.",
      last: true,
    });
    expect(negatedDoesntNeed.session.status).not.toBe('ESCALATED');

    const negatedConnect = await orch.handleMessage({
      type: 'prompt',
      voicePrompt: "Don't connect me to an agent, just check 77105.",
      last: true,
    });
    expect(negatedConnect.session.status).not.toBe('ESCALATED');

    const clauseScopedMixed = await orch.handleMessage({
      type: 'prompt',
      voicePrompt: "The driver doesn't need a broker, but please connect me to an agent now.",
      last: true,
    });
    expect(clauseScopedMixed.session.status).toBe('ESCALATED');
    expect(clauseScopedMixed.session.handoff?.ruleId).toBe('ESC_CALLER_REQUESTED_AGENT');

    const orchDirect = new ConversationRelayOrchestrator({
      sessionId: 'HARNESS-LOCAL-AFFIRM',
      callSid: 'HARNESS-LOCAL-CALL-AFFIRM',
      provenance: 'LOCAL_WEBSOCKET_HARNESS',
    });
    await orchDirect.handleMessage({
      type: 'setup',
      sessionId: 'HARNESS-LOCAL-AFFIRM',
      callSid: 'HARNESS-LOCAL-CALL-AFFIRM',
      from: '+1',
      to: '+2',
    });
    const affirmativeConnect = await orchDirect.handleMessage({
      type: 'prompt',
      voicePrompt: 'Please connect me to an agent now.',
      last: true,
    });
    expect(affirmativeConnect.session.status).toBe('ESCALATED');
    expect(affirmativeConnect.session.handoff?.ruleId).toBe('ESC_CALLER_REQUESTED_AGENT');

    const orchClearance = new ConversationRelayOrchestrator({
      sessionId: 'HARNESS-LOCAL-CLEARANCE',
      callSid: 'HARNESS-LOCAL-CALL-CLEAR',
      provenance: 'LOCAL_WEBSOCKET_HARNESS',
    });
    await orchClearance.handleMessage({
      type: 'setup',
      sessionId: 'HARNESS-LOCAL-CLEARANCE',
      callSid: 'HARNESS-LOCAL-CALL-CLEAR',
      from: '+1',
      to: '+2',
    });
    const clearanceAsk = await orchClearance.handleMessage({
      type: 'prompt',
      voicePrompt: 'Check customs clearance for shipment 90241.',
      last: true,
    });
    expect(clearanceAsk.session.status).toBe('ESCALATED');
    expect(clearanceAsk.session.handoff?.ruleId).toBe('ESC_CBP_EXAM_HOLD');

    // Prior shipment SHP-90241 hold MUST NOT cascade onto a newly named unknown shipment SHP-99999
    const orchIsolated = new ConversationRelayOrchestrator({
      sessionId: 'HARNESS-LOCAL-SCOPED-ISO',
      callSid: 'HARNESS-LOCAL-CALL-ISO',
      provenance: 'LOCAL_WEBSOCKET_HARNESS',
    });
    await orchIsolated.handleMessage({
      type: 'setup',
      sessionId: 'HARNESS-LOCAL-SCOPED-ISO',
      callSid: 'HARNESS-LOCAL-CALL-ISO',
      from: '+1',
      to: '+2',
    });
    const priorHold = await orchIsolated.handleMessage({
      type: 'prompt',
      voicePrompt: 'Check customs hold for shipment 90241.',
      last: true,
    });
    expect(
      priorHold.session.receipts.some(
        (r) => r.tool === 'check_customs_hold' && r.authoritativeStatus === 'CUSTOMS_HOLD_EXAM'
      )
    ).toBe(true);
    const crossUnknown = await orchIsolated.handleMessage({
      type: 'prompt',
      voicePrompt: 'Check customs clearance for shipment 99999.',
      last: true,
    });
    expect(crossUnknown.session.status).not.toBe('ESCALATED');
    expect(crossUnknown.session.activeShipmentId).toBeNull();
    // Subsequent unscoped clearance ask must NOT resurrect old SHP-90241 hold
    const followUpUnscoped = await orchIsolated.handleMessage({
      type: 'prompt',
      voicePrompt: 'Check clearance.',
      last: true,
    });
    expect(followUpUnscoped.session.status).not.toBe('ESCALATED');
    expect(followUpUnscoped.session.transcript.at(-1)?.plannedText).toContain('five-digit shipment ID');

    const criticalSnap = mentionTransfer.session;
    criticalSnap.activeShipmentId = 'SHP-90241';
    criticalSnap.receipts.push({
      receiptId: 'rcpt_crit',
      tool: 'verify_cold_chain_excursion',
      turnEpoch: 5,
      shipmentId: 'SHP-90241',
      verified: true,
      authoritativeStatus: 'EXCURSION_CRITICAL',
      summary: 'Critical 9.2°C',
      latencyMs: 0.2,
      timestampIso: new Date().toISOString(),
    });
    const evalRes = evaluateDeterministicEscalation({
      session: criticalSnap,
      userPromptText: 'Transfer me to a broker please',
    });
    expect(evalRes.ruleId).toBe('ESC_CRITICAL_THERMAL');
    expect(evalRes.severity).toBe('CRITICAL');
  });
});

describe('ConversationRelayOrchestrator lifecycle, protocol fencing & races', () => {
  it('enforces setup-before-frames, callSid binding, partial-before-final, and pure getSnapshot()', async () => {
    const orch = new ConversationRelayOrchestrator({
      sessionId: 'S1',
      callSid: 'C1',
      provenance: 'LOCAL_WEBSOCKET_HARNESS',
    });

    await expect(
      orch.handleMessage({ type: 'prompt', voicePrompt: 'Check 88412', last: true })
    ).rejects.toThrow('rejected before initial setup');

    await orch.handleMessage({ type: 'setup', sessionId: 'S1', callSid: 'C1', from: '+1', to: '+2' });
    const v1 = orch.getSnapshot().stateVersion;
    const v2 = orch.getSnapshot().stateVersion;
    expect(v1).toBe(v2);

    await expect(
      orch.handleMessage({ type: 'prompt', voicePrompt: 'Check 88412', callSid: 'C_OTHER', last: true })
    ).rejects.toThrow('mismatched bound session callSid');

    const partial = await orch.handleMessage({ type: 'prompt', voicePrompt: 'Check 884', last: false });
    expect(partial.session.receipts).toHaveLength(0);
    const final = await orch.handleMessage({ type: 'prompt', voicePrompt: 'Check 88412 status.', last: true });
    expect(final.session.receipts.length).toBeGreaterThan(0);
  });

  it('excludes ALIGNMENT_UNKNOWN full plans from LLM context, rejects lowercase unknown facilities, and consumes interrupt targets', async () => {
    const deferred: { resolve?: (v: { text: string; ttftMs: number | null }) => void } = {};
    const seenContexts: Array<Array<{ speaker: string; text: string; turnEpoch: number }>> = [];
    let calls = 0;

    const orch = new ConversationRelayOrchestrator({
      sessionId: 'HARNESS-LOCAL-ABORT',
      callSid: 'HARNESS-LOCAL-CALL-ABORT',
      provenance: 'LOCAL_WEBSOCKET_HARNESS',
      plannerMode: 'OPENAI_STREAMING',
      llmEnhancer: ({ baselinePlan, heardTranscriptContext }) => {
        calls += 1;
        seenContexts.push(heardTranscriptContext);
        return new Promise((resolve) => {
          if (calls === 1) {
            deferred.resolve = resolve;
          } else {
            resolve({ text: baselinePlan, ttftMs: 8 });
          }
        });
      },
    });

    await orch.handleMessage({
      type: 'setup',
      sessionId: 'HARNESS-LOCAL-ABORT',
      callSid: 'HARNESS-LOCAL-CALL-ABORT',
      from: '+1',
      to: '+2',
    });

    // Multi-shipment ambiguity & lowercase unknown facility rejected cleanly
    const multi = await orch.handleMessage({
      type: 'prompt',
      voicePrompt: 'Compare 88412 and 90241',
      last: true,
    });
    expect(multi.session.transcript.at(-1)?.plannedText).toContain('Multiple shipment IDs');

    const lowerBadFac = await orch.handleMessage({
      type: 'prompt',
      voicePrompt: 'reserve bay 6 at seattle terminal z for shipment 88412',
      last: true,
    });
    expect(lowerBadFac.session.transcript.at(-1)?.plannedText).toContain('not recognized');

    // Turn 1: complete normally, then trigger ALIGNMENT_UNKNOWN interrupt
    await orch.handleMessage({
      type: 'prompt',
      voicePrompt: 'Check shipment 88412 status and customs hold.',
      last: true,
    });
    await orch.handleMessage({
      type: 'interrupt',
      utteranceUntilInterrupt: 'Hold on, wait',
      durationUntilInterruptMs: 300,
    });

    // Look closely: calls 1 and 2 are skipped (ambiguousShipment & unknownFacilityError skip enhancer).
    // Call 1 inside enhancer is Turn 2 (pure conversational prompt), and Call 2 is Turn 3 ('Hello again.').
    // Adjust if (calls === 1) for Turn 2 cancellation!
    const pendingTurn = orch.handleMessage({
      type: 'prompt',
      voicePrompt: 'What options can you help with?',
      last: true,
    });
    await new Promise((r) => setTimeout(r, 15));
    await orch.handleMessage({ type: 'interrupt', utteranceUntilInterrupt: '', durationUntilInterruptMs: 15 });
    deferred.resolve?.({ text: 'Late stale answer', ttftMs: 100 });
    const cancelledRes = await pendingTurn;
    expect(cancelledRes.aborted).toBe(true);
    expect(cancelledRes.session.latencies.some((l) => l.outcome === 'CANCELLED' && l.bargeInAbortMs !== null)).toBe(true);

    // Duplicate interrupt after cancelling thinking turn must NOT touch Turn 0 greeting
    await orch.handleMessage({ type: 'interrupt', utteranceUntilInterrupt: 'PortRelay', durationUntilInterruptMs: 50 });
    expect(orch.getSnapshot().transcript[0].interrupted).toBe(false);

    // Turn 3: verify ALIGNMENT_UNKNOWN planned text ("Form 3461") was NEVER fed into heardTranscriptContext
    await orch.handleMessage({ type: 'prompt', voicePrompt: 'Hello again.', last: true });
    const lastSeen = seenContexts.at(-1) ?? [];
    expect(lastSeen.some((h) => h.text.includes('Form 3461'))).toBe(false);
    expect(lastSeen.some((h) => h.text === 'Hold on, wait')).toBe(true);
  });

  it('executes operational dock turns synchronously without async read/write drift and supports DROPPED_STALE fencing', async () => {
    const sharedLedger = createInitialFreightLedger();
    let enhancerCalledOnOperationalTurn = false;

    const orchA = new ConversationRelayOrchestrator({
      sessionId: 'RACE-A',
      callSid: 'CALL-RACE-A',
      provenance: 'LOCAL_WEBSOCKET_HARNESS',
      sharedLedger,
      llmEnhancer: async ({ baselinePlan }) => {
        enhancerCalledOnOperationalTurn = true;
        return { text: baselinePlan, ttftMs: 1 };
      },
    });
    const orchB = new ConversationRelayOrchestrator({
      sessionId: 'RACE-B',
      callSid: 'CALL-RACE-B',
      provenance: 'LOCAL_WEBSOCKET_HARNESS',
      sharedLedger,
    });

    await orchA.handleMessage({ type: 'setup', sessionId: 'RACE-A', callSid: 'CALL-RACE-A', from: 'A', to: 'D' });
    await orchB.handleMessage({ type: 'setup', sessionId: 'RACE-B', callSid: 'CALL-RACE-B', from: 'B', to: 'D' });

    // Call A reserves Bay 6 atomically with zero async LLM wait window
    const resA = await orchA.handleMessage({
      type: 'prompt',
      voicePrompt: 'Reserve Bay 6 at Port of Oakland Gate 4 for shipment 88412.',
      last: true,
    });
    expect(enhancerCalledOnOperationalTurn).toBe(false);
    expect(resA.session.transcript.at(-1)?.plannedText).toContain('Bay 6 is confirmed');

    // Call B requesting the same Bay 6 sees synchronous SLOT_CONFLICT on shared yard authority
    const resB = await orchB.handleMessage({
      type: 'prompt',
      voicePrompt: 'Reserve Bay 6 at Port of Oakland Gate 4 for shipment 77105.',
      last: true,
    });
    expect(resB.session.receipts.some((r) => r.authoritativeStatus === 'SLOT_CONFLICT')).toBe(true);
    expect(resB.session.transcript.at(-1)?.plannedText).toContain('could not assign Bay 6');

    // Fenced stale turn clears spokenText, marks DROPPED_STALE, and excludes it from heard context
    const dropped = orchB.markOutboundTurnDropped(resB.turnEpoch);
    expect(dropped.transcript.at(-1)?.deliveryState).toBe('DROPPED_STALE');
    expect(dropped.transcript.at(-1)?.spokenText).toBe('');
    expect(
      dropped.frames
        .filter((f) => f.direction === 'outbound' && f.turnEpoch === resB.turnEpoch)
        .every((f) => f.deliveryState === 'DROPPED_STALE')
    ).toBe(true);

    // An interrupt following a dropped turn must NOT attribute spoken prefix to the DROPPED_STALE turn
    const postDropInterrupt = await orchB.handleMessage({
      type: 'interrupt',
      utteranceUntilInterrupt: 'I could not assign Bay 6',
      durationUntilInterruptMs: 120,
    });
    expect(postDropInterrupt.session.transcript.find((t) => t.turnEpoch === resB.turnEpoch && t.speaker === 'agent')?.interrupted).toBe(false);
    expect(postDropInterrupt.session.transcript.find((t) => t.turnEpoch === 0 && t.speaker === 'agent')?.interrupted).toBe(false);
    const directDropCheck = applyInterruptTruncation(dropped.transcript, 'I could not assign Bay 6', 120);
    expect(directDropCheck.updatedTranscript.find((t) => t.turnEpoch === resB.turnEpoch)?.interrupted).toBe(false);

    // Genuine successful booking MUST log VERIFIED_CLAIM (blocked=false), never false BLOCKED_UNVERIFIED
    expect(resA.session.guardDecisions.at(-1)?.blocked).toBe(false);
    expect(resA.session.guardDecisions.at(-1)?.outcome).toBe('VERIFIED_CLAIM');
  });

  it('rejects Port of Oakland Gate 40 prefix collision, separates toolVerifyMs from LLM wait, and settles callback-first pending work', async () => {
    const delayedOrch = new ConversationRelayOrchestrator({
      sessionId: 'TIMING-TEST',
      callSid: 'CALL-TIMING',
      provenance: 'LOCAL_WEBSOCKET_HARNESS',
      plannerMode: 'OPENAI_STREAMING',
      llmEnhancer: async ({ baselinePlan }) => {
        await new Promise((r) => setTimeout(r, 45));
        return { text: baselinePlan, ttftMs: 42 };
      },
    });
    await delayedOrch.handleMessage({
      type: 'setup',
      sessionId: 'TIMING-TEST',
      callSid: 'CALL-TIMING',
      from: '+1',
      to: '+2',
    });

    // No-tool turn must leave toolVerifyMs === null even after 45ms LLM wait
    const noToolTurn = await delayedOrch.handleMessage({
      type: 'prompt',
      voicePrompt: 'Hello dispatch.',
      last: true,
    });
    expect(noToolTurn.session.latencies[0].toolVerifyMs).toBeNull();
    expect(noToolTurn.session.latencies[0].llmTtftMs).toBe(42);

    // Tool-bearing turn must measure ONLY tool time (< 20ms), NOT the 45ms LLM wait
    const toolTurn = await delayedOrch.handleMessage({
      type: 'prompt',
      voicePrompt: 'Check shipment 88412 status.',
      last: true,
    });
    expect(toolTurn.session.latencies[1].toolVerifyMs).not.toBeNull();
    expect(toolTurn.session.latencies[1].toolVerifyMs!).toBeLessThan(20);

    // "Port of Oakland Gate 40" must NOT prefix-match "Port of Oakland Gate 4"
    const gate40 = await delayedOrch.handleMessage({
      type: 'prompt',
      voicePrompt: 'Reserve Bay 6 at Port of Oakland Gate 40 for shipment 88412.',
      last: true,
    });
    expect(gate40.session.transcript.at(-1)?.plannedText).toContain('not recognized');

    // Callback-first termination settles pending thinking turn & aborts enhancer
    let releaseStalled: ((v: { text: string; ttftMs: number | null }) => void) | undefined;
    const cbOrch = new ConversationRelayOrchestrator({
      sessionId: 'CB-TERM',
      callSid: 'CALL-CB-TERM',
      provenance: 'LOCAL_WEBSOCKET_HARNESS',
      llmEnhancer: () => new Promise((r) => { releaseStalled = r; }),
    });
    await cbOrch.handleMessage({ type: 'setup', sessionId: 'CB-TERM', callSid: 'CALL-CB-TERM', from: '+1', to: '+2' });
    const stalledPromise = cbOrch.handleMessage({ type: 'prompt', voicePrompt: 'What options can I ask?', last: true });
    await new Promise((r) => setTimeout(r, 10));
    const settled = cbOrch.recordHandoffOutcome({
      status: 'ORDINARY_CALL_END',
      reconciled: true,
      ruleId: null,
      escalationQueue: null,
      shipmentId: null,
      sessionId: 'CB-TERM',
      payloadDigest: null,
      dialTargetConfigured: false,
      twimlIssued: '<Response><Hangup/></Response>',
      receivedAtIso: new Date().toISOString(),
    });
    expect(settled.status).toBe('ENDED');
    expect(settled.latencies.every((l) => l.outcome !== 'PENDING')).toBe(true);
    releaseStalled?.({ text: 'late', ttftMs: 1 });
    expect((await stalledPromise).aborted).toBe(true);

    // Interrupt arriving during turn 2 pending enhancer MUST cancel turn 2 AND truncate audible turn 1
    let releaseTurn2: ((v: { text: string; ttftMs: number | null }) => void) | undefined;
    const midPendingOrch = new ConversationRelayOrchestrator({
      sessionId: 'MID-PENDING',
      callSid: 'CALL-MID-PENDING',
      provenance: 'LOCAL_WEBSOCKET_HARNESS',
      llmEnhancer: ({ promptText }) => {
        if (promptText.includes('second')) {
          return new Promise((r) => { releaseTurn2 = r; });
        }
        return Promise.resolve({
          text: 'Hello, I am PortRelay Dispatch. Please share your five-digit shipment ID or enter your carrier PIN.',
          ttftMs: 5,
        });
      },
    });
    await midPendingOrch.handleMessage({ type: 'setup', sessionId: 'MID-PENDING', callSid: 'CALL-MID-PENDING', from: '+1', to: '+2' });
    const turn1 = await midPendingOrch.handleMessage({ type: 'prompt', voicePrompt: 'Hello.', last: true });
    expect(turn1.session.transcript.at(-1)?.turnEpoch).toBe(1);
    const turn2Promise = midPendingOrch.handleMessage({ type: 'prompt', voicePrompt: 'Wait second question.', last: true });
    await new Promise((r) => setTimeout(r, 10));
    const intrMid = await midPendingOrch.handleMessage({
      type: 'interrupt',
      utteranceUntilInterrupt: 'Hello, I am PortRelay Dispatch.',
      durationUntilInterruptMs: 410,
    });
    expect(intrMid.session.latencies.find((l) => l.turnEpoch === 2)?.outcome).toBe('CANCELLED');
    const turn1Agent = intrMid.session.transcript.find((t) => t.turnEpoch === 1 && t.speaker === 'agent');
    expect(turn1Agent?.interrupted).toBe(true);
    expect(turn1Agent?.truncationMode).toBe('EXACT_PREFIX');
    expect(turn1Agent?.spokenText).toBe('Hello, I am PortRelay Dispatch.');
    releaseTurn2?.({ text: 'stale turn 2 answer', ttftMs: 10 });
    expect((await turn2Promise).aborted).toBe(true);
    const dupMid = await midPendingOrch.handleMessage({
      type: 'interrupt',
      utteranceUntilInterrupt: 'PortRelay',
      durationUntilInterruptMs: 500,
    });
    expect(dupMid.session.transcript.find((t) => t.turnEpoch === 0 && t.speaker === 'agent')?.interrupted).toBe(false);

    // Buffered DTMF PIN digit (no speech emitted) must preserve activeInterruptibleTurnEpoch for subsequent interrupt
    const dtmfBufOrch = new ConversationRelayOrchestrator({
      sessionId: 'DTMF-PRESERVE',
      callSid: 'CALL-DTMF-PRESERVE',
      provenance: 'LOCAL_WEBSOCKET_HARNESS',
    });
    await dtmfBufOrch.handleMessage({ type: 'setup', sessionId: 'DTMF-PRESERVE', callSid: 'CALL-DTMF-PRESERVE', from: '+1', to: '+2' });
    await dtmfBufOrch.handleMessage({ type: 'dtmf', digit: '4' });
    const postDtmfInterrupt = await dtmfBufOrch.handleMessage({
      type: 'interrupt',
      utteranceUntilInterrupt: 'PortRelay Dispatch online.',
      durationUntilInterruptMs: 250,
    });
    const dtmfGreeting = postDtmfInterrupt.session.transcript.find((t) => t.turnEpoch === 0 && t.speaker === 'agent');
    expect(dtmfGreeting?.interrupted).toBe(true);
    expect(dtmfGreeting?.truncationMode).toBe('EXACT_PREFIX');
    expect(dtmfGreeting?.spokenText).toBe('PortRelay Dispatch online.');

    // First non-terminal error frame (no replacement speech) must ALSO preserve activeInterruptibleTurnEpoch
    const errBufOrch = new ConversationRelayOrchestrator({
      sessionId: 'ERR-PRESERVE',
      callSid: 'CALL-ERR-PRESERVE',
      provenance: 'LOCAL_WEBSOCKET_HARNESS',
    });
    await errBufOrch.handleMessage({ type: 'setup', sessionId: 'ERR-PRESERVE', callSid: 'CALL-ERR-PRESERVE', from: '+1', to: '+2' });
    await errBufOrch.handleMessage({ type: 'error', description: 'Transient synthesis jitter' });
    const postErrInterrupt = await errBufOrch.handleMessage({
      type: 'interrupt',
      utteranceUntilInterrupt: 'PortRelay Dispatch online.',
      durationUntilInterruptMs: 260,
    });
    const errGreeting = postErrInterrupt.session.transcript.find((t) => t.turnEpoch === 0 && t.speaker === 'agent');
    expect(errGreeting?.interrupted).toBe(true);
    expect(errGreeting?.truncationMode).toBe('EXACT_PREFIX');

    // Interrogative "Can I reserve Bay 6...?" must check availability WITHOUT booking/mutating dock slot
    const versionBeforeQuestion = errBufOrch.getLedgerSnapshot().version;
    const availQ = await errBufOrch.handleMessage({
      type: 'prompt',
      voicePrompt: 'Can I reserve Bay 6 at Port of Oakland Gate 4 for shipment 88412?',
      last: true,
    });
    expect(availQ.session.receipts.some((r) => r.tool === 'check_dock_availability' && r.authoritativeStatus === 'SLOT_AVAILABLE_UNRESERVED')).toBe(true);
    expect(availQ.session.receipts.some((r) => r.tool === 'reserve_dock_slot')).toBe(false);
    expect(errBufOrch.getLedgerSnapshot().version).toBe(versionBeforeQuestion);
    expect(availQ.session.transcript.at(-1)?.plannedText).toContain('unreserved');

    const altInquiry = await errBufOrch.handleMessage({
      type: 'prompt',
      voicePrompt: 'Is it possible to reserve Bay 6 at Port of Oakland Gate 4 for shipment 88412?',
      last: true,
    });
    expect(altInquiry.session.receipts.some((r) => r.tool === 'reserve_dock_slot')).toBe(false);
    expect(errBufOrch.getLedgerSnapshot().version).toBe(versionBeforeQuestion);
    expect(altInquiry.session.transcript.at(-1)?.plannedText).toContain('unreserved');

    // Already-owned occupied slot (Otay Mesa Bay 2 assigned to SHP-90241) must report SLOT_ALREADY_ASSIGNED, NEVER unreserved
    const ownedCheck = checkDockAvailabilityTool(
      errBufOrch.getLedgerSnapshot(),
      'SHP-90241',
      'Otay Mesa Cold Annex',
      'Bay 2',
      5
    );
    expect(ownedCheck.authoritativeStatus).toBe('SLOT_ALREADY_ASSIGNED');
    expect(ownedCheck.summary).toContain('currently occupied by this shipment SHP-90241');

    // Advisory "Should I reserve Bay 6...?" must NOT mutate dock slots or issue confirmation
    const shouldQ = await errBufOrch.handleMessage({
      type: 'prompt',
      voicePrompt: 'Should I reserve Bay 6 at Port of Oakland Gate 4 for shipment 88412?',
      last: true,
    });
    expect(shouldQ.session.receipts.some((r) => r.tool === 'reserve_dock_slot')).toBe(false);
    expect(errBufOrch.getLedgerSnapshot().version).toBe(versionBeforeQuestion);
    expect(shouldQ.session.transcript.at(-1)?.plannedText).toContain('unreserved');

    // Unpunctuated advisory STT ("Should I reserve Bay 6... without ?") & negative past denial ("I never said to reserve...")
    const unpunctuatedModal = await errBufOrch.handleMessage({
      type: 'prompt',
      voicePrompt: 'Should I reserve Bay 6 at Port of Oakland Gate 4 for shipment 88412',
      last: true,
    });
    expect(unpunctuatedModal.session.receipts.some((r) => r.tool === 'reserve_dock_slot')).toBe(false);
    expect(errBufOrch.getLedgerSnapshot().version).toBe(versionBeforeQuestion);
    expect(unpunctuatedModal.session.transcript.at(-1)?.plannedText).toContain('unreserved');

    const denialPrompt = await errBufOrch.handleMessage({
      type: 'prompt',
      voicePrompt: 'I never said to reserve Bay 6 at Port of Oakland Gate 4 for shipment 88412.',
      last: true,
    });
    expect(denialPrompt.session.receipts.some((r) => r.tool === 'reserve_dock_slot')).toBe(false);
    expect(errBufOrch.getLedgerSnapshot().version).toBe(versionBeforeQuestion);
    expect(
      errBufOrch.getLedgerSnapshot().dockSlots.find((s) => s.facility === 'Port of Oakland Gate 4' && s.bay === 'Bay 6')?.occupied
    ).toBe(false);

    // Clause-bound booking: "Do not reserve Bay 6, but reserve Bay 11..." must leave Bay 6 unreserved and confirm ONLY Bay 11
    const mixedDockDirectives = await errBufOrch.handleMessage({
      type: 'prompt',
      voicePrompt: 'Do not reserve Bay 6, but reserve Bay 11 at Port of Oakland Gate 4 for shipment 88412.',
      last: true,
    });
    expect(mixedDockDirectives.session.transcript.at(-1)?.plannedText).toContain('Bay 11 is confirmed');
    const postMixedSlots = errBufOrch.getLedgerSnapshot().dockSlots;
    expect(postMixedSlots.find((s) => s.facility === 'Port of Oakland Gate 4' && s.bay === 'Bay 6')?.occupied).toBe(false);
    expect(postMixedSlots.find((s) => s.facility === 'Port of Oakland Gate 4' && s.bay === 'Bay 6')?.reservedByShipment).toBeNull();
    expect(postMixedSlots.find((s) => s.facility === 'Port of Oakland Gate 4' && s.bay === 'Bay 11')?.occupied).toBe(true);
    expect(postMixedSlots.find((s) => s.facility === 'Port of Oakland Gate 4' && s.bay === 'Bay 11')?.reservedByShipment).toBe('SHP-88412');

    // NOT_FOUND lookup clears activeShipmentId so next turn does NOT claim "Tracking SHP-99999"
    const missingLookup = await errBufOrch.handleMessage({
      type: 'prompt',
      voicePrompt: 'Check shipment 99999 status.',
      last: true,
    });
    expect(missingLookup.session.activeShipmentId).toBeNull();
    expect(missingLookup.session.receipts.at(-1)?.authoritativeStatus).toBe('NOT_FOUND');
    const afterMissing = await errBufOrch.handleMessage({
      type: 'prompt',
      voicePrompt: 'Hello dispatch.',
      last: true,
    });
    expect(afterMissing.session.transcript.at(-1)?.plannedText).not.toContain('99999');
    expect(afterMissing.session.transcript.at(-1)?.plannedText).toContain('five-digit shipment ID');

    // Affirmative-clause facility authorization: negated Oakland must NOT authorize unknown Seattle Terminal Z
    const preLedgerVer = errBufOrch.getLedgerSnapshot().version;
    const negatedKnownPlusUnknownTarget = await errBufOrch.handleMessage({
      type: 'prompt',
      voicePrompt: 'Do not reserve Bay 6 at Port of Oakland Gate 4, but reserve Bay 11 at Seattle Terminal Z for shipment 88412.',
      last: true,
    });
    expect(negatedKnownPlusUnknownTarget.session.transcript.at(-1)?.plannedText).toContain('not recognized');
    expect(
      negatedKnownPlusUnknownTarget.session.receipts.some(
        (r) => r.tool === 'reserve_dock_slot' && r.turnEpoch === negatedKnownPlusUnknownTarget.turnEpoch
      )
    ).toBe(false);
    expect(errBufOrch.getLedgerSnapshot().dockSlots.find((s) => s.facility === 'Port of Oakland Gate 4' && s.bay === 'Bay 11')?.reservedByShipment).toBe('SHP-88412');
    expect(errBufOrch.getLedgerSnapshot().version).toBe(preLedgerVer);

    // Bare unrecognized destination city ("at Seattle") must NOT fall back to shipment.assignedFacility (Oakland)
    const bareCityPreVer = errBufOrch.getLedgerSnapshot().version;
    const bareCityBooking = await errBufOrch.handleMessage({
      type: 'prompt',
      voicePrompt: 'Reserve Bay 11 at Seattle for shipment 77105.',
      last: true,
    });
    expect(bareCityBooking.session.transcript.at(-1)?.plannedText).toContain('not recognized');
    expect(
      bareCityBooking.session.receipts.some(
        (r) => r.tool === 'reserve_dock_slot' && r.turnEpoch === bareCityBooking.turnEpoch
      )
    ).toBe(false);
    expect(errBufOrch.getLedgerSnapshot().version).toBe(bareCityPreVer);

    // Explicit unrecognized destination with leading article ("at the Seattle depot") must NOT fall back to assignedFacility
    const depotPreVer = errBufOrch.getLedgerSnapshot().version;
    const depotCityBooking = await errBufOrch.handleMessage({
      type: 'prompt',
      voicePrompt: 'Reserve Bay 11 at the Seattle depot for shipment 77105.',
      last: true,
    });
    expect(depotCityBooking.session.transcript.at(-1)?.plannedText).toContain('not recognized');
    expect(
      depotCityBooking.session.receipts.some(
        (r) => r.tool === 'reserve_dock_slot' && r.turnEpoch === depotCityBooking.turnEpoch
      )
    ).toBe(false);
    expect(errBufOrch.getLedgerSnapshot().version).toBe(depotPreVer);

    // Explicit unrecognized destination sharing a non-facility token prefix ("at the customs depot") must NOT fall back to assignedFacility
    const customsDepotPreVer = errBufOrch.getLedgerSnapshot().version;
    const customsDepotBooking = await errBufOrch.handleMessage({
      type: 'prompt',
      voicePrompt: 'Reserve Bay 11 at the customs depot for shipment 77105.',
      last: true,
    });
    expect(customsDepotBooking.session.transcript.at(-1)?.plannedText).toContain('not recognized');
    expect(
      customsDepotBooking.session.receipts.some(
        (r) => r.tool === 'reserve_dock_slot' && r.turnEpoch === customsDepotBooking.turnEpoch
      )
    ).toBe(false);
    expect(errBufOrch.getLedgerSnapshot().version).toBe(customsDepotPreVer);

    // Explicit unrecognized destination ("at Seattle") with an origin clause ("arriving from Port of Oakland Gate 4") must NOT match the origin
    const originPreVer = errBufOrch.getLedgerSnapshot().version;
    const originPlusSeattleBooking = await errBufOrch.handleMessage({
      type: 'prompt',
      voicePrompt: 'Reserve Bay 11 at Seattle for shipment 77105 arriving from Port of Oakland Gate 4.',
      last: true,
    });
    expect(originPlusSeattleBooking.session.transcript.at(-1)?.plannedText).toContain('not recognized');
    expect(
      originPlusSeattleBooking.session.receipts.some(
        (r) => r.tool === 'reserve_dock_slot' && r.turnEpoch === originPlusSeattleBooking.turnEpoch
      )
    ).toBe(false);
    expect(errBufOrch.getLedgerSnapshot().version).toBe(originPreVer);

    // Ambiguous shipments must NOT inherit a prior hold from activeShipmentId (SHP-90241)
    const holdLookupOrch = new ConversationRelayOrchestrator({
      sessionId: 'HARNESS-AMBIG-HOLD',
      callSid: 'CALL-AMBIG-HOLD',
      provenance: 'LOCAL_WEBSOCKET_HARNESS',
    });
    await holdLookupOrch.handleMessage({
      type: 'setup',
      sessionId: 'HARNESS-AMBIG-HOLD',
      callSid: 'CALL-AMBIG-HOLD',
      from: '+1',
      to: '+2',
    });
    await holdLookupOrch.handleMessage({
      type: 'prompt',
      voicePrompt: 'Check customs hold for shipment 90241.',
      last: true,
    });
    const ambigClearance = await holdLookupOrch.handleMessage({
      type: 'prompt',
      voicePrompt: 'Check clearance for 88412 and 77105.',
      last: true,
    });
    expect(ambigClearance.session.status).not.toBe('ESCALATED');
    expect(ambigClearance.session.handoff).toBeNull();
    expect(ambigClearance.outboundFrames.some((f) => f.type === 'end')).toBe(false);
    expect(ambigClearance.session.transcript.at(-1)?.plannedText).toContain('Multiple shipment IDs');

    // Shipment-independent escalation (human transfer request) still fires cleanly on ambiguous prompts
    const ambigTransfer = await holdLookupOrch.handleMessage({
      type: 'prompt',
      voicePrompt: 'Compare 88412 and 77105, transfer me to a human.',
      last: true,
    });
    expect(ambigTransfer.session.status).toBe('ESCALATED');
    expect(ambigTransfer.session.handoff?.ruleId).toBe('ESC_CALLER_REQUESTED_AGENT');
  });

  it('runs all 4 deterministic protocol scenarios verifying each defining outcome and null offline sendMs', async () => {
    const byId = new Map<string, ReturnType<ConversationRelayOrchestrator['getSnapshot']>>();
    for (const sc of PROTOCOL_SCENARIOS) {
      const orch = new ConversationRelayOrchestrator({
        sessionId: `TEST-${sc.id}`,
        callSid: `CALL-${sc.id}`,
        provenance: 'OFFLINE_PROTOCOL_REPLAY',
      });
      for (const step of sc.steps) {
        await orch.handleMessage(step.frame);
      }
      const snap = orch.getSnapshot();
      expect(snap.latencies.every((l) => l.firstSocketSendMs === null)).toBe(true);
      expect(snap.latencies.every((l) => l.sttToWsIngressStatus === 'UNAVAILABLE_NO_PROVIDER_CLOCK')).toBe(true);
      byId.set(sc.id, snap);
    }

    // Verify each scenario's defining behavior
    const s1 = byId.get('barge-in-reroute')!;
    expect(s1.transcript.some((t) => t.interrupted && t.truncationMode === 'EXACT_PREFIX')).toBe(true);
    expect(s1.receipts.some((r) => r.tool === 'reserve_dock_slot' && r.bay === 'Bay 6' && r.authoritativeStatus === 'CONFIRMED_RESERVATION')).toBe(true);
    expect(s1.guardDecisions.some((g) => g.outcome === 'VERIFIED_CLAIM' && !g.blocked)).toBe(true);

    const s2 = byId.get('bilingual-waiver-escalation')!;
    expect(s2.language).toBe('es-ES');
    expect(s2.status).toBe('ESCALATED');
    expect(s2.handoff?.ruleId).toBe('ESC_CRITICAL_THERMAL');
    expect(s2.handoff?.escalationQueue).toBe('coldchain-qa-escalation');

    const s3 = byId.get('bay-conflict-recovery')!;
    const docks = s3.receipts.filter((r) => r.tool === 'reserve_dock_slot');
    expect(docks[0].authoritativeStatus).toBe('SLOT_CONFLICT');
    expect(docks[1].authoritativeStatus).toBe('CONFIRMED_RESERVATION');
    expect(docks[1].bay).toBe('Bay 11');

    const s4 = byId.get('interrupt-alignment-mismatch')!;
    expect(s4.transcript.some((t) => t.interrupted && t.truncationMode === 'ALIGNMENT_UNKNOWN' && t.rawReportedInterrupt === 'Hold on, re-check customs docs')).toBe(true);
  });
});
