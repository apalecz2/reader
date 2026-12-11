# Browser memory and performance: findings

Measured on 2026-12-06 on an M2 Mac, using the production build in headless Chrome with WebGPU. The memory figures are macOS `footprint`, the physical memory each Chrome process really uses, summed across processes by type. The measurement script is described in the [appendix](#appendix-how-this-was-measured).

## Status: the quick wins are done

Changes 1–3 and the small items in change 5 were made on 2026-12-06, together with a voice-status display. Each item lists the files it touched.

**Memory**
- **Idle unload.** The model unloads after a set idle time (Settings → Read aloud → *Free voice memory when idle*, default 5 min, or *Never*). Settings also has an *Unload now* button. Files: `WorkerSynth` (`unload`, `setIdleUnload`) and `apps/web/src/voice/engines.ts`.
  - It never unloads while the model is loading or while requests are in flight.
  - It doesn't unload automatically when the browser can't store the model, as in a private window, because reloading would mean downloading 325 MB again.
- **One model at a time.** Loading one model worker unloads the other (`beforeLoad`). Switching the reader to an engine that doesn't use a model unloads it (`releaseUnusedModels`). The CPU fallback inside the WebGPU worker is gone; the voice server, through `ChainSynth`, and the player's engine fallback cover failed passages.
- **One copy of the model.** The download streams straight into Cache Storage and is read back once into a single buffer, so no copy is made for the cache. The buffer is dropped as soon as the session exists. If storage has no room for the model, the worker skips the cache and downloads straight into memory, instead of failing partway and downloading twice.
- **WAV in the worker.** The worker sends 16-bit WAV instead of Float32 samples, so the page doesn't encode on its main thread and half as many bytes are transferred.
- **Audio cache.** It now holds at most 180 s of audio (about 8.6 MB) as well as at most 48 segments. The Voice Lab's cache is cleared when its panel closes.
- **PDF.** Pages you've left get `page.cleanup()`, old canvases are freed at once, and the canvas scale is capped at 2× instead of 3×.
- **EPUB.** Image blob URLs are counted per rendered section and released when the last section using them leaves the view. Assets used by stylesheets, such as fonts, stay.

**Status display**

`apps/web/src/voice/voiceStatus.tsx` describes the voice's state for every place that shows it:
- a chip in the top bar ("Voice 37%", "Voice ready", "Voice unloaded");
- a panel over the reader while the voice loads, so a wait after Play explains itself, e.g. "Downloading the voice model · 135 of 326 MB";
- the pace readout ("loading 37%");
- Settings, which shows each step with a progress bar.

The worker reports every step: download or reading from this device (with byte counts), creating the session, and warming up.

**Results:** the same scenarios as below, with the same method.

| State | Before | After |
|---|---|---|
| WebGPU voice loaded | 2,249 MB | 2,248 MB (the floor for this model, see change 4) |
| After 20 s of natural voice | 2,368 MB | 2,062 MB (the model buffer has been collected) |
| Second model loaded (CPU after WebGPU) | 3,379 MB | **1,482 MB** (the first one unloads) |
| After *Unload now*, or the idle time | n/a | **362–367 MB** |
| WebGPU voice reloaded from Cache Storage | 2,214–3,162 MB | 2,239 MB, ready in 2.3 s |

**Tests:**
- `packages/voice/test/workerSynth.test.ts` covers:
  - the loading steps and WAV results;
  - idle unload, including never unloading while loading or busy;
  - unloading mid-load;
  - the single-model hook;
  - freeing the worker on failure.
- Six new e2e checks: the chip; unloading frees the model; the loading panel shows progress; the model reloads; loading a second model unloads the first.

**Reading path (2026-12-08)**
- **Long files are split for the page view.** A section over `MAX_SECTION_WORDS` (2,500) is cut into parts at block boundaries (`packages/core/src/loaders/html.ts`), wrapped in copies of its containers so the book's CSS still matches. The parts' words must equal the whole section's, or it isn't split. Measured on a 65,000-word single-file book: 8,390 elements in the page view instead of 72,850, first render 23 ms instead of 245 ms, highlighting a word 0.06 ms instead of 0.5 ms (worst 0.4 ms instead of 9 ms).
- **Compact PDF word boxes.** `PdfBook.rects` is one `Float32Array` with `rectStart` offsets (`wordRects(book, i)`), about 5× smaller.
- **The Speech panel's coverage strip** redraws when the marker moves (1/2000 of the book), not on every word. It drew every segment of the book per word, even with its tab hidden.
- **The clean-up blocks cache** no longer keeps the previous book alive after another is opened.
- **EPUB loading** no longer parses every linked stylesheet into per-section sizing rules that nothing read.

**Not done:**
- Change 4 (smaller weights). It needs the timing gate.
- Reading each opened file once. The duplicate is a temporary copy of the book file, tens of MB at most.
- The two "found along the way" items at the end.

## Summary (measured before the changes)

The excessive memory comes almost entirely from **the Kokoro voice model**. The rest of the app, including a book open in the reader and the page view, uses about 230 MB. Once the in-browser natural voice loads, that rises to about 2.2 GB, and up to 3.4 GB if a second copy of the model is loaded.

Most of that cost comes from ONNX Runtime and the fp32 model, not from our own code. Several things on our side make it worse or keep it around longer than needed, and those can be fixed without redesigning anything. The changes below are ordered by how much memory they save for the effort.

| State | Total | Page process (includes the voice worker) | GPU process |
|---|---|---|---|
| App open, no book | 201 MB | 91 MB | 36 MB |
| Small EPUB open | 226 MB | 100 MB | 54 MB |
| **WebGPU voice loaded** | **2,249 MB** | **1,334 MB** | **839 MB** |
| After 20 s of natural voice | 2,368 MB | 1,390 MB | 885 MB |
| **WASM voice also loaded** (Lab A/B, switching engines) | **3,379 MB** | **2,412 MB** | 872 MB |
| WebGPU voice reloaded from Cache Storage | 2,214–3,162 MB | 1,347–2,300 MB | 777 MB |

The last row is a range because two runs gave 2.2 GB and 3.1 GB. The higher run probably still held memory from before the reload.

### Where the 2 GB goes

These figures are for the WebGPU engine, with the 325 MB fp32 model:

- **About 760 MB: ONNX Runtime's WebAssembly heap.** I measured it at 758 MB right after the session was created. ONNX Runtime copies the model bytes into WASM memory and builds the weight tensors there before uploading them to the GPU. WebAssembly memory can grow but **never shrinks**, so this peak stays for as long as the worker lives, even though the weights now live on the GPU.
- **About 800 MB: GPU buffers.** These hold the weights plus ONNX Runtime's cache of intermediate buffers. On Apple silicon this is ordinary RAM.
- **About 325 MB: the model `ArrayBuffer` in the worker's JavaScript heap.** It is kept for the whole session because a closure holds it (see change 3).
- **The rest:** espeak-ng (about 20 MB), the voice style tables, and decoded audio.

### Things I tried that made no difference

Each was tried once and measured. Totals stayed within ±20 MB.

- `enableCpuMemArena: false` and `enableMemPattern: false` in the session options.
- `graphOptimizationLevel: 'basic'` instead of `'all'`.
- Releasing the model `ArrayBuffer` after the session is created. It's still worth doing, but the worker only collects garbage when it gets round to it, so the saving didn't appear within the measurement window.

All the experiments have been reverted. The code is as committed.

---

## Recommended changes, in order of value

### 1. Unload the voice worker when it isn't in use. Saves about 2 GB while idle; small change

`WorkerSynth` already has `dispose()`, which terminates the worker. Terminating it is the only way to get the WASM heap back. Reloading from Cache Storage took **2.3–3.0 s** in the measurements, which is acceptable after a long pause.

- Terminate the worker after a period without read-aloud, for example 5 minutes paused or with read-aloud off. It should also go when the book is closed and when read-aloud is turned off.
- When Automatic or the user moves to a different engine, dispose the worker that is no longer used.
- Prepare the model again on the next Play. The existing "loading" status already covers the wait.
- Make the idle time a setting, with "Never" as an option, for anyone who prefers instant start to memory.

### 2. Never run two copies of the model. Saves about 1 GB per extra copy; small change

The app loads a second full model, adding **about 1 GB**, in three cases:

- **Two workers.** `kokoro-web` and `kokoro-wasm` each have their own worker. Both stay loaded if:
  - you switch engines in Settings;
  - Automatic falls back after a failure;
  - a Voice Lab A/B compares a WebGPU setup with a CPU one.

  Measured: going from 2.4 GB to 3.4 GB.
- **A second session in the same worker.** In `worker.ts`, `FallbackRunner` creates a WASM session inside the WebGPU worker the first time a passage fails. That adds a second model to the same WASM heap, which then never shrinks.

Fixes:
- Dispose the other worker before preparing a new one (change 1 covers this).
- Remove the in-worker WASM fallback. `ChainSynth` already falls back to the voice server for a failed passage, and Automatic moves on to another engine after repeated failures.
- In the Lab's A/B mode, either compare only configurations on the same engine, or play both sides on one engine. The A/B variables (voice, speed split, pauses) don't depend on the engine.

### 3. Stop keeping and copying the model bytes. Saves 325 MB steady and up to about 650 MB at peak; small change

These fixes are in `packages/voice/src/kokoro/worker.ts`:

- **Don't hold the model after the session is created.** The `create` closure that `FallbackRunner` captures keeps the 325 MB `model` buffer alive for the whole session. Removing the fallback (change 2), or letting it read the model from Cache Storage again, releases it.
- **Stop making three copies on the first download.** On a cache miss, `fetchCached` holds the bytes three times at once, about 975 MB at peak:
  1. the downloaded chunks;
  2. the joined `all` buffer;
  3. `buf.slice(0)` for `cache.put`.

  Instead, store the response with `cache.put(url, response.clone())`, or by teeing the stream, and stream the other copy into one Uint8Array sized from `Content-Length`. That leaves one copy.

### 4. Make the model's weights smaller. Saves roughly half of everything above; medium effort, needs a timing check

Every figure in this document scales with the weights. Not committed to the plan, these are options to measure:

- **Mixed precision:** quantize or fp16 only the decoder and vocoder, and keep the duration predictor in fp32. The spike found that q8c broke timing. That is most likely because the duration outputs were quantized, and word timing comes only from those outputs.
- **ONNX Runtime's `.ort` format** with the session options `session.use_ort_model_bytes_directly` and `session.use_ort_model_bytes_for_initializers`. These are meant to let initializers use the model bytes directly instead of a second copy in the heap. I haven't verified that this applies with the WebGPU execution provider.
- **External-data weights** (`externalData` in the session options), in case the WebGPU provider can upload them without first building them in the WASM heap. Also unverified.

Each option has to pass the same gate as the spike: word-start error within a few ms of the fp32 model, and the same clarity.

### 5. Smaller items. Tens of MB each

**Voice audio**
- **Bound the audio cache by duration, not count.** Each `KokoroVoice` keeps up to 48 segments as WAV blobs (`MAX_CACHE`).
  - The player and the Voice Lab have separate engine sets, so up to 96 are cached.
  - Memory rose by about 120 MB over 20 s of playback (page process +56 MB, GPU process +46 MB, plus the audio service), some of which is playback buffers.
  - A limit of about 3 minutes of audio per engine, with the Lab's cache cleared when the panel closes, would keep this small.
- **Encode WAV in the worker.** `WorkerSynth` currently receives Float32 audio and encodes WAV on the main thread. Sending WAV bytes instead would halve what is transferred (16-bit instead of 32-bit samples) and keep the encoding off the main thread. This saves main-thread time more than memory.

**PDF**
- **Release page resources.** `PdfView.render` never calls `page.cleanup()` on pages it has finished with, so pdf.js keeps each viewed page's operator list and decoded images. Memory grows over a long PDF read.
- **Smaller canvases.** Lowering the canvas scale cap from 3× to 2× saves a lot. A full-width page at 3× is about 35 MB of canvas, against about 16 MB at 2×. Setting the old canvas to `width = 0` frees it at once instead of at the next garbage collection.
- **Compact word boxes.** `rects: number[][]` holds one JavaScript array per word. Storing a flat `Float32Array` plus an offsets array would be about 5× smaller: roughly 25 MB down to 5 MB for a 300,000-word PDF.
- **Read the file once.** `openFile` reads the whole file twice: once for `sha256Hex` and once in the loader. Reading it once and passing the bytes to both avoids a temporary duplicate.

**EPUB**
- **Revoke unused image URLs.** `BookView` keeps a blob URL for every image or font it has used until the book closes. Image-heavy books build these up as you scroll. Revoking the URLs of sections dropped from the view (beyond `MAX_SECTIONS`) would fix that.

---

## Not memory, but found along the way

- **Book loaders run on the main thread,** because the HTML parsing uses `DOMParser`. A large EPUB or PDF blocks the UI while it opens. The roadmap said they ran in a worker; that's now corrected. Moving them would need a worker-safe HTML parser. That is a moderate change, worth doing if opening big books feels slow.
- **The main JavaScript chunk is 1.6 MB.** Lazy-loading the AI providers and the Settings, Lab and Review panels would speed up first load.
- **The 29 MB ONNX Runtime `.wasm` is in `dist` twice:** once hashed by Vite and once copied by `voiceAssets()`. Only one is fetched, so this affects disk and deploy size only.
- **Recording can freeze the computer.** A browser can't reserve part of the GPU for other apps, and a GPU job that is running can't be interrupted, so running Kokoro back to back starves the compositor. Recording now rests between segments (`packages/voice/src/saved/pacing.ts`). Settings → Read aloud → *Recording pace* sets how much: Gentle (the default) works about 35% of the time, Balanced about 65%, Full speed 100%. With *Slow down when the computer is busy* on, it rests longer when the Compute Pressure API (Chromium only, CPU only) reports serious or critical load, or when segments take 1.6× longer than usual for their length. A segment that playback is waiting for is made without resting. The model's CPU threads now leave two cores free by default (`cpuThreads`, 0 = automatic), instead of using up to four whatever the core count.

## Is a redesign needed?

No. Changes 1–3 are local to `worker.ts`, `engines.ts` and the player and Lab. Together they would bring the app back to about **230 MB when not reading aloud**, and keep it at **about 1.6–1.9 GB while reading aloud**. That second figure is the floor for this model on ONNX Runtime Web. Getting under it means changing the model (change 4), not the app's architecture. The other way to avoid it entirely already exists in the design: the voice server or pre-rendered audio (Phase 5), with no model in the browser.

## Appendix: how this was measured

- Build with `npm run build -w @reader/web`, then serve it with `npx vite preview --port 4185` in `apps/web`.
- The script uses Playwright to start Chrome headless with `--enable-unsafe-webgpu`. It:
  1. opens the e2e EPUB fixture;
  2. runs `prepare()` for an engine;
  3. plays for 20 s;
  4. at each stage, adds up `footprint` across Chrome's process tree, by process type.
- To size the WASM heap, the worker was temporarily patched to record each `WebAssembly.Memory` it created and log its size after the session was created.
- The script is not in the repo. If these measurements should be repeatable, it could become `tools/perf/memory.mjs` and act as a check that memory doesn't regress.
