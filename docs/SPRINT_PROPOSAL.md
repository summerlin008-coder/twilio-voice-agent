# PortRelay — Sprint Proposal (Gate 1)

## 1. Target & Judging Weights
- **Hackathon:** Twilio Voice AI Hackathon (`https://twilio.devpost.com`)
- **Track:** Track 1 — *The Voice AI Agent* (Automated phone hotline doing verifiable operational work)
- **Prize Pool:** $30,000 USD total ($7,500 Track 1 1st, $3,000 Track 1 2nd, $7,500 Track 2 1st, $3,000 Track 2 2nd, 6x $1,500 Honorable Mentions)
- **Submission Window:** Dec 1, 2026 – Jan 25, 2027, 5:00 PM PST (China mainland eligible)
- **Judging Criteria (Stage 1 Baseline Pass/Fail + Stage 2 Equally Weighted):**
  1. **Technological Implementation:** Effective use of Twilio ConversationRelay, real-time speech handling, barge-in interruption, turn-taking, latency tracking, working codebase.
  2. **Design / User Experience:** Natural call cadence, clear turn-taking, bilingual recovery, graceful error/escalation handling.
  3. **Innovation / Creativity:** Beyond generic Q&A phone bots — deterministic verbal commitment guard + mid-utterance barge-in recovery.
  4. **Potential Impact:** Solves 24/7 hands-free cross-border freight & cold-chain exception dispatch where drivers cannot use web forms.
  5. **Presentation:** <3 min YouTube demo showing live call/protocol execution within the first 10–15 seconds, public open-source repo (`MIT`).

## 2. Core Product Angle — `PortRelay`
**PortRelay** is a real-time **Cross-Border Freight & Cold-Chain Exception Voice Dispatcher** built on **Twilio ConversationRelay**:
1. **Mid-Utterance Barge-In Recovery (`interrupt` + Epoch Invalidation):** When a driver interrupts mid-sentence (e.g., rerouted terminal or live reefer thermal spike), PortRelay immediately aborts the active response stream, increments `turnEpoch`, truncates assistant transcript history strictly to `utteranceUntilInterrupt` (never assuming the caller heard unsaid tokens), discards late receipts from cancelled epochs, and replans immediately.
2. **Verbal Commitment Guard (Zero Hallucinated Promises):** The outbound speech writer validates every operational commitment (dock bay assignment, customs release, thermal excursion waiver) against a same-turn authenticated tool receipt matching shipment ID, facility, action, and final authoritative status. Unverified claims are deterministically blocked.
3. **Deterministic Escalation Handoff (`end` + `handoffData` + `<Connect action>`):** High-severity cold-chain excursions (`> +5.0°C` over GDP threshold), customs security holds (`CBP_INTENSIVE_EXAM`), or caller DTMF/voice transfer triggers emit a structured `handoffData` JSON packet for warm broker transfer.
4. **Live Call Telemetry & Protocol Replay Workbench:** Real-time WebSocket frame inspector, millisecond latency breakdown (`tabular-nums`), barge-in timeline, commitment guard ledger, and strict provenance isolation (`LIVE TWILIO CONVERSATIONRELAY` vs `LOCAL WEBSOCKET PROTOCOL HARNESS` vs `OFFLINE PROTOCOL REPLAY`).

## 3. Empirical Dependency & SDK Probe
Verified in workspace before coding:
- `twilio@5.13.0` (`VoiceResponse.connect().conversationRelay(...)` verified producing valid `<Connect><ConversationRelay>` TwiML; `validateRequest` signature verified).
- `ws@8.19.0`, `openai@6.33.0`, `vite@8.0.0`, `vitest@4.0.0`, `lucide-react@1.88.0`, Node `v24.18.1`.

## 4. Mobbin & Category Benchmark Plan
Visual calibration against Mobbin public web UI showcases (`mobbin.com/discover`, `mobbin.com/explore/web`) and operational developer telemetry leaders (`Linear`, `Twilio ConversationRelay` docs/console), driving a crisp dark-slate operational console (`DESIGN_SPEC.md`) with hairline 1px borders, zero shadowed card walls, and a 360px sticky live action/call rail.

## 5. Planned `V1 → V2 → V3` Evolution Milestones
- **V1:** Pure domain engines (`src/engine/` — protocol parser, epoch & barge-in truncator, verbal commitment guard, freight/cold-chain tool ledger, deterministic escalation state machine) + real Node.js ConversationRelay WebSocket server + Vitest unit suite + baseline React Workbench (`v1.0.0`).
- **V2:** Aesthetic & IA elevation against Mobbin benchmarks — live SVG sub-turn latency waterfall, interactive ConversationRelay JSON frame inspector, live local WebSocket harness runner with synthetic barge-in & DTMF injection (`v2.0.0`).
- **V3:** 3-pass Playwright browser audit (`1280×800`, `1440×900`, `390×844`), zero horizontal overflow, domain copy/negative-delta/truncation polish, `verify:truth` clean run, static build + `vite preview` + `<3 min` narrated MP4 demo & `1280×720` thumbnail (`v3.0.0`).
