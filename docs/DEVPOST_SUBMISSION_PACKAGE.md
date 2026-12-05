# PortRelay — Devpost & YouTube Submission Package

## 1. YouTube Upload Assets (Link-Free & Character-Verified)

### Video Title (`77 chars`, strictly `<= 100 chars`)
`PortRelay — Twilio ConversationRelay Freight & Cold-Chain Voice AI Agent Demo`

### Link-Free YouTube Description (Zero URLs or bare domains)
```text
PortRelay is a real-time Cross-Border Freight & Cold-Chain Exception Voice AI Dispatcher built with Twilio ConversationRelay for Track 1 (The Voice AI Agent).

Chapters:
0:00 Live WebSocket ConversationRelay Call Start
0:14 Mid-Speech Barge-In Recovery (840 ms context truncation)
0:32 Verbal Commitment Guard & 480V Reefer Dock Ledger
0:48 Bilingual Spanish Switch & Deterministic Escalation Handoff
1:06 Data Provenance Isolation & Automated Verification

Technical Highlights:
- Built with Twilio ConversationRelay bidirectional WebSocket protocol (setup, prompt, interrupt, dtmf, error -> streaming text tokens, language switch, end with handoffData)
- Prefix-safe barge-in truncation (utteranceUntilInterrupt) with AbortController turn-epoch invalidation
- Verbal Commitment Guard blocking unverified bay reservations, customs releases, or GDP thermal waivers
- Isolated loopback local WebSocket protocol harness (/ws/harness) separated from signature-validated Twilio endpoint (/ws/conversation-relay)
- 17/17 Vitest unit and server integration tests plus automated truthfulness verification

Built by SummerLin. Open-source MIT license in the PortRelay repository.
```

### Playlist Title & Link-Free Description
- **Playlist Title:** `Hackathon Demos — Voice AI, Real-Time Protocols & Systems`
- **Playlist Description:** `Live interactive demos and technical architecture walkthroughs for real-time Voice AI, WebSocket protocols, and deterministic engineering systems.`

---

## 2. Devpost Submission Copy (`https://twilio.devpost.com`)

- **Project Name:** `PortRelay`
- **Tagline (`<= 60 chars`):** `Real-Time Cold-Chain & Customs Voice Dispatcher on Twilio`
- **Track:** Track 1 — The Voice AI Agent
- **Built With:** `twilio`, `conversationrelay`, `typescript`, `node.js`, `websockets`, `react`, `vite`, `vitest`, `openai`

### Inspiration & What It Does
Cross-border cold-chain drivers and customs dispatchers call hotlines hands-free from border checkpoints and noisy loading docks where web portals fail. PortRelay answers live calls via Twilio ConversationRelay (`POST /twiml` -> `WSS /ws/conversation-relay`) to resolve dock bay reroutes, GDP reefer temperature alerts, carrier DTMF PIN checks, and bilingual Spanish handoffs in real time.

### How We Built It & Twilio Integration
- **ConversationRelay TwiML & Signature Validation**: Uses the official `twilio` SDK (`twilio.twiml.VoiceResponse`) with `ElevenLabs` TTS, `Deepgram` STT, `interruptible="any"`, `dtmfDetection="true"`, `partialPrompts="true"`, and `<Connect action="/twiml/handoff">`. Validates `X-Twilio-Signature` cryptographically via `twilio.validateRequest`.
- **Mid-Speech Barge-In Recovery**: Incoming `interrupt` frames immediately abort in-flight LLM token streaming, increment `turnEpoch` to invalidate stale receipts, and truncate transcript history strictly to `utteranceUntilInterrupt`.
- **Verbal Commitment Guard**: Blocks unverified bay assignments, customs clearances, or thermal excursion waivers unless backed by a same-epoch authoritative tool receipt.
- **Deterministic Escalation Handoff**: Escalates critical GDP thermal excursions (`> +5°C` or `> 45m`), CBP intensive exam holds, repeated auth failures, or `0` DTMF requests via `{ type: "end", handoffData }`.
- **Live Telemetry Workbench**: React + Vite workbench strictly separating `LIVE TWILIO CONVERSATIONRELAY` from `LOCAL WEBSOCKET PROTOCOL HARNESS` and `OFFLINE PROTOCOL REPLAY`.

### Remaining Human-Only Portal Fields
1. Upload `deliverables/portrelay_demo.mp4` and `deliverables/portrelay_thumbnail.png` to YouTube (`Unlisted` or `Public`) and paste the YouTube URL into Devpost.
2. Push the `twilio-voice-agent` git repository to GitHub (`Public`, MIT license visible at root) and paste the GitHub URL + GitHub Pages URL (`https://<user>.github.io/<repo>/`).
3. *(Optional for live PSTN phone dialing)* Copy `.env.example` to `.env`, add your `TWILIO_ACCOUNT_SID`, `TWILIO_AUTH_TOKEN`, `TWILIO_PHONE_NUMBER`, and expose port `8788` via `ngrok http 8788`, then enter your live Twilio phone number in Devpost's testing access field.
