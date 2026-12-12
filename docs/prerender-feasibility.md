# Recordings: measurements and design

The study behind recordings (pre-rendered natural voice), run 2026-12-06 on an M2 MacBook (8 GB) in
headless Chrome, through the app's real synthesizers. Sample: 1,119 words in 66 segments, am_eric at
Kokoro ×1.3. Built since as recordings (README, `packages/voice/src/saved/`); the prototype is in
[prototypes/prerender](../prototypes/prerender/README.md).

## Measurements

| Engine | Model load | Speed |
|---|---|---|
| WebGPU (M2) | 6.8 s | 4.9× realtime |
| Voice server, Python on the M2 CPU | loaded | 2.6× |
| WASM (M2 CPU) | 6.1 s | 1.4× |
| CUDA, RTX 2060 Super (tools/render, measured later) | ~5 s | 19.4× |

| Format | Bytes per word | Typical novel (90,000 words, 6 h at ×1.3) |
|---|---|---|
| WAV 16-bit 24 kHz | 11,455 | 1.03 GB |
| Opus 16 kbps | 478 | 43 MB |
| **Opus 24 kbps** (default) | 705 | **63 MB** |
| Opus 32 kbps | 938 | 84 MB |

Opus encodes at ~125× realtime and decodes at ~20 ms per segment. Rendering speed is linear in word count.
At ×1.3 the browser's stretch (up to 2.4×) covers about 600 wpm at the clarity tests' best; up to 4× reaches
about 1,000 wpm, untested for clarity.

**Gains:** listening takes ~365 MB instead of 2.2 GB, plays at any pace on any device, starts instantly.
Rendering on the same device saves no compute; the model holds ~2.2 GB for the whole render.

## Design (as built)

1. **Opus, one file per segment,** stored on the server and cached per device.
2. **Pauses added at playback,** so pause settings never invalidate a recording.
3. **Segments keyed by their spoken words,** voice and Kokoro speed, so a clean-up edit re-renders only
   the segments it touches.
4. **Render ahead progressively** from the reading position, with pause and resume; unrecorded parts
   fall back to the live voice.
5. **Audio at a fixed Kokoro speed** (`fixedKs` in `KokoroVoice`), stretched to the set pace.
6. **Mid-sentence seeks** find the segment ending with the requested words and cut at the right word.
7. **Opus delay is trimmed** (Chrome's round trip decodes at 48 kHz, 3.2 ms late) so timings stay exact.

## Still to check

- Clarity after Opus under stretch (Whisper WER at 450/600/750 wpm, WAV vs 16/24/32 kbps); 16 kbps would
  save a third if it holds.
- Rendering in a background tab (Chrome may throttle WebGPU in hidden tabs).
- Phones and other machines; only the M2 and the desktop were measured.
