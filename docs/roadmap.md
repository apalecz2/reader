# Reader: plan status and roadmap

Status as of 2026-12-07. Phases 1–4 are done and committed. The [regroup](#regroup-one-home-server-replaces-phase-6) replaced Phase 6 with a single home-server setup. This page compares what has been built with the [original plan](#appendix-the-original-plan-in-brief) and lists everything still to do.

## At a glance

| Phase | Scope | Status | Commit |
|---|---|---|---|
| 1 | Foundation and the browser-voice spike | Done | `23f5be5` |
| 2 | Voice engines, scheduler and sync | Done | `c88129b`, `c37d111` |
| 3 | Cleaning: AI skip and reword marks, the reader server (`claude -p`, since replaced by claude-runner) | Done | `32c8661` |
| 4 | Comprehension tools: Voice Lab, speed profiles, reading options | Done | `04261b3` |
| 5 | Caching and offline use | Partly done by the regroup (read-only device cache) | |
| 6 | ~~Accounts, sync, storage and the managed AI profile~~ Replaced by the regroup: one home server, a server library, AI through claude-runner | Done | |
| 7 | Summaries, quizzes and later features | Not started (design slots exist) | |

Verification today:
- 193 unit and golden tests (Vitest).
- 58 end-to-end checks of the built app in headless Chrome (`apps/web/e2e/run.mjs`).
- A clean typecheck across all six projects.

**Browser memory** was measured and reduced after Phase 4: see [performance.md](performance.md). The model unloads when idle, only one model is loaded at a time, and it is loaded with a single copy. The app also shows the voice's loading progress.

---

## Decisions that changed or refined the plan

| Plan said | What we did | Why |
|---|---|---|
| pnpm workspaces | npm workspaces | pnpm wasn't installed; nothing depends on the difference |
| Browser Kokoro behind a decision gate | **WebGPU by default, with the voice server as backup** (decided 2026-12-05) | fp32 on WebGPU ran at 4.1× realtime with exact timings. WASM ran at 1.7×, so it is used only at ≤250 wpm. q8c broke timing, so it isn't shipped; fp16 conversion failed |
| Phonemes from espeak-ng WASM | A custom build calling `espeak_TextToPhonemes`, with English data only | It matches the Python prototype exactly (2,753 words, 397 sentences). The npm `phonemizer` package doesn't |
| Default voice from the clarity tests | **am_eric** is the default at every speed (user decision) | 18% word errors at 600 wpm, against 34% for af_heart |
| A pacing curve from word frequency | A built-in list of common words plus how often each word appears in the book, centred so average wpm is unchanged | Open frequency lists (wordfreq data) are CC BY-SA, which has the same share-alike issue as the GPL question |
| Reader options (chunks, pacing, fixation, guided scroll) with no phase assigned | Built in Phase 4 | User decision |
| Whisper WER in the browser (optional) | Deferred, behind a `Scorer` interface | User decision; it is a large download and a new dependency |

**Open question:** espeak-ng is GPL-3, and the app now ships it in the browser. Before any closed-source distribution, the user needs to decide between open source, server-side phonemes, or a permissively licensed G2P.

---

## What has been built, by phase

### Phase 1: Foundation and the voice spike ✅

**Built**
- **Monorepo:** `apps/web` (React 19, Vite 7), `packages/core`, `packages/voice` and `packages/shared` (zod schemas), with Vitest projects.
- **`packages/core`:** the prototype loaders (EPUB, PDF, TXT, HTML) ported to TypeScript. They run on the main thread (the HTML parsing needs `DOMParser`) and produce the word stream with paragraph-end flags. Golden tests check them against the prototype's output.
- **Workspace:** dockview panels (Focal, Original, Library, Chapters, Settings), presets, a command palette, and a keymap that maps keys to command ids.
  Hardened after Phase 4 (`apps/web/src/app/workspace.ts`):
  - Panels keep their content when hidden behind a tab or moved, so the Original page no longer goes blank.
  - Each panel has a minimum size, and floating panels stay inside the window.
  - Stored layouts and presets are checked before loading, with the preset as fallback.
  - Narrow windows get a compact single tab group, and the full layout returns when there's room.
  - Closing every panel shows a way back.
  - Choosing a preset always applies it, so a changed layout can be reset.
- **Library:** Dexie storage. Books are identified by SHA-256 and keep their reading progress.
- **Original panel:** a sandboxed EPUB frame and pdf.js pages, with the current word highlighted. Clicking a word jumps the reader there.
- **Browser voices** (Web Speech).
- **The voice spike:** exporting the timed model, then measuring Kokoro on WebGPU and WASM against Python (`tools/voice-spike/results/summary.md`).

**Gaps against the plan**
- Keys can be remapped in code (`setKeys`), but there is no editor UI yet.
- **Layered settings:** the schema and `resolveSettings` support the layers defaults → device → user → per-book. Only the user layer is stored, so per-book overrides are not built.

### Phase 2: Voice ✅

**Built**
- **Engine interface:** a `VoiceEngine` interface with browser, `kokoro-web` (WebGPU), `kokoro-wasm` and `kokoro-server` engines. `ChainSynth` falls back per passage: WebGPU → voice server.
- **Scheduler** (from `natural.js`), with frame-accurate word sync and fast start.
- **Speed:** a speed split (Kokoro ≤1.3×, then a pitch-preserving stretch). Auto-pace learns each voice's real pace.
- **Media Session controls.**
- **Python voice server:** `workers/voice/server.py`, behind the same API as the browser engine.
- **Device probe:** WebGPU and memory, used by "Automatic" to choose the engine.

**Gaps against the plan**
- **Resource profiles:** the planned Low/Balanced/High profiles aren't exposed. "Automatic" plus the device probe covers the same choice.
- **Voice-sync check:** the planned Playwright test (median word offset ≤2 ms) is not in the repo. The spike measured timing parity with Python (worst word-start error 8.5 ms on WebGPU), and the e2e run checks that the WebGPU voice drives the words.
- **`kokoro-cached`** (pre-rendered audio) moved to Phase 5.

### Phase 3: Cleaning ✅

**Built**
- **`packages/ai`:** a TypeScript port of `skip_marker`. It includes:
  - rules, prompts, validation, the spoken-form rules;
  - the Json, Tool, Reviewer and Voting processors.

  Golden tests check it against the Python output.
- **Providers:** the Anthropic SDK, OpenAI-compatible APIs, and `claude -p` (Node only, in `@reader/ai/node`).
- **Plumbing around them:** profiles as data, a task registry (`skip-clean`; `summarize` is reserved), direct and server transports, and a cost estimate.
- **`apps/server`:** Fastify with an owner token and an `ai` plugin.
  - Jobs stream progress over SSE, with Last-Event-ID replay, and can be cancelled.
  - A queue runs one `claude -p` process at a time.
  - Readiness is reported per profile.
- **Web:**
  - **Clean-up panel:** filters, accept or reject one mark, a category or all, undo, and editable "Spoken as".
  - **Overlays** on the EPUB and PDF pages.
  - **Skip maps** are saved per book and re-anchor when the text moves.
  - **Reading plan:** RSVP and both voices skip accepted marks and speak rewordings.
  - **Settings:** BYOK keys and the server connection.
- **Eval CLI:** `npm run eval -w @reader/ai`.

**Verification**
- (History: BYOK and `claude -p` were removed in the regroup; AI now runs only through claude-runner.)
- Rules alone: 100% precision and 47% recall on the synthetic fixture, identical to Python.
- `claude-cli-haiku` through the server transport: 99% precision and 100% recall, in 6 s and one call (about $0.002). The plan's target was 100%/100%. The prototype reached that in 5 of 5 runs with its default instructions, which this run didn't use. Run-to-run variance in the model is the likely cause.

### Phase 4: Comprehension tools ✅

**Built**
- **Voice Lab:**
  - **Calibrate:** short passages at rising speeds, heard, read or both, each followed by recall and/or dictation. It finds your ceiling.
  - **Compare:** a blind A/B of voice, speed split and pauses.
  - **Profile:** your ceilings and a comfortable speed, the best voice for each speed, and training toward your ceiling.
- **Speed profile** schema (`packages/shared/src/lab.ts`), stored on the device.
- **Training ramp:** wpm rises over minutes of actual reading.
- **Reading options:**
  - chunks of up to 4 words (a fixed split of each sentence, optionally breaking at commas);
  - the pacing curve;
  - word styles (focus letter, bold starts, plain);
  - guided scroll.
- **Voice settings:** the speed split and pause scale; am_eric as the default; voices marked "clear at speed".
- **Clarity data** from `docs/clarity-tests.html` as code (`packages/voice/src/clarity.ts`).

**Gaps against the plan**
- **Whisper WER:** deferred (see the decisions above).
- **Comprehension quizzes** over books: Phase 7 (the `quiz` task).

---

## Remaining work

### Carried forward from Phases 1–4

These are small, and each can slot into whichever phase touches the same code.

- [ ] An editor UI for key remapping (the storage and `setKeys` already exist).
- [ ] Per-book settings overrides, as a stored layer through `resolveSettings`, with a UI to set them.
- [ ] A Playwright voice-sync check: median word offset ≤2 ms, no skipped or out-of-order words, for each shipped Kokoro engine.
- [ ] Re-run the clarity WER table through the shipped engine; it should stay within noise of `clarity-tests.html`. This can run on the Phase 4 `Scorer` interface once Whisper scoring exists.
- [ ] Run the eval through claude-runner (`--profile runner-haiku`) and compare with the `claude-cli-haiku` result above.
- [ ] The GPL-3 decision on espeak-ng (see above).
- [ ] Optional: Whisper scoring in the Voice Lab (transformers.js).

### Phase 5: Caching

**Goal:** books and their audio work offline, and weaker devices can play pre-rendered natural voice.

- [ ] **Audio cache in OPFS:** Opus via WebCodecs, stored with word timings.
  - Key: `(bookHash, segmentIdx, voice, nativeSpeed, planVersion)`.
  - Segment cuts are fixed per book, so caches stay valid. The reading plan's `planVersion` already feeds Kokoro's cache tags.
- [x] **A `kokoro-cached` engine:** plays cached segments, and falls back to live synthesis for any that are missing. Shipped as saved speech (`packages/voice/src/saved`, engine id `kokoro-saved`). Segments are keyed by their spoken words rather than `planVersion` (see docs/prerender-feasibility.md).
- [ ] **Pre-render:** a strong device renders a book in the background, with progress and pause/resume, and a storage budget and eviction.
  - [x] Render ahead from the reading position, with progress, pause/resume and per-book delete (the Saved speech panel).
  - [ ] A storage budget and automatic eviction, and removing segments orphaned by clean-up edits.
  - [ ] The clarity check of Opus under stretch (Whisper WER at 450/600/750 wpm), to settle the default bitrate.
- [ ] **PWA:** a service worker and manifest, offline reload of the app, and the model and voices kept in Cache Storage.
- [ ] **Backup and restore as a zip:** books, progress, settings, skip maps and the speed profile. A server is never required to read.

**Verification:** an offline reload passes the e2e suite with the network off, and cached audio plays with the same word timings as live synthesis.

### Regroup: one home server (replaces Phase 6)

**Goal:** one setup for one user. The app runs on a home server reached over Tailscale; the desktop GPU
does the voice work in its browser; the server stores everything and stays light.

**Built**
- **Library on the server** (`apps/server/src/{db,library}.ts`, `plugins/library.ts`): SQLite
  (`node:sqlite`) plus files. A document (id = SHA-256 of its file) has 0..N clean-ups (SkipMap JSON with
  a revision; a stale save gets 409) and 0..N recordings (each tied to one clean-up or none; Opus segments
  as files). Reading position and the last clean-up and recording are kept per document.
- **One origin:** the reader server serves the built app, `/api/v1`, `/models/`, and proxies `/voice-api`,
  with the cross-origin isolation headers. No login: Tailscale is the access control.
- **Web:** a Library page and a workspace on one document (`/read/<id>?c=&r=`), with clean-up and recording
  pickers on the card and in the top bar. Devices keep a read-only cache (Dexie for books and clean-ups,
  OPFS for recording segments). The old browser-only library can be moved to the server in one step.
- **AI:** only through the reader server to claude-runner (`ClaudeRunner` in `@reader/ai/server`).
  Removed: BYOK keys, AI in the browser, `claude -p`, the Anthropic and OpenAI-compatible providers, the
  tool processor.
- **Recordings** are made in the browser, or by the desktop renderer ([tools/render](../tools/render)):
  CUDA on the desktop's GPU at about 19× realtime, writing to the same recordings. Never by the voice server.
- **Voice server:** loads on first use, runs the model in a child process that ends after 2 idle minutes,
  2 threads at low priority, a bounded queue. The client shows it as sleeping.
- **Deployment:** `deploy/compose.yml` with the reader and voice images.

**Still to do**
- [ ] Build and run the images on the home server; open from the desktop and a phone (record on the
  desktop, play on the phone).
- [ ] A recording check in the end-to-end run (needs the exported model files on the test machine).
- [ ] Settings are still per device (localStorage). Sync them if that turns out to matter.
- [ ] **A render queue** (design and costs: [cloud-rendering.md](cloud-rendering.md)).
  - "Record this book" queues a job with the segment list from the browser.
  - The desktop renderer drains the queue when it's idle.
  - Optionally, a serverless GPU worker (Modal or RunPod) takes urgent work when the desktop is off.
  - First, measure T4 and L4 speed with `npm run bench -w @reader/render`, and check libopus against Chrome's encoder.

### Phase 7: Later

- [ ] **Summaries.** The slots already reserved are:
  - the `summaries` record (Dexie table and shared schema);
  - the `summarize` task id;
  - word-range anchors that re-anchor like skip maps;
  - a Summary panel slot.

  Still to build: the task (run as a server job for long books), a Summary panel, and a "Study" preset (Original + Summary + Focal).
- [ ] **Quizzes:** a `quiz` AI task over the reading plan's chapter ranges. Results feed the speed profile next to the Lab's checks.
- [ ] **Better multi-column PDF layout.**
- [ ] **Non-English voices.** The phonemizer ships English data only, and the clarity data and Lab passages are English.
- [ ] **A mobile layout.** Started: narrow windows get a compact single tab group (see Workspace above); touch-sized controls and a phone-first reader view are still to do.

**Not planned:** OCR and a desktop app.

---

## Appendix: the original plan in brief

The full plan is at `~/.claude/plans/plan-out-the-full-modular-wombat-of-ca83b400-3d4d-40ad-87f7-3e3fa34e42e7.md`. Its rules still guide the work:

- One interface per capability, with swappable implementations: `VoiceEngine`, providers and transports, panels, and later `StorageAdapter`. New features register an implementation instead of changing callers.
- Everything crossing the client/server boundary is a versioned zod schema in `packages/shared`.
- Long-running work is a job: `POST /v1/jobs`, progress over SSE, cancellable.
- Server modules are Fastify plugins.
- A word's index is its identity everywhere: RSVP, the page highlight, the voice, skip maps and progress.
- No AI keys anywhere in the app: the reader server calls claude-runner, which holds the Claude sign-in.
