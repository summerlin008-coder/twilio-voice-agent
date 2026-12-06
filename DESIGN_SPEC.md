# PortRelay — Design Specification (`DESIGN_SPEC.md`)

## 1. Benchmark Calibration (Mobbin Public Web UIs)
Visual tokens, layout hierarchy, and density rules calibrated directly from captured Mobbin public Web screenshots (inspected via `read_file` in session `screenshots/benchmark_mobbin_*.png`):
- **Mobbin Communication — Telegram Web (`benchmark_mobbin_communication.png`)**: Dual-pane real-time communication structure pairing a scannable left activity/session stream with a high-focus active call surface; clear active-call timer (`tabular-nums`) and high-contrast crimson call-termination CTA reserved exclusively for live call control (`end call` / `interrupt`).
- **Mobbin Developer Tools — Better Stack & Databricks (`benchmark_mobbin_devtools.png`)**: Deep charcoal-slate operational workbench (`#0B1117` / `#111922`) with `1px` structural hairlines, zero card drop shadows, single crimson semantic status dot (`• Ongoing`), quiet metadata labels, and monospace millisecond query/latency durations (`967 ms`, `274 ms`).
- **Mobbin Admin Dashboard — Clerk Dark Mode & Okta (`benchmark_mobbin_admin_dashboard.png`)**: Restrained obsidian/slate surface hierarchy with high-legibility white/slate text contrast, compact single-row top navigation, crisp aligned tabular records, and zero decorative background gradients.

## 2. Color Tokens (6 Named Tokens)
| Token | Hex | Role |
|---|---|---|
| `--bg-canvas` | `#0B1117` | Primary harbor-slate workbench canvas |
| `--bg-surface` | `#111922` | Control panels, inspection tables, sticky right call rail |
| `--bg-well` | `#080D12` | Monospace WebSocket frame inspector, TwiML XML block, DTMF keypad |
| `--border-hairline` | `#1F2D3B` | `1px` structural grid dividers (zero drop shadows) |
| `--cta-cobalt` | `#2F81F7` | Accent strokes, links, focus rings (with `#1B5CD4` primary button fill for `5.95:1` WCAG AA white-text contrast) |
| `--signal-crimson` | `#F22F46` | Semantic Twilio Live / Barge-In Interrupt / Critical Escalation signal |

Additional Semantic Pair:
- `--status-verified`: `#22C55E` (Verified tool receipt, nominal reefer temp, cleared dock slot)
- `--status-warning`: `#EAB308` (Blocked unverified commitment, thermal excursion caution, offline replay badge)
- `--text-primary`: `#F0F6FC`
- `--text-muted`: `#8B949E`

## 3. Typography & Numeric Discipline
- **UI Sans**: `-apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif`
- **Protocol / Telemetry Mono**: `ui-monospace, SFMono-Regular, "SF Mono", Menlo, Consolas, monospace`
- **Mandatory `tabular-nums`**: `font-variant-numeric: tabular-nums` applied globally to all millisecond latencies, frame sequence numbers, temperatures (`°C`), timestamps, and dock capacity counts.
- **Type Scale**: `18px` workspace title, `14px` section headers (sentence case), `13px` body & transcript text, `12px` protocol frame rows, `11px` status pills.

## 4. Layout & ASCII Wireframe
- **Top Bar (`<= 52px` single-line)**: `32×32` fixed SVG mark (`flex: 0 0 32px`), product title, explicit provenance pill (`LIVE TWILIO CONVERSATIONRELAY` | `LOCAL WEBSOCKET PROTOCOL HARNESS` | `OFFLINE PROTOCOL REPLAY`), 3 view tabs, connection status.
- **Desktop Workspace (`>= 1024px`)**: `grid-template-columns: minmax(0, 1fr) 360px` (`min-width: 0; overflow: hidden` on left column).
- **Mobile (`390×844`)**: Single vertical stack, sticky rail moves below focal telemetry pane, zero horizontal scroll (`scrollWidth <= innerWidth`).

```text
+-----------------------------------------------------------------------+
| [Mark] PortRelay   [LOCAL WS HARNESS]   [Workbench] [Latency] [TwiML] |
+---------------------------------------------+-------------------------+
| FOCAL PANE (minmax(0, 1fr))                 | STICKY RAIL (360px)     |
| 1. Active Call Header + Shipment Context    | - Scenario / Live Call  |
| 2. SVG Sub-Turn Latency & Barge-In Timeline | - Live Prompt Input     |
| 3. Transcript w/ Interrupt Truncation Diff  | - Interrupt Now (Barge) |
| 4. Bidirectional ConversationRelay Frames   | - DTMF Keypad (0-9 * #) |
|    (Filter: All | In | Out | Interrupts)    | - Commitment Guard Log  |
|    + Raw JSON Payload Inspector             | - Handoff Data Preview  |
+---------------------------------------------+-------------------------+
```

## 5. Anti-Slop & Copywriting Rules
- Zero uniform shadowed card walls (`box-shadow: none`).
- Zero decorative purple/cyan gradients or background blobs.
- Zero ALL-CAPS eyebrow labels above headings; use sentence case (`Transcript and interruption recovery`, `Commitment guard verification`).
- Zero `A · B · C` dot-joined metadata or `→` arrow button suffixes.
- Active verb CTAs: `Run local WS call`, `Interrupt mid-stream`, `Send keypad digit`, `Switch to Spanish`, `Escalate to broker`.
- Zero literal markdown backticks in rendered UI text.
