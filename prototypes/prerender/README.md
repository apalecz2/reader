# prerender

Render a book's natural voice (Kokoro) ahead of time, store it on this device as Opus, then listen from storage with the
voice model unloaded, at any pace, with the reader's pace and pause controls. Findings and numbers:
[docs/prerender-feasibility.md](../../docs/prerender-feasibility.md).

## Run

```
npm install                      # once, at the repo root (this folder uses the root's packages)
cd prototypes/prerender
npm run dev                      # http://localhost:5180/
```

- **Browser:** Chrome or Edge. It needs OPFS and WebCodecs, and WebGPU for fast rendering; it also works on the CPU (WASM).
- **Voice model:** served from `tools/voice-assets/out`, the same files the app uses. Set `READER_MODELS_DIR` to use another folder.
- **Voice server (optional):** to render with the voice server instead of the browser, run `workers/voice/server.py`. The page
  reaches it at `/voice-api` (default `http://127.0.0.1:8765`, or set `READER_VOICE_SERVER`).
- **Checks:** `npm run typecheck`, `npm test` (unit), `npm run e2e` (renders the sample in headless Chrome, then plays it
  back from storage at 600 wpm with the model unloaded).

## The page

1. **Book:** the built-in sample, or open an EPUB, PDF, TXT/MD or HTML file. This page runs on its own port, so it can't see
   the reader's library.
2. **Render:**
   - choose the engine (WebGPU, CPU, or the voice server), the voice, the Kokoro speed, and the format (Opus 16/24/32 kbps,
     or uncompressed WAV for comparison);
   - render, pause and resume;
   - live render speed, time left, size so far and projected size, with the speed split between the tab visible and hidden.
3. **Listen from storage:**
   - pace from 100 to 1,200 wpm;
   - match the set pace, smart pauses, pause length and word sync;
   - a readout of Kokoro speed and browser stretch;
   - a bar of the whole book showing what's rendered: click it to jump;
   - you can listen while it renders, and optionally use the live voice for parts not rendered yet.
   - Keys: Space play/pause, ←/→ sentence, ↑/↓ pace.
4. **Memory and storage:** whether the model is loaded, an in-page memory reading (not while rendering), storage used, Unload.
5. **Renders on this device:** size and speed of each, with Delete.

## How it's built

It imports the repo's packages as they are: `@reader/core` for loading books, `@reader/voice` for the synthesizers and
worker. Nothing in `apps/` or `packages/` is changed. As with the other prototypes, code that had to differ is copied.

| File | What it is |
|---|---|
| `src/main.tsx` | The page (React). |
| `src/book.ts` | Loads the sample or a file and cuts it into the player's segments, each keyed by a hash of its spoken words. |
| `src/codec.ts` | Opus encode/decode through WebCodecs (or 16-bit PCM). Measures and trims Chrome's 3.2 ms Opus delay. |
| `src/store.ts` | OPFS storage: `prerender/<bookId>/<voice>_<ks>_<format>/`, with `render.json` and one `<key>.seg` per segment. |
| `src/renderer.ts` | Renders forward from the listening position and wraps round. Follows playback when it jumps, pauses and resumes, and unloads the model when it stops. |
| `src/storedSynth.ts` | The `kokoro-cached` synthesizer: decodes stored segments for the player, adds the pause, and cuts at a word after a mid-sentence seek. |
| `src/kokoroVoice.ts` | **Copy** of `packages/voice/src/kokoro/kokoroVoice.ts`. It accepts audio made at a fixed Kokoro speed (`fixedKs`) and stretches from it. The changed lines are marked `prerender:`. |
| `src/timing.ts`, `src/kokoro.worker.ts`, `src/sample.ts` | Copies of the small pieces the player, worker and sample need. |

## Limits

- Chrome and Edge only: Safari can't write to OPFS from the page this way.
- No library and no clean-up marks (a separate origin). Inside the app, both would apply.
- The copied player drifts if `packages/voice`'s `KokoroVoice` changes. Shipping the feature means adding `fixedKs` there.
