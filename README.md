# PortRelay — Real-Time Cross-Border Freight & Cold-Chain Voice AI Agent

**Twilio Voice AI Hackathon Submission (`https://twilio.devpost.com`) — Track 1: The Voice AI Agent**  
**Demo Video (`01:26`):** [youtu.be/tMyxz0yPTzw](https://youtu.be/tMyxz0yPTzw)  
**License:** [MIT](./LICENSE)

PortRelay is a real-time voice dispatch agent and live WebSocket protocol telemetry workbench built on **Twilio ConversationRelay**. Designed for truck drivers, customs brokers, and cold-chain dock coordinators calling hands-free from border terminals and loading bays, PortRelay combines sub-turn barge-in recovery, a deterministic Verbal Commitment Guard, bilingual `en-US` / `es-ES` mid-call switching, and deterministic human escalation handoffs.

![PortRelay Live Call Workbench](./docs/screenshots/workbench_desktop.png)

---

## How Twilio ConversationRelay Is Used

1. **TwiML Webhook (`POST /twiml`)**: Uses the official `twilio` Node SDK (`twilio.twiml.VoiceResponse`) to return `<Connect action="/twiml/handoff"><ConversationRelay ... /></Connect>`, configuring `ElevenLabs` TTS, `Deepgram` STT, `interruptible="any"`, `dtmfDetection="true"`, and `partialPrompts="true"`.
2. **Bidirectional WebSocket Protocol (`WS /ws/conversation-relay`)**:
   - Handles inbound `setup`, `prompt` (`voicePrompt`, `last`, `lang`), `interrupt` (`utteranceUntilInterrupt`, `durationUntilInterruptMs`), `dtmf` (carrier PIN keypad + `0` immediate operator transfer), and `error` JSON frames.
   - Streams outbound `text` token chunks (`last: false` ... `last: true` with preserved word boundaries), `language` switches (`es-ES` / `en-US`), and terminal `end` frames carrying structured `handoffData`.
3. **Cryptographic Request Validation**: Enforces `twilio.validateRequest(authToken, X-Twilio-Signature, url, params)` (including Twilio's trailing-slash fallback) on `/twiml`, `/twiml/handoff`, and `/ws/conversation-relay`. Local test harness execution is strictly isolated on loopback-only `/ws/harness`.
4. **Mid-Utterance Barge-In Context Invariance**: When ConversationRelay emits `interrupt`, PortRelay immediately aborts in-flight LLM streaming (`AbortController`), increments `turnEpoch`, discards stale tool receipts/completions from cancelled epochs, and truncates assistant transcript context strictly to `utteranceUntilInterrupt` so the model never assumes the caller heard unsaid tokens.

## How Structured Cold-Chain & Dock Verification Works

- **Authoritative Verbal Commitment Guard (`src/engine/commitmentGuard.ts`)**: Prevents hallucinated operational promises via a fail-closed output contract:
  - Operational/receipt-bearing turns render deterministically from same-epoch `ToolVerificationReceipt` records without ungrounded LLM improvisation.
  - Non-mutating dock availability inquiries (`check_dock_availability`: `SLOT_AVAILABLE_UNRESERVED`, `SLOT_ALREADY_ASSIGNED`, `SLOT_CONFLICT`) remain strictly read-only until explicit commitment is requested.
  - Receipt-free turns separate stateless conversational greetings from action-bound baselines, blocking unverified claims (`BLOCKED_UNVERIFIED`), spelled-out/invented telemetry, and ungrounded cross-shipment references.
- **Deterministic Escalation Handoff (`src/engine/escalationEngine.ts`)**: Escalates deterministically under strict 5-rule precedence (`ESC_CRITICAL_THERMAL` > `ESC_CBP_EXAM_HOLD` > `ESC_REPEATED_VERIFICATION_FAIL` > `ESC_PLATFORM_ERROR` > `ESC_CALLER_REQUESTED_AGENT`) with clause-scoped negation defense, emitting `{ type: "end", handoffData }` for Twilio `<Connect action="/twiml/handoff">` reconciled by SHA-256 canonical payload digest.
- **Four Inspectable Protocol Scenarios (`src/engine/scenarios.ts`)**: `barge-in-reroute`, `bilingual-waiver-escalation`, `bay-conflict-recovery`, and `interrupt-alignment-mismatch` (`ALIGNMENT_UNKNOWN` diagnostic rendering).

![Bilingual Escalation Handoff](./docs/screenshots/escalation_handoff.png)

![Latency & Dock Ledger](./docs/screenshots/latency_ledger.png)

---

## Strict Data Provenance Isolation

PortRelay explicitly labels every session source in the UI header and telemetry records:
- `LIVE TWILIO CONVERSATIONRELAY`: Real inbound/outbound Twilio Voice call verified with `X-Twilio-Signature` and Twilio `CallSid`.
- `LOCAL WEBSOCKET PROTOCOL HARNESS`: Real local Node.js WebSocket state-machine execution on `/ws/harness` using `HARNESS-LOCAL-*` synthetic identifiers (never fabricated `CA...` Twilio SIDs).
- `OFFLINE PROTOCOL REPLAY`: Static-build fallback when no local Node WebSocket server is reachable.

---

## Setup & Verification

### 1. Install Dependencies
```bash
npm install
```

### 2. Run Automated Tests, Truthfulness Guard & Build
```bash
npm test
npm run verify:truth
npm run build
```

### 3. Start Local ConversationRelay Server + Telemetry Workbench
```bash
npm run start:server   # HTTP + TwiML + WS server on http://127.0.0.1:8788
npm run preview        # Production workbench UI on http://127.0.0.1:4173
```

### 4. Connect a Live Twilio Phone Number (Optional)
1. Copy `.env.example` to `.env` and set `TWILIO_ACCOUNT_SID`, `TWILIO_AUTH_TOKEN`, `TWILIO_PHONE_NUMBER`, and optionally `OPENAI_API_KEY`.
2. Expose port `8788` over HTTPS/WSS (`ngrok http 8788`) and set `PUBLIC_DOMAIN` in `.env`.
3. Configure your Twilio Voice number's **"A call comes in"** webhook (`HTTP POST`) to `https://<PUBLIC_DOMAIN>/twiml`.
