import type { InboundRelayMessage } from './types.js';

export interface ProtocolScenario {
  id: string;
  title: string;
  subtitle: string;
  shipmentId: string;
  steps: Array<{
    label: string;
    delayMs: number;
    frame: InboundRelayMessage;
  }>;
}

/**
 * Deterministic ConversationRelay protocol test scripts used by the explicit
 * LOCAL WEBSOCKET PROTOCOL HARNESS and OFFLINE PROTOCOL REPLAY modes.
 * Session & call identifiers use `HARNESS-LOCAL-*` prefixes (never fabricated Twilio `CA...` SIDs).
 */
export const PROTOCOL_SCENARIOS: ProtocolScenario[] = [
  {
    id: 'barge-in-reroute',
    title: 'Barge-In Reroute & Reefer Spike',
    subtitle: 'Driver interrupts Bay 4 readout mid-sentence, reroutes SHP-88412 to Oakland Gate 4 Bay 6 with +6.4°C spike',
    shipmentId: 'SHP-88412',
    steps: [
      {
        label: 'Twilio ConversationRelay setup handshake',
        delayMs: 50,
        frame: {
          type: 'setup',
          sessionId: 'HARNESS-LOCAL-SESS-88412',
          callSid: 'HARNESS-LOCAL-CALL-88412',
          from: 'HARNESS-CALLER-01',
          to: 'HARNESS-DISPATCH-LINE',
          customParameters: { harnessScenario: 'barge-in-reroute' },
        },
      },
      {
        label: 'Caller states shipment SHP-88412 status check',
        delayMs: 90,
        frame: {
          type: 'prompt',
          voicePrompt: 'Check shipment 88412 status and customs hold at Long Beach.',
          lang: 'en-US',
          last: true,
          confidence: 0.96,
        },
      },
      {
        label: 'Caller barges in mid-sentence (utteranceUntilInterrupt)',
        delayMs: 90,
        frame: {
          type: 'interrupt',
          utteranceUntilInterrupt:
            'Verified dispatch record: SHP-88412 (Oncology Biologics (2-8°C)) at Long Beach Terminal B, Bay 4,',
          durationUntilInterruptMs: 840,
        },
      },
      {
        label: 'Caller verifies carrier PIN via DTMF keypad',
        delayMs: 40,
        frame: { type: 'dtmf', digit: '4' },
      },
      {
        label: 'DTMF digit 4',
        delayMs: 30,
        frame: { type: 'dtmf', digit: '4' },
      },
      {
        label: 'DTMF digit 9',
        delayMs: 30,
        frame: { type: 'dtmf', digit: '9' },
      },
      {
        label: 'DTMF digit 2 (completes carrier PIN)',
        delayMs: 50,
        frame: { type: 'dtmf', digit: '2' },
      },
      {
        label: 'Caller sends reroute + live temperature spike',
        delayMs: 110,
        frame: {
          type: 'prompt',
          voicePrompt:
            'Stop, I was rerouted to Port of Oakland Gate 4. Reserve Bay 6 and check reefer temp at 6.4 C.',
          lang: 'en-US',
          last: true,
          confidence: 0.94,
        },
      },
    ],
  },
  {
    id: 'bilingual-waiver-escalation',
    title: 'Bilingual Spanish & Broker Handoff',
    subtitle: 'Cross-border driver switches to es-ES mid-call; CBP exam + 8.9°C excursion triggers deterministic handoff',
    shipmentId: 'SHP-90241',
    steps: [
      {
        label: 'ConversationRelay setup handshake',
        delayMs: 50,
        frame: {
          type: 'setup',
          sessionId: 'HARNESS-LOCAL-SESS-90241',
          callSid: 'HARNESS-LOCAL-CALL-90241',
          from: 'HARNESS-CALLER-02',
          to: 'HARNESS-DISPATCH-LINE',
        },
      },
      {
        label: 'Caller checks produce shipment 90241',
        delayMs: 90,
        frame: {
          type: 'prompt',
          voicePrompt: 'Checking customs hold for shipment 90241 at Otay Mesa.',
          lang: 'en-US',
          last: true,
          confidence: 0.95,
        },
      },
      {
        label: 'Caller switches to Spanish and asks for thermal waiver',
        delayMs: 110,
        frame: {
          type: 'prompt',
          voicePrompt:
            'Cambiar a español por favor. Necesito una exención térmica y liberar aduana para 90241.',
          lang: 'es-ES',
          last: true,
          confidence: 0.92,
        },
      },
    ],
  },
  {
    id: 'bay-conflict-recovery',
    title: 'Dock Conflict Guard & Alternate Bay',
    subtitle: 'Requests occupied Bay 4 on SHP-77105, receives honest conflict receipt, switches to open Bay 11',
    shipmentId: 'SHP-77105',
    steps: [
      {
        label: 'ConversationRelay setup handshake',
        delayMs: 50,
        frame: {
          type: 'setup',
          sessionId: 'HARNESS-LOCAL-SESS-77105',
          callSid: 'HARNESS-LOCAL-CALL-77105',
          from: 'HARNESS-CALLER-03',
          to: 'HARNESS-DISPATCH-LINE',
        },
      },
      {
        label: 'Caller requests occupied Bay 4 at Oakland Gate 4',
        delayMs: 90,
        frame: {
          type: 'prompt',
          voicePrompt: 'Assign shipment 77105 to Port of Oakland Gate 4 Bay 4.',
          lang: 'en-US',
          last: true,
          confidence: 0.97,
        },
      },
      {
        label: 'Caller switches request to available Bay 11',
        delayMs: 100,
        frame: {
          type: 'prompt',
          voicePrompt: 'Okay, reserve Bay 11 at Port of Oakland Gate 4 for shipment 77105.',
          lang: 'en-US',
          last: true,
          confidence: 0.97,
        },
      },
    ],
  },
  {
    id: 'interrupt-alignment-mismatch',
    title: 'Interrupt Alignment Mismatch Check',
    subtitle: 'Simulates STT/TTS drift where provider utteranceUntilInterrupt fails prefix alignment (honest disclosure)',
    shipmentId: 'SHP-88412',
    steps: [
      {
        label: 'ConversationRelay setup handshake',
        delayMs: 50,
        frame: {
          type: 'setup',
          sessionId: 'HARNESS-LOCAL-SESS-DRIFT',
          callSid: 'HARNESS-LOCAL-CALL-DRIFT',
          from: 'HARNESS-CALLER-04',
          to: 'HARNESS-DISPATCH-LINE',
        },
      },
      {
        label: 'Caller requests status for shipment 88412',
        delayMs: 90,
        frame: {
          type: 'prompt',
          voicePrompt: 'Check shipment 88412 status.',
          lang: 'en-US',
          last: true,
          confidence: 0.91,
        },
      },
      {
        label: 'Provider reports unaligned heard phrase',
        delayMs: 90,
        frame: {
          type: 'interrupt',
          utteranceUntilInterrupt: 'Hold on, re-check customs docs',
          durationUntilInterruptMs: 620,
        },
      },
    ],
  },
];
