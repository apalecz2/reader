# Reader

A web reader built to maximize comprehension at speed: RSVP, the real page, read-aloud and AI clean-up,
all configurable. It builds on the experiments in [prototypes/](prototypes/README.md), which stay as the reference
implementation.

What's built so far against the plan, and the phases still to come: [docs/roadmap.md](docs/roadmap.md).

## Layout

| Path | What it is |
|---|---|
| [apps/web](apps/web) | The app: React + Vite, dockview workspace (Focal, Original, Library, Chapters, Clean-up, Voice Lab, Saved speech, Settings panels), presets, command palette, remappable keys |
| [apps/server](apps/server) | The self-hosted reader server (Fastify): AI jobs (including `claude -p`) with progress over SSE and cancel. Later auth, library and sync |
| [packages/core](packages/core) | Framework-free TS: EPUB/PDF/TXT/HTML loaders, the word stream and flags, reading timing and navigation, chunks, the pacing curve, comprehension scoring. Ported from the prototypes and checked against them by golden tests |
| [packages/voice](packages/voice) | The `VoiceEngine` interface; browser voices (Web Speech); Kokoro natural voice: the scheduler (`KokoroVoice`, from focal_voice's natural.js), synthesis with exact word timings (`KokoroCore`, from tts.py), the phonemizer port, and synthesizers for a WebGPU/WASM worker, the voice server and a fallback chain; saved speech (render ahead, Opus in OPFS, playback with live fallback) |
| [packages/ai](packages/ai) | The skip-clean pipeline ported from skip_marker (rules, prompts, validation, processors), model providers (Anthropic SDK, OpenAI-compatible, `claude -p` in `@reader/ai/node`), profiles, the task registry, direct and server transports, the eval CLI |
| [packages/shared](packages/shared) | zod schemas shared by web and server: settings layers, library records, AI profiles and job API, the reserved summary record |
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
npm run server                  # the reader server at http://127.0.0.1:8787 (dev/preview proxy /api to it)
```

### Clean-up (skips and rewordings)

Opening a book runs the free rules (page numbers, URLs, note markers, abbreviations). **AI clean**
in the Clean-up panel runs the `skip-clean` task with a profile:

- **In this browser** with your own key (Settings → Clean-up & AI). The key stays in this browser's storage
  and is sent only to the provider.
- **On the reader server**, including `claude -p` under the server operator's Claude Code sign-in.
  The browser submits a job (`POST /v1/jobs`) and streams its progress.

Proposals arrive as pending marks: struck through (skips) or underlined (rewordings) on the Original
page. Accept or reject them one at a time, by category or all at once, with undo. Edit "Spoken as" to
change a rewording. Reading and read-aloud use only accepted marks. Skip maps are saved per book and
re-anchor if the text moves.

Server environment (see `apps/server/src/config.ts`): `READER_HOST` (default 127.0.0.1), `READER_PORT`
(8787), `READER_OWNER_TOKEN` (required unless loopback; enter it in Settings), `READER_ALLOW_ORIGIN`,
`READER_PROFILES` (a JSON file replacing the default profiles), `READER_JOB_CONCURRENCY` (2),
`READER_CLAUDE_CONCURRENCY` (1), `ANTHROPIC_API_KEY` / `GEMINI_API_KEY` for server-held keys.
In dev, set `READER_SERVER` to point the web app's `/api` proxy elsewhere.

Eval against hand-labelled fixtures (default `prototypes/skip_marker/eval/fixtures`):

```sh
npm run eval -w @reader/ai                                         # rules only
npm run eval -w @reader/ai -- --profile claude-cli-haiku           # claude -p on this machine
npm run eval -w @reader/ai -- --server http://127.0.0.1:8787 --profile claude-cli-haiku   # as a server job
npm run eval -w @reader/ai -- --profile anthropic-haiku            # needs ANTHROPIC_API_KEY
```

### Reading options

Settings → Reading (keys in brackets):

- **View** [G]: one word or chunk at a time (Focal), or **guided scroll**, where the text scrolls past a
  reading line with the current words highlighted.
- **Words at a time** [C]: up to 4. Chunks are a fixed split of each sentence, so they stay the same however
  you get there. They never cross a sentence end or a skipped word, and can break at commas.
- **Word style**: the focus letter in colour, bold word starts, or plain.
- **Pacing curve**: extra time for rare words, from a built-in list of common English words and how often a
  word appears in the book. It is centred so the book's average pace is unchanged. Long words get extra
  time too.
- **Speed training**: the pace rises from one wpm to another over minutes of actual reading.

### Voice Lab

Measures how fast you can follow, and with which voice setup [L, or the Lab layout]:

- **Calibrate**: short passages at rising paces, heard, read or both. Each one is followed by a recall
  question and/or typing back its last sentence (scored by word error rate). The run stops after two misses
  in a row, and your **ceiling** is the fastest pace you still followed.
- **Compare**: a blind A/B test of two setups (voice, speed split, pauses) at one pace.
- **Profile**: your ceilings, a comfortable pace (85% of the ceiling), the voice to use at each pace, and
  a button to train toward your ceiling. Until you have results, the voice suggestions come from the
  clarity tests.

Results stay on this device (`reader:speed-profile`). Scoring goes through a `Scorer` interface
(`apps/web/src/lab/scoring.ts`), so automatic Whisper scoring can be added later.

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

The default voice is **am_eric**, the clearest at speed in the clarity tests: 18% word errors at 600 wpm,
against 34% for af_heart. Kokoro speaks at up to 1.3× and the browser stretches the rest, up to 2.4×. Both
the split and the pauses between sentences can be changed (Settings → Read aloud, or compared in the
Voice Lab).

The browser engine downloads the 325 MB model once into Cache Storage. While it is loaded, it holds about
2 GB of memory, mostly ONNX Runtime's WASM heap and GPU buffers (see [docs/performance.md](docs/performance.md)).
So only one model is loaded at a time, and it is freed after 5 idle minutes
(Settings → Read aloud → *Free voice memory when idle*, or *Unload now*). It loads again from the device in
about 3 s. The voice chip in the top bar, and a panel over the reader, show each loading step with its
progress: downloading, reading from this device, preparing the GPU, warming up. In production host
`tools/voice-assets/out` anywhere and set `VITE_VOICE_MODELS_URL`; run the voice server with
`--allow-origin <app origin>` if the app is served from another origin.

Phonemes in the browser come from espeak-ng compiled to WASM (`@echogarden/espeak-ng-emscripten`),
through the same `espeak_TextToPhonemes` call the Python prototype makes, so they match it exactly
(golden test: `packages/voice/test/espeak.test.ts`). Only the English data is shipped
(`packages/voice/assets/espeak-en.bin`, 0.9 MB); regenerate it with
`node packages/voice/scripts/make-espeak-en.mjs` after upgrading the package. espeak-ng is GPL-3.

### Saved speech

A book's natural voice can be saved on the device and played from there (the **Saved speech** panel, or
the command *Save speech for this book*). Listening from saved speech needs no voice model, so about 2 GB
less memory and no loading wait, and it plays at any pace on devices too slow to speak live. Design and
measurements: [docs/prerender-feasibility.md](docs/prerender-feasibility.md).

- **Saving** runs in the tab, from the reading position to the end of the book, then wraps round to the
  start. It can be paused and resumed, and it follows playback when playback reaches a part that isn't
  saved yet. The model is freed when saving stops, unless the reader is listening live from it.
- **Storage:** one file per segment (about a sentence) in the origin private file system, as Opus
  (24 kbps by default: about 63 MB for a 90,000-word novel). Each segment is keyed by its spoken words. So
  accepting a clean-up mark only re-saves the segments it changes, and pause settings never require a new
  copy, because pauses are added at playback.
- **Playback:** when the open book has speech saved for the chosen voice, read aloud plays from it
  (Settings → *Play saved speech*), stretched to the set pace from the Kokoro speed it was saved at. Parts
  not saved yet are read by the live natural voice. With Automatic on a device with no live natural
  voice, reading switches to the next engine at the first unsaved part.
- Each voice × Speed-up (Kokoro speed) × quality is saved separately. Removing a book from the library
  deletes its saved speech. Needs OPFS and WebCodecs (Chrome, Edge).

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
- AI work is a task (`registerTask`) run through a transport; new providers register with `registerProvider`.
  Browser code never imports `@reader/ai/node`.
- New capabilities register an implementation (a voice engine, a panel, a command) rather than changing callers.
