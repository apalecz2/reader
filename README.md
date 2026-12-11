# Reader

A web reader built to maximize comprehension at speed: RSVP, the real page, read-aloud and AI clean-up,
all configurable. It builds on the experiments in [prototypes/](prototypes/README.md), which stay as the reference
implementation.

What's built so far against the plan, and the phases still to come: [docs/roadmap.md](docs/roadmap.md).

## Layout

| Path | What it is |
|---|---|
| [apps/web](apps/web) | The app: React + Vite. A Library page, and a dockview workspace on one book (Focal, Original, Chapters, Clean-up, Recording, Voice Lab, Settings panels), presets, command palette, remappable keys |
| [apps/server](apps/server) | The reader server (Fastify): serves the app, keeps the library (books, clean-ups, recordings; SQLite + files), runs AI jobs through claude-runner with progress over SSE, and proxies the voice server |
| [packages/core](packages/core) | Framework-free TS: EPUB/PDF/TXT/HTML loaders, the word stream and flags, reading timing and navigation, chunks, the pacing curve, comprehension scoring. Ported from the prototypes and checked against them by golden tests |
| [packages/voice](packages/voice) | The `VoiceEngine` interface; browser voices (Web Speech); Kokoro natural voice: the scheduler (`KokoroVoice`, from focal_voice's natural.js), synthesis with exact word timings (`KokoroCore`, from tts.py), the phonemizer port, and synthesizers for a WebGPU/WASM worker, the voice server and a fallback chain; recordings (render ahead, Opus segments on the server with a device cache, playback with live fallback) |
| [packages/ai](packages/ai) | The skip-clean pipeline ported from skip_marker (rules, prompts, validation, processors), the claude-runner provider and profiles (`@reader/ai/server`), the task registry, the server transport, the eval CLI |
| [packages/shared](packages/shared) | zod schemas shared by web and server: settings layers, the library API (documents, clean-ups, recordings), AI profiles and job API |
| [workers/voice](workers/voice/server.py) | The voice server (Python): focal_voice's Kokoro engine on the CPU for devices without WebGPU. Loads on first use, unloads when idle |
| [deploy](deploy/compose.yml) | Docker Compose for the home server: the reader and the voice server |
| [tools/voice-assets](tools/voice-assets/export.py) | Exports the files the browser voice downloads (timed model, per-voice style tables) |
| [tools/render](tools/render) | Renders recordings on the desktop's NVIDIA GPU (ONNX Runtime with CUDA) and stores them on the server, identical to the browser's; see [Rendering on the desktop](#rendering-on-the-desktop) |
| [tools/voice-spike](tools/voice-spike) | Phase 1 measurement of Kokoro in the browser (onnxruntime-web on WebGPU/WASM) against the Python prototype |

## Running

There are two setups: the **home server**, which is how the app is used, and **development**.

### Home server (Docker + Tailscale)

One server keeps everything: books, their clean-ups, recordings and reading positions. Every device
opens the same library in the browser. The desktop's GPU does the heavy voice work in its browser
(WebGPU); other devices play its recordings, or use the server's CPU voice as a fallback. AI clean-up goes
from the reader server to your [claude-runner](#ai-clean-up-through-claude-runner) service.

```sh
cd deploy
mkdir -p secrets && printf '%s' '<reader key>' > secrets/claude_runner_key   # see below
docker compose up -d --build
# once: the voice model for the server, then the files the browser voice downloads
docker compose run --rm reader-voice python -m focal_voice.download_models
docker compose run --rm -v reader_web-models:/web-models reader-voice python tools/voice-assets/export.py --out /web-models --copy
# serve it on the tailnet with HTTPS (WebGPU, the device cache and recording need a secure origin)
tailscale serve --bg --https=443 http://127.0.0.1:8787
```

Then open `https://<server>.<tailnet>.ts.net`. There is no login: the port is published on 127.0.0.1
only, and Tailscale decides who can reach it. Back up the `reader_data` volume (`reader.db` and the
`docs/` folder).

| Service | What it does | Limits |
|---|---|---|
| `reader` | The app, the library API (`/api/v1`), AI jobs, `/models/`, and `/voice-api` proxied to the voice server | Joins the external `services` network to reach `claude-runner:8000` |
| `reader-voice` | Kokoro on the CPU, for devices without WebGPU. The model loads on the first request and its process ends after 2 idle minutes, so it holds no memory between uses | `cpus: 2`, `mem_limit: 3g`, 2 threads at low priority, one segment at a time; not published |

Reader server environment (`apps/server/src/config.ts`): `READER_HOST` (127.0.0.1; 0.0.0.0 in the
image), `READER_PORT` (8787), `READER_DATA_DIR` (`data`), `READER_WEB_DIR` (`apps/web/dist`),
`READER_MODELS_DIR`, `READER_VOICE_URL`, `CLAUDE_RUNNER_URL`, `CLAUDE_RUNNER_KEY` or
`CLAUDE_RUNNER_KEY_FILE`, `READER_PROFILES` (a JSON file replacing the default AI profiles),
`READER_JOB_CONCURRENCY` (1).

Voice server options (`workers/voice/server.py --help`): `--unload-after` (120 s), `--threads` (2),
`--queue` (8 waiting requests, then 503), `--nice` (10), `--provider` (`cpu` in the image), `--preload`.

### Development

Requires Node 24+ (the library database uses `node:sqlite`). Run from the repo root.

```sh
npm install
READER_DATA_DIR=./.data npm run server   # the reader server at http://127.0.0.1:8787
npm run dev                              # the app at http://localhost:5173 (proxies /api and /voice-api)
python3 workers/voice/server.py          # optional: the voice server (needs prototypes/focal_voice requirements)
python3 tools/voice-assets/export.py     # optional: model files for the browser voice (served at /models/)
npm test                                 # unit + golden tests (Vitest)
npm run typecheck
npm run build                            # apps/web/dist (npm run server then serves it too)
node apps/web/e2e/run.mjs                # end-to-end checks in installed Chrome (after build)
```

For AI clean-up in development, set `CLAUDE_RUNNER_URL` and `CLAUDE_RUNNER_KEY` to a claude-runner you
can reach. Without them, AI clean-up says it isn't configured and the free rules still work. In dev, set
`READER_SERVER` / `READER_VOICE_SERVER` to point Vite's proxies elsewhere.

### Library, clean-ups and recordings

The **Library** page lists your books. A book can have any number of **clean-ups** (sets of skips and
rewordings) and **recordings** (its natural voice, rendered ahead). Each recording belongs to one
clean-up, or to none. Pick which clean-up and recording to load on the book's card, or later in the
workspace's top bar; neither is needed to read. The workspace opens one book at a time at
`/read/<book>?c=<clean-up>&r=<recording>`, and the last choices and reading position are kept on the
server, so every device continues where you left off.

Devices cache the books, clean-ups and recording segments they've opened. When the server can't be
reached, cached books still open, read-only.

### Clean-up (skips and rewordings)

Adding a book runs the free rules (page numbers, URLs, note markers, abbreviations) in the browser and
saves the result as its first clean-up, "Rules". **AI clean** in the Clean-up panel runs the `skip-clean`
task as a job on the reader server, into a new clean-up or the loaded one. The browser submits the job
(`POST /api/v1/jobs`) and streams its progress.

What a clean-up does is set by a preset at the top of the Clean-up panel (or your own categories under ⋯):

- **Trim clutter** (default): skips what isn't part of the flowing text (page numbers, headers, notes,
  captions, contents, index, links) and rewords only the few forms that read badly.
- **Read aloud in full**: the same skips, plus the `spoken` category, so everything is written out as
  you'd say it: abbreviations and titles ("Dr." → "Doctor"), money, units, percentages, ordinals, decades
  and symbols by rule, and years, ranges, "St." and roman numerals in names by the AI. In this mode
  a rewording may add the full words a short form stands for, and AI runs send whole blocks in
  60k-character parts, since there are many more marks.

Proposals arrive as pending marks: struck through (skips) or underlined (rewordings) on the Original
page. Accept or reject them one at a time, by category or all at once, with undo. Edit "Spoken as" to
change a rewording. Reading and read-aloud use only accepted marks. Changes save to the server as you go
(a stale copy is refused, then reloaded), and marks re-anchor if the text moves.

#### AI clean-up through claude-runner

The reader server sends every model call to claude-runner (`POST /v1/run` with `X-Runner-Key`), the
service on your server that owns the Claude sign-in. The reader never holds an API key, and there is no
AI in the browser. On the claude-runner side:

- Add a profile `reader-clean` to its `profiles.yaml` with no tools (`tools: ""`): the reader asks for
  structured output only (`json_schema`).
- Add the reader as a client: `python add_client.py reader --profiles reader-clean`, and put the key it
  prints in `deploy/secrets/claude_runner_key`.

The reader offers two profiles, **Claude Haiku** (`runner-haiku`) and **Claude Sonnet**
(`runner-sonnet`), both on `reader-clean`. A usage limit (429) is retried after the time claude-runner
gives, if that is within 5 minutes.

Eval against hand-labelled fixtures (default `prototypes/skip_marker/eval/fixtures`):

```sh
npm run eval -w @reader/ai                                                    # rules only
CLAUDE_RUNNER_URL=… CLAUDE_RUNNER_KEY=… npm run eval -w @reader/ai -- --profile runner-haiku
npm run eval -w @reader/ai -- --server http://127.0.0.1:8787/api --profile runner-haiku   # as a server job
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
| No WebGPU, voice server reachable | The voice server (it may be asleep: the first words then take a few seconds) |
| Neither, pace ≤ 250 wpm | Kokoro in the browser on the CPU (WASM, about 1.7× realtime) |
| Otherwise | Browser voices |

The default voice is **am_eric**, the clearest at speed in the clarity tests: 18% word errors at 600 wpm,
against 34% for af_heart. Kokoro speaks at up to 1.3× and the browser stretches the rest, up to 2.4×. Both
the split and the pauses between sentences can be changed (Settings → Read aloud, or compared in the
Voice Lab).

The browser engine downloads the 325 MB model once into Cache Storage. While it is loaded, it holds about
2 GB of memory, mostly ONNX Runtime's WASM heap and GPU buffers (see [docs/performance.md](docs/performance.md)).
So only one model is loaded at a time, and it is freed after 5 idle minutes
(Settings → Read aloud → *Free voice memory when idle*, or *Unload now*). It loads again from the device in
about 3 s. The voice chip in the top bar, and a panel over the reader, show each loading step with its
progress: downloading, reading from this device, preparing the GPU, warming up. The reader server serves
the model files at `/models/` (`READER_MODELS_DIR`).

Phonemes in the browser come from espeak-ng compiled to WASM (`@echogarden/espeak-ng-emscripten`),
through the same `espeak_TextToPhonemes` call the Python prototype makes, so they match it exactly
(golden test: `packages/voice/test/espeak.test.ts`). Only the English data is shipped
(`packages/voice/assets/espeak-en.bin`, 0.9 MB); regenerate it with
`node packages/voice/scripts/make-espeak-en.mjs` after upgrading the package. espeak-ng is GPL-3.

### Recordings

A recording is a book's natural voice rendered ahead and kept on the server (the **Recording** panel, the
*Recording* picker's *New recording…*, or the command *Record this book*). Listening from a recording needs
no voice model, so about 2 GB less memory and no loading wait, and it plays at any pace on devices too slow
to speak live, such as a phone. Design and measurements: [docs/prerender-feasibility.md](docs/prerender-feasibility.md).

- **Recording** runs in the browser tab on this device, never on the voice server: on the desktop's GPU
  (WebGPU), or on the CPU in the browser. It goes from the reading position to the end of the book, then
  wraps round to the start, can be paused and resumed, and follows playback when playback reaches a part
  that isn't recorded yet. The model is freed when recording stops, unless the reader is listening live.
- **Storage:** one file per segment (about a sentence) on the server, as Opus (24 kbps by default: about
  63 MB for a 90,000-word novel), cached on each device that plays it. Each segment is keyed by its spoken
  words, so after the clean-up changes only the changed segments are missing (*Record* fills them, *Remove
  unused* deletes the old ones), and pause settings never need a new recording, because pauses are added
  at playback.
- **Playback:** with a recording loaded, read aloud plays from it, stretched to the set pace from the
  Kokoro speed it was made at. Parts not recorded yet are read by the live voice.
- A recording's voice, Speed-up (Kokoro speed) and quality are fixed when it is made. Deleting its
  clean-up or its book deletes it. Needs WebCodecs with Opus (Chrome, Edge).
- For speed, render on the desktop instead: see [Rendering on the desktop](#rendering-on-the-desktop).

### Rendering on the desktop

[tools/render](tools/render) makes a recording from the command line on an NVIDIA GPU. On an RTX 2060 Super
it runs at about **19× realtime**, about 5,500 words a minute, so roughly 18 minutes for a 90,000-word novel.
Recording in the browser ran at about 4–5× realtime on WebGPU, measured on an M2. It writes to the same recording the reader would, so
a recording started in the browser can be finished here and the other way round, and every device plays it
as usual.

How it stays identical to the browser:
- **Same code:** it reads the book, applies the clean-up and cuts segments with the app's own code, in
  headless Chrome, so segment keys match the reader's exactly.
- **Same encoder:** Opus is encoded by Chrome's own WebCodecs encoder, so the codec delay the player trims
  is the same.
- **Same phonemes and timings:** these come from the browser's code (`KokoroCore`). Only the model runs
  natively, on ONNX Runtime with CUDA.
- **Measured:** against a recording made on WebGPU, word starts match within 1 ms.

Setup, once (Windows paths shown; it needs Google Chrome, Python 3.11+ and an NVIDIA driver):

```sh
cd tools/render
python -m venv py/.venv
py/.venv/Scripts/python -m pip install -r py/requirements.txt   # brings CUDA 12 + cuDNN as pip packages
```

The voice model (326 MB) is downloaded from the server's `/models/` on first use and kept in
`%LOCALAPPDATA%/reader-render/models`.

```sh
npm run render -w @reader/render -- list                       # documents, clean-ups and recordings
npm run render -w @reader/render -- zarathustra --dry-run      # what it would render (id, id prefix or title)
npm run render -w @reader/render -- zarathustra                # render the rest; Ctrl-C stops, run again to resume
npm run check  -w @reader/render -- zarathustra                # compare with segments the browser stored
npm run bench  -w @reader/render                               # speed and timing per backend
```

- **Options:** `--cleanup <id>` or `--no-cleanup` (default: the clean-up last used in the reader),
  `--voice` (am_eric), `--ks` (1.3), `--format` (opus24), `--from-word`, `--limit <segments>`, `--jobs`,
  `--backend auto|cuda|cpu|dml` and `--server` (default `$READER_SERVER`). The defaults match a recording
  started in the reader with default settings.
- **Safety check:** if a recording with these settings already exists, at least 90% of its stored keys must
  match this reading of the book, or nothing is rendered.
- **Backends:** `auto` uses CUDA, else the CPU (about 2.8× realtime). DirectML (`dml`) works without
  installing anything, but it is no faster than the CPU and its word starts drift up to 32 ms. It re-plans
  the graph for every new input shape, which Kokoro has on every segment.

### Voice spike

Needs the timed model from `prototypes/focal_voice/models/` and the Python venv in `tools/voice-spike/.venv`.

```sh
python3 tools/voice-spike/reference.py                         # native reference run
tools/voice-spike/.venv/bin/python tools/voice-spike/make_variants.py   # q8 / q8c model variants
(cd tools/voice-spike && npm install && npm run spike)        # browser runs → tools/voice-spike/results/summary.md (not a workspace: its own install)
```

## Conventions

- A word's index is its identity everywhere (RSVP, page highlight, voice, progress). Loaders must stay
  word-for-word identical to the prototypes; the golden tests enforce it.
- Books are identified by the SHA-256 of their file.
- Settings resolve as defaults → device → user → per-book.
- AI work is a task (`registerTask`) run through a transport; new providers register with `registerProvider`.
  Browser code never imports `@reader/ai/node`.
- New capabilities register an implementation (a voice engine, a panel, a command) rather than changing callers.
