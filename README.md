# Reader

A web reader built to maximize comprehension at speed: RSVP, the real page, read-aloud and (later) AI clean-up,
all configurable. It builds on the experiments in [prototypes/](prototypes/README.md), which stay as the reference
implementation.

## Layout

| Path | What it is |
|---|---|
| [apps/web](apps/web) | The app: React + Vite, dockview workspace (Focal, Original, Library, Chapters, Settings panels), presets, command palette, remappable keys |
| [packages/core](packages/core) | Framework-free TS: EPUB/PDF/TXT/HTML loaders, the word stream and flags, reading timing and navigation. Ported from the prototypes and checked against them by golden tests |
| [packages/voice](packages/voice) | The `VoiceEngine` interface and the browser (Web Speech) engine with auto-pace and stall recovery |
| [packages/shared](packages/shared) | zod schemas shared by web and (later) server: settings layers, library records, the reserved summary record |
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
