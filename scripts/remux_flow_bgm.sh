#!/usr/bin/env bash
set -euo pipefail

# Mixes an ambient Flow Music BGM stem softly underneath the narrated PortRelay demo MP4.
# Usage: ./scripts/remux_flow_bgm.sh <bgm_audio_file> [input_mp4] [output_mp4]

BGM_FILE="${1:-}"
INPUT_MP4="${2:-deliverables/portrelay_demo.mp4}"
OUTPUT_MP4="${3:-deliverables/portrelay_demo_with_bgm.mp4}"
FFMPEG_BIN="${FFMPEG_BIN:-$(command -v ffmpeg || true)}"

if [[ -z "$BGM_FILE" || ! -f "$BGM_FILE" ]]; then
  echo "Usage: $0 <bgm_audio_file> [input_mp4] [output_mp4]" >&2
  echo "Example: FFMPEG_BIN=/path/to/ffmpeg $0 deliverables/portrelay_bgm_raw.wav" >&2
  exit 1
fi

if [[ ! -f "$INPUT_MP4" ]]; then
  echo "Input demo video not found: $INPUT_MP4" >&2
  exit 1
fi

if [[ -z "$FFMPEG_BIN" || ! -x "$FFMPEG_BIN" ]]; then
  echo "ffmpeg binary not found in PATH (set FFMPEG_BIN to an executable ffmpeg binary)." >&2
  exit 1
fi

mkdir -p "$(dirname "$OUTPUT_MP4")"

# Preserve original video stream bit-for-bit (-c:v copy) while sidechain-ducking BGM under narration.
"$FFMPEG_BIN" -y \
  -i "$INPUT_MP4" \
  -stream_loop -1 -i "$BGM_FILE" \
  -filter_complex "\
    [0:a]aresample=48000,aformat=sample_fmts=fltp:channel_layouts=stereo,asplit=2[vo_sc][vo_mix];\
    [1:a]aresample=48000,aformat=sample_fmts=fltp:channel_layouts=stereo,volume=0.10[bgm_base];\
    [bgm_base][vo_sc]sidechaincompress=threshold=0.025:ratio=8:attack=25:release=350[bgm_ducked];\
    [vo_mix][bgm_ducked]amix=inputs=2:duration=first:dropout_transition=2:normalize=0,loudnorm=I=-16:TP=-1.5:LRA=9[aout]" \
  -map 0:v:0 \
  -map "[aout]" \
  -c:v copy \
  -c:a aac \
  -b:a 192k \
  -ar 48000 \
  -ac 2 \
  -shortest \
  -movflags +faststart \
  "$OUTPUT_MP4"

echo "Muxed sidechain-ducked BGM cleanly into $OUTPUT_MP4"
