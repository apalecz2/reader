# Reader

A web reader built to maximize comprehension at speed: RSVP, the real page, read-aloud and (later) AI clean-up,
all configurable. It builds on the experiments in [prototypes/](prototypes/README.md), which stay as the reference
implementation.

## Layout

| Path | What it is |
|---|---|
| [apps/web](apps/web) | The app: React + Vite, dockview workspace (Focal, Original, Library, Chapters, Settings panels), presets, command palette, remappable keys |
| [packages/core](packages/core) | Framework-free TS: EPUB/PDF/TXT/HTML loaders, the word stream and flags, reading timing and navigation. Ported from the prototypes and checked against them by golden tests |
| [packages/voice](packages/voice) | The `VoiceEngine` interface; browser voices (Web Speech); Kokoro natural voice: the scheduler (`KokoroVoice`, from focal_voice's natural.js), synthesis with exact word timings (`KokoroCore`, from tts.py), the phonemizer port, and synthesizers for a WebGPU/WASM worker, the voice server and a fallback chain |
| [packages/shared](packages/shared) | zod schemas shared by web and (later) server: settings layers, library records, the reserved summary record |
| [workers/voice](workers/voice/server.py) | The self-hosted voice server (Python): focal_voice's Kokoro engine behind the same API, for devices without WebGPU and as a backup |
| [tools/voice-assets](tools/voice-assets/export.py) | Exports the files the browser voice downloads (timed model, per-voice style tables) |
| [tools/voice-spike](tools/voice-spike) | Phase 1 measurement of Kokoro in the browser (onnxruntime-web on WebGPU/WASM) against the Python prototype |

## Commands

Requires Node 22+. Run from the repo root.

```sh
npm install
npm run dev -w @reader/web      # app at http://localhost:5173
npm test                        # unit + golden tests (Vitest)
npm run typecheck
npm run build                   # apps/web/dist
node apps/web/e2e/run.mjs       # end-to-end checks in installed Chrome (after build)
```

### Natural voice

Read aloud picks an engine automatically (Settings → Read aloud):

| Device | Engine |
|---|---|
| WebGPU, ≥ 4 GB memory | Kokoro in the browser (about 4× realtime on an M2). The voice server makes any passage that fails, and reads aloud while the model downloads |
| No WebGPU, voice server reachable | The voice server |
| Neither, pace ≤ 250 wpm | Kokoro in the browser on the CPU (WASM, about 1.7× realtime) |
| Otherwise | Browser voices |

Setup for development:

```sh
python3 tools/voice-assets/export.py      # model + voices → tools/voice-assets/out (served at /models/)
python3 workers/voice/server.py           # optional: the voice server; dev/preview proxy /voice-api to it
```

The browser engine downloads the 325 MB model once into Cache Storage. In production host
`tools/voice-assets/out` anywhere and set `VITE_VOICE_MODELS_URL`; run the voice server with
`--allow-origin <app origin>` if the app is served from another origin.

Phonemes in the browser come from espeak-ng compiled to WASM (`@echogarden/espeak-ng-emscripten`),
through the same `espeak_TextToPhonemes` call the Python prototype makes, so they match it exactly
(golden test: `packages/voice/test/espeak.test.ts`). Only the English data is shipped
(`packages/voice/assets/espeak-en.bin`, 0.9 MB); regenerate it with
`node packages/voice/scripts/make-espeak-en.mjs` after upgrading the package. espeak-ng is GPL-3.

### Voice spike

Needs the timed model from `prototypes/focal_voice/models/` and the Python venv in `tools/voice-spike/.venv`.

```sh
python3 tools/voice-spike/reference.py                         # native reference run
tools/voice-spike/.venv/bin/python tools/voice-spike/make_variants.py   # q8 / q8c model variants
npm run spike -w @reader/voice-spike                           # browser runs → tools/voice-spike/results/summary.md
```

## Conventions

- A word's index is its identity everywhere (RSVP, page highlight, voice, progress). Loaders must stay
  word-for-word identical to the prototypes; the golden tests enforce it.
- Books are identified by the SHA-256 of their file.
- Settings resolve as defaults → device → user → per-book.
- New capabilities register an implementation (a voice engine, a panel, a command) rather than changing callers.
