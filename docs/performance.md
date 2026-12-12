# Browser memory and performance

Measured 2026-12-06 on an M2 Mac: production build, headless Chrome with WebGPU, macOS `footprint`
summed across Chrome's processes.

## Where memory goes

The app with a book open uses about 230 MB. Almost everything above that is the Kokoro voice model
(fp32, 325 MB) once loaded, about 2.2 GB:

- **~760 MB: ONNX Runtime's WASM heap.** It builds the weights there before uploading them to the GPU,
  and WASM memory never shrinks. Only terminating the worker frees it.
- **~800 MB: GPU buffers** (weights plus ONNX Runtime's buffer cache; ordinary RAM on Apple silicon).
- **The rest:** espeak-ng (~20 MB), voice style tables, decoded audio.

No effect (±20 MB): `enableCpuMemArena: false`, `enableMemPattern: false`, `graphOptimizationLevel: 'basic'`.

## What the app does about it

- **Idle unload** after 5 min (Voice view: *Free voice memory when idle*, or *Unload now*); never while
  loading or busy, and not when the model can't be cached (e.g. a private window).
- **One model at a time:** loading one worker unloads the other; switching to an engine without a model
  unloads it. No CPU fallback inside the WebGPU worker; `ChainSynth` falls back to the voice server.
- **One copy of the model:** the download streams into Cache Storage and is read back once; the buffer is
  dropped once the session exists.
- **WAV encoded in the worker**, 16-bit.
- **Audio cache** bounded to 180 s and 48 segments; the Voice Lab's is cleared when it closes.
- **PDF:** `page.cleanup()` on pages left behind, canvases freed at once, scale capped at 2×, word boxes
  in one `Float32Array`.
- **EPUB:** image blob URLs released when their last section leaves the view.
- **Long sections** (over 2,500 words) are split for the page view at block boundaries: on a 65,000-word
  single-file book, 8,390 elements instead of 72,850 and 23 ms first render instead of 245 ms.
- **Recording** rests between segments (*Recording pace*), because a running GPU job can't be
  interrupted and back-to-back synthesis starves the compositor. It rests longer under load (Compute
  Pressure API, or segments 1.6× slower than usual). CPU threads leave two cores free by default.

| State | Before | After |
|---|---|---|
| WebGPU voice loaded | 2,249 MB | 2,248 MB (the floor for this model) |
| After 20 s of natural voice | 2,368 MB | 2,062 MB |
| Second model loaded | 3,379 MB | 1,482 MB |
| After unload | n/a | 362–367 MB |
| Reloaded from Cache Storage | 2,214–3,162 MB | 2,239 MB, ready in 2.3 s |

Recordings avoid the model entirely: listening from one takes about 365 MB.

## Still open

- **Smaller weights.** Every figure above scales with them. Options to measure, each needing word-start
  error within a few ms of fp32 and the same clarity: mixed precision keeping the duration predictor in
  fp32 (q8c broke timing, probably by quantizing durations); the `.ort` format with
  `use_ort_model_bytes_directly`; external-data weights.
- **Read each opened file once.** It is read for `sha256Hex` and again by the loader.
- **Loaders run on the main thread** (`DOMParser`), so a large book blocks the UI while opening.
- **The main JS chunk is large;** lazy-loading the Lab and clean-up panels would speed first load.
- **The ONNX Runtime `.wasm` (29 MB) is in `dist` twice** (Vite's hashed copy and `voiceAssets()`'s).
  Only one is fetched; it costs disk and deploy size.
- The measurement script isn't in the repo; `tools/perf/memory.mjs` would make it a regression check.
