# PortRelay Media Studio Asset Specification

This specification prepares visual cover/end-card prompts for **Google AI Studio** and background soundtrack direction for **Google Flow Music**, enabling deterministic offline or human-guided desktop production without disrupting automated engineering repos.

## 1. Visual Assets (1280×720 16:9 Landscape)

### A. YouTube Cover Thumbnail (`deliverables/portrelay_thumbnail.png`)
- **Canvas**: `1280×720` PNG (`sRGB`, crisp vector/editorial UI aesthetic matching PortRelay tokens: obsidian slate `#0B1117`, crisp panel hairlines `#1F2D3B`, electric cobalt `#2F81F7`, Twilio signal crimson `#F22F46`, verified green `#22C55E`).
- **Google AI Studio Prompt**:
  > Minimalist high-contrast technical SaaS UI composition on a #0B1117 obsidian dark slate grid for a Twilio ConversationRelay freight voice AI dispatcher named "PortRelay". Left half features clean crisp wireframe waveform connecting a phone node to a dock terminal matrix (480V Reefer Bay 6) with subtle #2F81F7 cobalt and #F22F46 crimson pulse lines. Right side leaves open uncluttered margin for crisp sans-serif headline typography ("PortRelay — Barge-In Safe Freight Voice AI on Twilio"). No glowing neon lens flares, no stock photos, no floating purple gradients, clean crisp Better Stack / Telegram Web aesthetic.
- **On-Canvas Text Discipline**: Short crisp headline (`<= 6` words), `<= 3` clean telemetry tags (`ConversationRelay`, `Commitment Guard`, `0-Hallucination`), 100% crisp readability at mobile YouTube preview size (`320×180`).

### B. Closing 5-Second End Card (`deliverables/portrelay_endcard.png`)
- **Canvas**: `1280×720` PNG, held cleanly for the final `5.0 s` of `deliverables/portrelay_demo.mp4`.
- **Google AI Studio Prompt**:
  > Clean dark technical closing slate on #0B1117 obsidian background with subtle #1F2D3B 1px architectural hairline frame. Top center badge shows geometric pulse mark in #2F81F7 and #F22F46. Crisp center focal layout highlighting "PortRelay — Real-Time Cross-Border Freight & Cold-Chain Voice Dispatcher" with three compact structured verification boxes ("ConversationRelay WebSocket", "Verbal Commitment Guard", "Deterministic Dial Handoff"). Clean empty margins around edges for YouTube end-screen safe zones. No lens flare, no gradients.

---

## 2. Background Music Brief (`Google Flow Music.app`)

- **Mood & Tempo**: Focused precision tech / architectural ambient pulse, `96 BPM`, minor key (`C minor`), zero vocal lyrics, warm sub-bass pulse + minimal muted plucked marimba/synth ticks resembling real-time telemetry frames.
- **Dynamic Profile**: Steady low-energy underscore (no jarring snare drops or harsh highs above `6 kHz`) so English technical voiceover remains effortless to hear at `-18 dB` LUFS.
- **Target Duration**: `~120 s` seamless ambient stem exported as `deliverables/portrelay_bgm_raw.wav` (or `.m4a`).
- **Mix Rule (`scripts/remux_flow_bgm.sh`)**: Duck BGM continuously to `-26 dB` (`volume=0.05` or dynamic `sidechaincompress` triggered by the existing voiceover track in `deliverables/portrelay_demo.mp4`), fade out smoothly during the final `1.5 s` of `portrelay_endcard.png`, and preserve `48 kHz` stereo AAC (`192 kbps`).
