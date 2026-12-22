# Reader

A web reader built to maximize comprehension at speed: RSVP, the real page, read-aloud and AI clean-up,
all configurable. The experiments in [prototypes/](prototypes/README.md) are the reference implementation.
Plan status and what's left: [docs/roadmap.md](docs/roadmap.md).

It runs two ways from the same code:

- **Self-hosted** (open source, GPL-3.0): one library on your own server, no accounts. Setup:
  [docs/self-hosting](docs/self-hosting/README.md).
- **Managed cloud**: accounts (Supabase), the app on a static host, the API on Cloud Run, files in R2.
  Runbook: [docs/deploy/cloud.md](docs/deploy/cloud.md); design: [docs/managed-cloud.md](docs/managed-cloud.md)
  and [docs/cloud-plan.md](docs/cloud-plan.md).

## Layout

| Path | What it is |
|---|---|
| [apps/web](apps/web) | The app (React + Vite): a Library page, and a dockview workspace on one book with a VS Code–style side bar, controls bar, presets, themes, a Settings overlay (⌘/Ctrl+,), a command palette (⌘/Ctrl+K) and remappable keys |
| [apps/server](apps/server) | The reader server (Fastify): serves the app, keeps the library (Postgres, embedded or not, + files on disk or S3), accounts in cloud mode, runs AI jobs through claude-runner with progress over SSE, proxies the voice server |
| [packages/core](packages/core) | Framework-free TS: EPUB/PDF/TXT/HTML loaders, the word stream, timing and navigation, chunks, the pacing curve, comprehension scoring. Golden-tested against the prototypes |
| [packages/voice](packages/voice) | The `VoiceEngine` interface, browser voices, Kokoro (scheduler, exact word timings, espeak-ng phonemizer, WebGPU/WASM worker, voice server, fallback chain, pace correction) and recordings |
| [packages/ai](packages/ai) | The skip-clean pipeline (rules, prompts, validation, processors), the claude-runner provider (`@reader/ai/server`), the chat import, tasks, the eval CLI |
| [packages/shared](packages/shared) | zod schemas shared by web and server: settings, the library API, AI profiles and jobs, the speed profile |
| [workers/voice](workers/voice/server.py) | The voice server (Python): Kokoro on the CPU for devices without WebGPU |
| [deploy](deploy/compose.yml) | Docker Compose for self-hosting (the reader, Postgres, the voice server) |
| [docs/self-hosting](docs/self-hosting/README.md), [docs/deploy](docs/deploy/cloud.md) | Running your own; running the managed cloud |
| [tools/load](tools/load/README.md) | k6 load tests |
| [tools/voice-assets](tools/voice-assets/export.py) | Exports the files the browser voice downloads |
| [tools/render](tools/render) | Renders recordings on an NVIDIA GPU, identical to the browser's |
| [tools/voice-spike](tools/voice-spike) | Phase 1 measurement of Kokoro in the browser ([results](tools/voice-spike/results/summary.md)) |

## Running

### Home server (Docker + Tailscale)

One server keeps books, clean-ups, recordings and reading positions; every device opens the same library.
The desktop's GPU does voice work in its browser (WebGPU); other devices play its recordings or use the
server's CPU voice.

```sh
cd deploy && cp example.env .env      # set POSTGRES_PASSWORD
docker compose up -d
tailscale serve --bg --https=443 http://127.0.0.1:8787
```

The voice model, access without Tailscale, AI clean-up, backups, upgrades and every setting: [docs/self-hosting](docs/self-hosting/README.md).

### Development

Node 24+. From the repo root:

```sh
npm install
READER_DATA_DIR=./.data npm run server   # reader server at http://127.0.0.1:8787 (embedded Postgres in .data/pg)
npm run dev                              # app at http://localhost:5173 (proxies /api and /voice-api)
python3 workers/voice/server.py          # optional: voice server (needs prototypes/focal_voice requirements)
python3 tools/voice-assets/export.py     # optional: browser voice model files (served at /models/)
npm test                                 # unit + golden tests (Vitest)
npm run typecheck
npm run build                            # apps/web/dist (npm run server then serves it)
npm run e2e -w @reader/web               # e2e journeys (Playwright) in installed Chrome (after build)
```

Set `CLAUDE_RUNNER_URL` / `CLAUDE_RUNNER_KEY` for AI clean-up; without them the free rules still work.
`DATABASE_URL` uses a real Postgres instead of the embedded one. Contributing: [CONTRIBUTING.md](CONTRIBUTING.md).
`READER_SERVER` / `READER_VOICE_SERVER` point Vite's proxies elsewhere.

## Using it

### Workspace

Presets: **Read**, **Listen**, **Browse**, **Process** and **Lab**; save your own from Settings. Panels:
Focal Reader, Original (the real page), Controls, and the side views: Chapters, Clean-up, and Listen (Voice,
Recording and Voice Lab), which live in the side bar (⌘/Ctrl+B) or as tabs. The controls bar (⌘/Ctrl+J)
holds the timeline (point at it to see the chapter), transport and pace. The layout menu in the top bar
switches presets and shows or hides both bars. `?` lists the keys.

On a tablet the side bar stays shut until opened, so it doesn't cover the page. On a phone the page has the
whole screen, with play, sentence steps and speed below it; the ⋯ menu holds everything else.

Settings has the app-wide preferences (themes, including your own; layout presets) and the reading, pacing
and read-aloud options, which are also in the Focal Reader's ⚙, the ⚙ by the pace and the Voice view. The
voice's technical settings are in the Voice view, a recording's voice and quality in Recording, and the
page's colour and size in Original.

### Library

A book has any number of **clean-ups** and **recordings**; each recording
belongs to one clean-up or none. What you read is always the three together, so the top bar
shows them linked (book, clean-up, recording): pick or add either there, or from the book's details in the
Library. The workspace opens
`/read/<book>?c=<clean-up>&r=<recording>` (ids are 8 random letters and digits, so links stay short and
bookmarkable), and choices and position are kept on the server. Devices cache
what they've opened; with the server unreachable, cached books open read-only.

### Clean-up (skips and rewordings)

A new book reads as printed until you clean it up. In the Clean-up panel:

- **Clean up with AI** (pick an AI profile; **Clean up** alone runs the free rules: page numbers, URLs, note markers, abbreviations) runs the `skip-clean` task as a server job (`POST /api/v1/jobs`), streaming progress.
- **Any AI chat** (*Use your own AI chat instead…*): paste the prompt into any AI with the file
  attached, paste its reply back, and its quoted spans become marks.
- Presets: **Trim clutter** (default: skip what isn't flowing text, reword little) or **Read aloud in full**
  (also writes out abbreviations, numbers, units, symbols, years, roman numerals as spoken).

Proposals arrive as pending marks (struck through or underlined on the page). Accept or reject one, a
category or all, with undo; edit "Spoken as". Reading and read-aloud use only accepted marks. Saves go to
the server as you edit; marks re-anchor if the text moves.

Longer explanations and live figures are hidden by default: **Show more detail** in Settings, the ⓘ at the
top of the side bar, or the command palette turns them on. **Show advanced options** in Settings adds the
technical tools (the voice's Advanced section, the blocks export).

#### AI through claude-runner

The reader server sends every model call to claude-runner (`POST /v1/run`, `X-Runner-Key`), which owns the
Claude sign-in; the reader holds no API key. On the claude-runner side:

- Add a profile `reader-clean` with no tools (`tools: ""`).
- `python add_client.py reader --profiles reader-clean`, and put the key in `deploy/secrets/claude_runner_key`;
  start with `compose.claude-runner.yml` too ([docs/self-hosting/ai.md](docs/self-hosting/ai.md)).

The managed cloud runs no AI jobs: clean-up there is the paste-in flow. A hosted provider (a Gemini demo
key, say) plugs in where [plugins/ai.ts](apps/server/src/plugins/ai.ts) says, and the app's existing
profile status shows whether it's available.

Profiles: **Claude Haiku** (`runner-haiku`) and **Claude Sonnet** (`runner-sonnet`). A 429 is retried if
the wait is under 5 minutes.

```sh
npm run eval -w @reader/ai                                                    # rules only
CLAUDE_RUNNER_URL=… CLAUDE_RUNNER_KEY=… npm run eval -w @reader/ai -- --profile runner-haiku
npm run eval -w @reader/ai -- --server http://127.0.0.1:8787/api --profile runner-haiku   # as a server job
```

### Reading

Focal Reader ⚙ and the pace ⚙ (keys in brackets): one word or chunk at a time, or **guided scroll** [G];
**chunks** of up to 4 words [C], a fixed split of each sentence; word style (focus letter, bold starts,
plain); a **pacing curve** that gives rare and long words more time without changing the average; **speed
training** that ramps the pace over minutes of reading.

### Voice Lab [L]

**Calibrate** finds your ceiling with passages at rising paces, each checked by recall and/or typing back
the last sentence (word error rate). **Compare** is a blind A/B of two voice setups. **Profile** shows
ceilings, a comfortable pace (85%), the voice to use at each pace, and training toward the ceiling. Results
stay on the device; scoring goes through `Scorer` ([scoring.ts](apps/web/src/lab/scoring.ts)).

### Natural voice

Read aloud picks an engine automatically (Voice view):

| Device | Engine |
|---|---|
| WebGPU, ≥ 4 GB memory | Kokoro in the browser (~4× realtime on an M2); the voice server covers failed passages and the download |
| No WebGPU, voice server reachable | The voice server (a few seconds' start if asleep) |
| Neither, pace ≤ 250 wpm | Kokoro on the CPU (WASM, ~1.7× realtime) |
| Otherwise | Browser voices |

Both natural-voice sources are optional. Without the model files on the server (`READER_MODELS_DIR`, or
`tools/voice-assets/out` in development) the in-browser voice shows as unavailable and offers no download;
without a voice server (`READER_VOICE_URL`) or with it stopped, that engine shows as offline. Automatic
then uses whatever is left. After starting or installing either, **Check again** in the Voice view picks it
up without a reload.

Default voice **am_eric**, the clearest at speed (18% word errors at 600 wpm vs 34% for af_heart). Kokoro
speaks up to 1.3× and the browser stretches the rest; a pace correction keeps what you hear at the set pace.

The browser model (325 MB) downloads once into Cache Storage and takes ~2 GB while loaded
([docs/performance.md](docs/performance.md)): one model at a time, freed after 5 idle minutes, reloaded in
~3 s. The voice chip in the top bar opens the Voice view: engine state, measured speed, device resources,
and tools (unload, delete the downloaded model).

Phonemes come from espeak-ng compiled to WASM, matching the Python prototype exactly
([espeak.test.ts](packages/voice/test/espeak.test.ts)). Only English data ships
(`packages/voice/assets/espeak-en.bin`); regenerate with `node packages/voice/scripts/make-espeak-en.mjs`
after upgrading the package. espeak-ng is GPL-3.

### Recordings

A recording is the book's natural voice rendered ahead and stored on the server, so playback needs no model
and works on slow devices. Make one from the Recording panel or *Record this book*.

- Recording runs in this browser tab (WebGPU or CPU), never on the voice server. It starts at the reading
  position, wraps to the start, pauses and resumes, and follows playback. *Recording pace* (Gentle by
  default) rests between segments so the GPU doesn't freeze the computer.
- One Opus file per segment (24 kbps: ~63 MB per 90,000-word novel), keyed by its spoken words, so a
  clean-up edit only invalidates the segments it touches. Pauses are added at playback.
- Playback stretches to the set pace; unrecorded parts use the live voice. Needs WebCodecs Opus (Chrome, Edge).
- Voice, Kokoro speed and quality are fixed per recording. Deleting its clean-up or book deletes it.

Design notes: [docs/prerender-feasibility.md](docs/prerender-feasibility.md).

### Rendering on the desktop

[tools/render](tools/render) makes recordings on an NVIDIA GPU at ~19× realtime (RTX 2060 Super, ~18 min
per novel). It cuts segments with the app's own code in headless Chrome, encodes with Chrome's WebCodecs and
takes phonemes and timings from `KokoroCore`; only the model runs natively (ONNX Runtime + CUDA). Word
starts match a WebGPU recording within 1 ms, so browser and desktop can finish each other's recordings.

Setup (Windows paths; needs Chrome, Python 3.11+, an NVIDIA driver):

```sh
cd tools/render
python -m venv py/.venv
py/.venv/Scripts/python -m pip install -r py/requirements.txt   # includes CUDA 12 + cuDNN
```

```sh
npm run render -w @reader/render -- list                       # documents, clean-ups, recordings
npm run render -w @reader/render -- zarathustra --dry-run      # id, id prefix or title
npm run render -w @reader/render -- zarathustra                # Ctrl-C stops; run again to resume
npm run check  -w @reader/render -- zarathustra                # compare with browser-made segments
npm run bench  -w @reader/render                               # speed and timing per backend
```

Options: `--cleanup <id>` / `--no-cleanup` (default: the last used), `--voice` (am_eric), `--ks` (1.3),
`--format` (opus24), `--from-word`, `--limit`, `--jobs`, `--backend auto|cuda|cpu|dml`, `--server`
(default `$READER_SERVER`). If a matching recording exists, ≥ 90% of its keys must match or nothing is
rendered. `dml` is no faster than CPU and drifts up to 32 ms. The model downloads from the server's
`/models/` into `%LOCALAPPDATA%/reader-render/models`.

## Conventions

- A word's index is its identity everywhere (RSVP, page highlight, voice, marks, progress). Loaders stay
  word-for-word identical to the prototypes; golden tests enforce it.
- Settings resolve as defaults → device → user → per-book.
- Everything crossing client/server is a zod schema in `packages/shared`.
- AI work is a task (`registerTask`) run through a transport; providers register with `registerProvider`.
- New capabilities register an implementation (voice engine, panel, command) rather than changing callers.

## License

[GPL-3.0](LICENSE). espeak-ng, which the browser voice uses, is GPL-3 as well.
