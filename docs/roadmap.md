# Reader: plan status and roadmap

Status as of 2026-12-17. What exists is described in the [README](../README.md); this page holds the
decisions that changed the original plan and the work still to do.

| Phase | Scope | Status |
|---|---|---|
| 1 | Foundation and the browser-voice spike | Done |
| 2 | Voice engines, scheduler and sync | Done |
| 3 | Cleaning: AI skip and reword marks | Done |
| 4 | Comprehension tools: Voice Lab, speed profile, reading options | Done |
| 5 | Caching and offline use | Partly: recordings, read-only device cache |
| 6 | ~~Accounts, sync, managed AI~~ Replaced by one home server (library, AI through claude-runner) | Done |
| 7 | Summaries, quizzes, later features | Started: companions (summaries, notes, files) |
| 8 | Self-hosting for others and a managed cloud ([cloud-plan.md](cloud-plan.md)) | Built and tested locally; not yet deployed |

## Decisions that changed the plan

| Plan said | What we did | Why |
|---|---|---|
| pnpm workspaces | npm workspaces | Nothing depends on the difference |
| Browser Kokoro behind a gate | WebGPU by default, voice server as backup | fp32 WebGPU ran 4.1× realtime with exact timings; WASM 1.7× (used only ≤ 250 wpm); q8c broke timing |
| espeak-ng WASM phonemes | Custom build calling `espeak_TextToPhonemes`, English only | Matches Python exactly; the npm `phonemizer` doesn't |
| Default voice from clarity tests | am_eric at every speed | 18% word errors at 600 wpm vs 34% for af_heart |
| Word-frequency pacing curve | Built-in common-word list + in-book frequency | Open frequency lists are CC BY-SA |
| Whisper WER in the browser | Deferred behind `Scorer` | Large download, new dependency |
| Accounts, BYOK keys, `claude -p`, SDK providers | One home server on Tailscale, AI only via claude-runner, plus a copy-paste flow for any AI chat | One user; no keys in the app |
| `kokoro-cached` engine (OPFS cache keyed by plan version) | Recordings on the server, segments keyed by spoken words, cached per device | A clean-up edit only invalidates the segments it touches |

**Settled:** espeak-ng is GPL-3 and ships in the browser, so the project is GPL-3.0 ([LICENSE](../LICENSE)).

## Remaining work

**Small, carried forward**
- [ ] A key-remapping editor (storage and `setKeys` exist).
- [ ] Per-book settings: a stored layer over the device's settings and a UI.
- [ ] A voice-sync check: median word offset ≤ 2 ms, no skipped or reordered words, per Kokoro engine.
- [ ] Re-run the clarity WER table through the shipped engine (needs Whisper scoring).
- [ ] Run the eval through claude-runner (`--profile runner-haiku`) and record the result.
- [ ] Optional: Whisper scoring in the Voice Lab.

**Home server**
- [ ] Run the images on the home server; record on the desktop, play on a phone.
- [ ] A recording check in the e2e run (needs the exported model files).
- [ ] Settings are per device when self-hosted (the cloud syncs them through `/v1/settings`); turn the
  same sync on for self-hosting if it matters.
- [ ] A render queue drained by the desktop renderer, optionally a serverless GPU fallback
  ([cloud-rendering.md](cloud-rendering.md)). First: bench T4/L4, check libopus against Chrome's encoder.

**Caching (Phase 5)**
- [ ] A storage budget and eviction for recordings.
- [ ] Opus clarity under stretch (Whisper WER at 450/600/750 wpm) to settle the bitrate.
- [ ] PWA: service worker, manifest, offline reload.
- [ ] Backup and restore as a zip (today: `pg_dump` plus the files, [self-hosting/backup.md](self-hosting/backup.md); JSON export).

**Cloud (Phase 8)**
- [ ] Create Supabase, R2, Cloud Run and Pages per [deploy/cloud.md](deploy/cloud.md); a staging copy first.
- [ ] Run [tools/load](../tools/load/README.md) on staging and record baselines.
- [ ] The Gemini demo with its availability label (cloud-plan P4).
- [ ] A stricter CSP; an error tracker.
- [ ] Cloud rendering for entitled accounts (cloud-plan P8).

**Later (Phase 7)**
- [x] Companions: summaries (the `summarize` task), notes and attached files per book, opened as tabs from any group's "+" menu.
- [ ] A "Study" preset; markdown rendering for summaries.
- [ ] Quizzes: a `quiz` task over chapter ranges, feeding the speed profile.
- [ ] Better multi-column PDF layout.
- [ ] Non-English voices (phonemizer data, clarity data and Lab passages are English only).
- [ ] Mobile: touch-sized controls and a phone-first reader view (narrow windows already get one tab group).

**Not planned:** OCR, a desktop app.

## Principles

- One interface per capability, with swappable implementations; new features register, callers don't change.
- Everything crossing client/server is a versioned zod schema in `packages/shared`.
- Long-running work is a job: `POST /v1/jobs`, progress over SSE, cancellable.
- Server modules are Fastify plugins.
- No AI keys in the app: the reader server calls claude-runner (self-hosted) or nothing (cloud, for now).
- Every query is scoped by owner; nothing on the server is kept in memory that another instance needs.
