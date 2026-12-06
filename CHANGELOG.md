# Changelog

## v5.0.0 — Zero-Hallucination Output Contract, Epoch Writer Fencing & Multi-Round Convergence
- Replaced regex output heuristics with a strict Authoritative Output Contract (`enforceGroundedOutputContract`): operational/receipt turns emit deterministic typed baselines with zero LLM drift; receipt-free turns split stateless conversational greetings (`PURE_CONVERSATIONAL_TEMPLATES`) from action/state-bound baselines (`STATE_BOUND_BASELINE_TEMPLATES`), rejecting unverified claims (`BLOCKED_UNVERIFIED`) and cross-shipment references prior to `NO_PROTECTED_CLAIM`.
- Separated non-mutating dock availability inquiries (`checkDockAvailabilityTool`, distinguishing `SLOT_AVAILABLE_UNRESERVED`, `SLOT_ALREADY_ASSIGNED`, and `SLOT_CONFLICT`) from atomic post-await dock commitments (`reserveDockSlotTool`).
- Enforced end-to-end WebSocket epoch fencing and frame delivery provenance (`PLANNED` vs `ENQUEUED_WS` timed directly at `ws.send()` vs `DROPPED_STALE` vs `OFFLINE_REPLAY`); excluded `DROPPED_STALE` speech from model context and interrupt attribution, preserved `activeInterruptibleTurnEpoch` across pending enhancers, buffered DTMF digits, and first recoverable errors.
- Added atomic single-owner WebSocket session fencing (`1008`), post-escalation terminal close enforcement (`1008`), monotonic `stateVersion` merge across HTTP `/api/sessions` and `/ws/telemetry`, socket-generation isolation with browser-valid `1000` setup timeout recovery, and SHA-256 canonical `HandoffData` payload-digest verification on `/twiml/handoff` replay.
- Added 4th diagnostic protocol scenario (`interrupt-alignment-mismatch`) showcasing `ALIGNMENT_UNKNOWN` provider-report vs server-plan side-by-side rendering; aligned desktop `1024px` 2-column breakpoint, `18px` workspace heading hierarchy, `44px` mobile DTMF touch targets, `overlow-wrap: anywhere` transcript safety, and `>= 2` first-fold frame rows at `1280×720`.
- Expanded Vitest suite to 18 passing deterministic tests (`12` engine + `6` server) plus headless Chrome verification across `1280×720`, `1280×800`, `1440×900`, `1024×768`, and `390×844` (zero document/container/transcript overflow, zero console errors).

## v4.0.0 — Mobbin Visual Calibration, Signed Handoff Chain & 4-Viewport Hardening
- Benchmarked public Mobbin Web interfaces (`Telegram Web`, `Better Stack`, `Databricks`, `Clerk`, `Okta`) and documented design tokens & anti-slop rules in `DESIGN_SPEC.md`.
- Eliminated mobile ledger table horizontal overflow via responsive card views at `390×844`, compacted mobile header (`<= 74px`), and separated caller-reported temperatures from authoritative probe readings.
- Fixed `/twiml/handoff` callback map iteration bug and added cryptographic `X-Twilio-Signature` validation across `POST /twiml`, `WS /ws/conversation-relay`, and `POST /twiml/handoff`.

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
