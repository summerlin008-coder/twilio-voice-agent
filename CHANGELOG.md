# Changelog

## v3.0.0 — Security, Race-Safety & 3-Pass Browser Polish
- Isolated local WebSocket test harness onto loopback-only `/ws/harness`, preventing header-spoofing bypass on `/ws/conversation-relay`.
- Added strict `X-Twilio-Signature` validation on `/twiml/handoff` and startup fail-closed check when `PUBLIC_DOMAIN` is set without `TWILIO_AUTH_TOKEN`.
- Added terminal session transition (`markEnded`) and post-enhancer epoch/abort checks so late async LLM completions or interrupted language switches never overwrite ended sessions or leak stale speech.
- Fixed Verbal Commitment Guard bay token matching (`Bay 6` vs `Bay 60` exact match + facility check), DTMF PIN digit redaction in frame telemetry, and DTMF `'0'` vs PIN-containing-`0` (`2059`) grammar.
- Tightened desktop `1280×800` fold layout, `handoffDataParsed` frame inspection, auto-scrolling transcript, and offline replay `OFFLINE-REPLAY-*` frame consistency.
- Verified 17/17 Vitest tests, `verify:truth`, `tsc`, and `vite build`.

## v2.0.0 — Mobbin Alignment, SVG Waterfall & Server Ledger Sync
- Eliminated SVG waterfall right-edge text clipping (`viewBox` expansion + phase legend) and added inline SVG favicon (0 console 404s).
- Synced live server `FreightLedgerSnapshot` across `/api/harness/run` and `/ws/telemetry` updates.
- Added formatted TwiML XML viewer, `Inject fault` trigger, and 3-column mobile tab bar (`390×844` zero horizontal overflow).

## v1.0.0 — Core ConversationRelay Engine & Baseline Workbench
- Implemented Twilio ConversationRelay protocol parser, prefix-safe `utteranceUntilInterrupt` truncator, freight/cold-chain tool ledger, Verbal Commitment Guard, and deterministic escalation engine under `src/engine/`.
- Built Node.js HTTP/TwiML + WebSocket server (`server/index.ts`) and React + Vite telemetry workbench (`src/`).
