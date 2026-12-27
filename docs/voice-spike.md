# Voice spike results

Phase 1's measurement of Kokoro in the browser. Its code is in git history (tools/voice-spike).

Generated 2026-12-06T02:48:29.026Z · headless Chrome

| Config | Model MB | Session ms | Warm-up ms | Realtime × | Native realtime × | Durations equal % | Worst word-start error ms | Status |
|---|---|---|---|---|---|---|---|---|
| webgpu-fp32 | 325.5 | 1390 | 3736 | 4.1 | 4.03 | 100 | 8.5 | ok |
| webgpu-q8c | 124.7 | 1294 | 8604 | 1.67 | 4.03 | 42.7 | 2333.8 | ok |
| wasm-fp32-t4 | 325.5 | 1048 | 7736 | 1.67 | 4.03 | 100 | 2 | ok |
| wasm-q8c-t4 | 124.7 | 1151 | 7876 | 1.66 | 4.03 | 93.5 | 302 | ok |
| wasm-q8c-t1 | 124.7 | 1114 | 18892 | 0.63 | 4.03 | 93.5 | 302 | ok |

Phonemes (espeak-ng WASM vs Python phonemizer): 7/8 sentences, 126/197 words identical

## Decision (2026-12-05)

- Default voice: browser Kokoro, fp32 timed model on WebGPU. Without WebGPU: the server voice worker or cached audio; WASM only at low speeds.
- q8c is not shipped (it breaks duration accuracy). fp16 conversion failed (shape inference hangs; earlier tries hit type errors).
- Phonemes: a custom espeak-ng WASM build exposing espeak_TextToPhonemes, matching Python exactly (the npm `phonemizer` uses synthesize_ipa, which stresses isolated words).
- Note: WebGPU slows on long passes (40–48 words: about 2.5–2.9× realtime vs 5× at 14–28 words). Segment at about 30 words in Phase 2.
