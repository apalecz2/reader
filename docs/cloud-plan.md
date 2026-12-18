# Plan: one codebase for self-hosting and a managed cloud, built to scale

Written 2026-12-17. The design this plan builds is in [managed-cloud.md](managed-cloud.md); the GPU
rendering costs are in [cloud-rendering.md](cloud-rendering.md). Prices and free-tier limits were checked
the same day and change often (see [Sources](#sources)).

## Status (2026-12-17)

Built: P0–P3, P5 and P6 as code and documents, P7's scenario. Not yet done: anything that needs the real
services. Nothing here has run against Supabase, R2 or Cloud Run, and there is no staging, so P7's runs
and baselines are still to come. P4 (the Gemini demo) is deliberately left out; its seam is described
under P4 below and in [plugins/ai.ts](../apps/server/src/plugins/ai.ts).

Where the build differs from the plan below:

| Plan | Built | Why |
|---|---|---|
| Segments uploaded with presigned URLs, batch sign and commit | Segments go through the API (≤ 4 MB each), one request each | A segment is ~40 KB: the API hop costs little, and the quota check and counters stay in one transaction. Book files (large) do use presigned URLs |
| Covers moved to blobs (B5) | Still inline in the document row | Small (thumbnails); marked `shortcut:` in library.ts |
| Export as a zip | `GET /v1/me/export`, JSON without files and audio | The files are the user's own uploads; a zip can come with the backup work |
| Sentry | Not added | Cloud Run's logs carry request ids and the account id; add an error tracker when there are users |
| A strict CSP | A minimal one (`frame-ancestors`, `base-uri`, `object-src`, `form-action`) | The voice worker and WASM need careful `script-src`; marked `shortcut:` in vite.config.ts |
| A `usage` table | Not added | Only the Gemini demo needs one; it comes with P4 |
| C1 below: a bug | Not a bug: the unload save already sends large maps with a normal request started on `visibilitychange` (`flushSave`); keepalive only carries small ones | Found while building P3 |

Added beyond the plan: an upload never committed is deleted once its URL expires (`fileUploadTarget`
queues the deletion, `commitFile` cancels it), so a client can't leave unpaid objects in the bucket.

## Goals and constraints

- **Two deployments, one codebase:**
  - **Self-hosted.** You run it on your own hardware, as now, and the docs let others do the same.
    It's open source.
  - **The managed cloud.** It has accounts and the app on a CDN. You expect few users at first, but the
    code must handle thousands and scale further by adding instances, not by rewriting.
- **Only the hosting is sized for a portfolio project, not the code.** Free tiers are fine to start, and
  every limit they impose is recorded below, with what to upgrade.
- **No hosted AI.** AI clean-up in the cloud is the copy-paste flow with the user's own chat. The one
  exception is a small **Gemini free-tier demo**, which shows whether it's available right now.
- **Cloud rendering (GPU) is a later phase**, for chosen accounts only.

## Decisions

| # | Decision | Why |
|---|---|---|
| D1 | **Postgres in both modes.** Self-hosting gets a Postgres container in compose. Development and tests use PGlite (Postgres compiled to WASM, in-process, so there's nothing to install). A one-time script imports the existing SQLite data | Keeping SQLite next to Postgres would mean two SQL dialects, two sets of migrations and both sync and async code, tested twice forever. One dialect is less code |
| D2 | **The API keeps no state between requests in cloud mode.** No local disk; nothing in memory that a second instance would need | Scaling means running more instances behind a load balancer, with no sticky sessions |
| D3 | **Blobs never pass through the API in cloud mode.** Files, covers and segments go to and from R2 with presigned URLs, signed in batches | Bandwidth and memory on the API stay flat, whatever the files' size or number |
| D4 | **One client path for blobs in both modes.** The client asks for upload and download targets. In cloud mode they are R2 URLs; when self-hosted, they are the server's own blob routes | The client doesn't branch on the mode |
| D5 | **Auth is pluggable.** `none` (self-hosted: one fixed owner, no login; the network decides who gets in) or `supabase` (check the JWT locally against the project's public keys) | Self-hosting stays login-free; cloud mode needs no network call per request |
| D6 | **Every query is scoped to the owner in the data layer**, not in routes. A table-driven test checks that every route returns 404 for another owner's id | Leaking one user's data to another (IDOR) is the main multi-tenant risk, and today no query checks ownership |
| D7 | **The cloud tables live in a schema the Supabase Data API doesn't expose, with RLS on and no policies.** That refuses all access from the browser's anon key. Only the API's direct connection reads them | Simpler and safer than writing RLS policies the API would bypass anyway |
| D8 | **The AI demo runs inside a single request.** `POST /v1/ai/run` runs the task within the request and streams its events back; the server builds the prompts. Self-hosting keeps today's jobs (`/v1/jobs`) for claude-runner | It keeps D2: no job state on an instance. And it is not an open Gemini proxy, because users can't send their own prompts |
| D9 | **Self-hosters can use their own Gemini key** through the same provider, and claude-runner stays optional | Others have no claude-runner. The paste-in flow needs no key at all |
| D10 | **Files stay on the device by default in the cloud.** Cloud storage of files is an entitlement | Cost and copyright; see [managed-cloud.md](managed-cloud.md#book-files-on-the-device-in-the-cloud-or-both) |

**Still yours to decide** before Phase 6:
- **The license.** espeak-ng is GPL-3, so the app must be GPL-3-compatible. AGPL-3 also requires anyone
  who hosts a modified copy to publish their source.
- **The demo's scope:** any book, with a notice and region check, or only the built-in sample text. The
  plan assumes any book.

## Audit: what breaks or doesn't scale today

The audit covers the server, the client's network code and deployment. Severity is for multi-user cloud
use; most items are fine for one person on a tailnet.

### Critical (must fix before any second user)

| # | Where | Problem | Fix (phase) |
|---|---|---|---|
| A1 | [library.ts](../apps/server/src/library.ts) (every `*Row` and `list`), [plugins/library.ts](../apps/server/src/plugins/library.ts) | No ownership anywhere: any id works for anyone | Owner on every row and query, plus the IDOR test (P1, P2) |
| A2 | [library.ts:144](../apps/server/src/library.ts#L144), [plugins/library.ts:72](../apps/server/src/plugins/library.ts#L72) | `HEAD /v1/files/:sha` tells anyone whether *anyone* holds a given file (a hash oracle: "does any user have this book?") | Blobs per owner (P1) |
| A3 | [library.ts:165](../apps/server/src/library.ts#L165) | `createDocument` matches on the hash across the whole library, so a second user adding the same book would take over the first user's document | `unique (owner_id, sha256)` (P1) |
| A4 | [plugins/ai.ts:86-126](../apps/server/src/plugins/ai.ts#L86-L126) | Jobs aren't scoped: anyone with a job id can read its result or cancel it | Owner on the job; jobs are off in cloud mode anyway (D8) (P2) |
| A5 | [plugins/library.ts:45,65](../apps/server/src/plugins/library.ts#L45) | Uploads are held whole in memory (512 MB limit, `parseAs: 'buffer'`), so a few uploads at once can exhaust the instance's memory | Cloud: presigned uploads straight to R2. Self-hosted: stream to disk while hashing (P1) |
| A6 | [plugins/library.ts:189](../apps/server/src/plugins/library.ts#L189) | A segment PUT accepts up to 512 MB (the octet-stream parser's limit) | Cap segments at about 1 MB per route (P1) |
| A7 | [app.ts:20](../apps/server/src/app.ts#L20) | The default body limit is 64 MB for every JSON route | Default 1 MB; set larger limits per route (clean-up maps, companions) (P2) |
| A8 | none | No rate limiting, quotas or storage accounting | `@fastify/rate-limit` per user and per IP, plus storage quotas (P2) |

### High (cost or latency that grows with use)

| # | Where | Problem | Fix (phase) |
|---|---|---|---|
| B1 | [library.ts:104-109](../apps/server/src/library.ts#L104-L109), [:347](../apps/server/src/library.ts#L347) | `recordingRow` runs `COUNT`/`SUM` over every segment, and `putSegment` calls it on each write. A novel is about 3,000 segments, so writing one recording visits about 4.5M rows | Store `stored` and `bytes` counters on `recordings`, updated in the same transaction as the segment (P1) |
| B2 | [library.ts:113-121](../apps/server/src/library.ts#L113-L121) | `list()` reads every clean-up, recording and companion, then filters per document (O(docs × rows)), with base64 covers inline | Scope to the owner, group into a Map, send covers as URLs (P1) |
| B3 | Recording upload and playback | One API round-trip per segment, about 3,000 per novel each way | Batch endpoints: sign or commit 100 keys per call (P1, P3) |
| B4 | [library.ts:198-211](../apps/server/src/library.ts#L198-L211), [:373-383](../apps/server/src/library.ts#L373-L383) | Deletes remove the rows, then the files, one by one, with no recovery if the process dies in between | A `blob_deletions` outbox drained by a sweeper, using batched `DeleteObjects` (P1) |
| B5 | [jobs.ts](../apps/server/src/jobs.ts) | Jobs and their events live in memory, which ties a job to one instance | Not used in cloud mode (D8) (P4) |
| B6 | [clean.ts:121](../apps/web/src/state/clean.ts#L121) | Every clean-up save sends the whole map (up to a few MB) and rewrites the whole jsonb value, which churns Postgres's write-ahead log | Gzip the request body now. Later, keep maps in R2 under `rev` keys, or save changes only (P3) |
| B7 | [db.ts](../apps/server/src/db.ts) | `node:sqlite` is synchronous and blocks the event loop on every query | Postgres, async (P1) |

### Medium (correctness or operations)

| # | Where | Problem | Fix (phase) |
|---|---|---|---|
| C1 | [api.ts:84-87](../apps/web/src/library/api.ts#L84-L87) | **Wrong, see Status:** the unload save sends the whole clean-up map with `keepalive`. Browsers cap all `keepalive` bodies in flight at 64 KB in total, so a large map is silently dropped when the tab closes | Send small maps with keepalive; for large ones, save while the page is still open (on `visibilitychange`) (P3) |
| C2 | [api.ts:73-76](../apps/web/src/library/api.ts#L73-L76) | A cross-origin `keepalive` with an `Authorization` header needs a CORS preflight, which may not run during unload | Acceptable: positions are also in localStorage and pushed on next open ([open.ts:57](../apps/web/src/library/open.ts#L57)). Test it, and move on if it fails (P3) |
| C3 | [app.ts:25](../apps/server/src/app.ts#L25) | The Host check allows only IP addresses, localhost and `*.ts.net`. Self-hosters behind their own domain are refused | `READER_ALLOWED_HOSTS`; in cloud mode, CORS replaces the check (P2) |
| C4 | [db.ts:55-71](../apps/server/src/db.ts#L55-L71) | Migrations run at startup in each process; two instances starting at once would race | Postgres advisory lock, run as a release step before deploy (P1) |
| C5 | Repository | No CI, no LICENSE, no published images | P0, P6 |
| C6 | Logs | Fastify's default logger: no user id and no error tracking | Request id plus a hashed user id; Sentry (P5) |
| C7 | [library/db.ts](../apps/web/src/library/db.ts), [settings.ts](../apps/web/src/state/settings.ts) | Device cache and settings are shared by everyone using the browser | One Dexie database and one settings key per user; clear on sign-out (P3) |

**Already fine for scale:**
- Position saves are debounced (5 s after the last move, [library.ts:209-229](../apps/web/src/library/library.ts#L209-L229)).
- Clean-up and companion saves use optimistic `rev` checks.
- Files are content-addressed and immutable.
- The server never parses books.
- 8-character random ids (~2e14 values) still suit thousands of users, because ownership checks, not the
  ids, protect the data.
- Graceful shutdown is in place.

## Target architecture

```
                         ┌─────────────── Cloudflare ───────────────┐
 browser ── app ───────► │ Pages: app bundle (COOP/COEP, CSP)        │
    │                    │ R2 public bucket: voice model (immutable) │
    │  presigned URLs ─► │ R2 private bucket: files, covers, segments│
    │                    └──────────────────────────────────────────┘
    ├── sign in ───────► Supabase Auth
    └── /api (JWT) ────► API: the same Docker image as self-hosting, READER_MODE=cloud
                          Cloud Run (scales to zero, autoscales) ── Supabase Postgres (pooler)
                          └── Gemini API (demo, free tier, request-scoped)
 self-hosted:  reader (READER_MODE=self) + postgres + optional voice server, on one machine
```

The API runs the same image in both modes. In cloud mode it uses no local disk. Background work (blob
deletion, orphan cleanup, usage rollups) runs in whichever instance holds a Postgres advisory lock.

## Phases

Each phase ends with its checks passing in both modes. Self-hosting must keep working after every phase,
because you use it daily.

### P0. Groundwork

- GitHub Actions on each PR: `npm run typecheck`, `npm test`, the e2e run in Chrome.
- A LICENSE file (your decision), and `CONTRIBUTING.md`.
- A k6 load script and a baseline of the current server, for comparison later.

**Done when:** CI is green on `main`, and the baseline numbers are recorded in `docs/performance.md`.

### P1. Data layer: Postgres, owners, blob store (A1–A3, A5, A6, B1–B4, B7, C4)

- **`apps/server/src/db/`:** a small `Db` interface (`query`, `tx`) with two drivers: postgres.js for
  real servers (with `prepare: false` for Supabase's transaction pooler), PGlite for development and tests.
- **Migrations in `apps/server/migrations/*.sql`:** the schema in
  [managed-cloud.md](managed-cloud.md#database-schema-supabase-postgres), plus `recordings.stored` and
  `.bytes`, a `blob_deletions` outbox, and the demo tables (P4). Run under an advisory lock.
- **`Library`:** async, with the owner as the first argument of every method, and owner predicates in
  every query.
  - `list` groups rows into a Map.
  - The segment counters are updated in the same transaction as the segment.
- **`BlobStore`:** with `disk` and `s3` implementations (any S3 API: R2, MinIO, AWS). Its operations:
  - `put` with a streamed hash check
  - `uploadTargets` and `downloadTargets`, signed in batches
  - `deleteMany`

  Keys: `<owner>/files/<sha>`, `<owner>/covers/<doc>`, `<owner>/rec/<rid>/<key>.seg`.
- **Routes:**
  - `POST /v1/blobs/upload-targets` and `POST /v1/blobs/download-targets` (D4).
  - `POST /v1/recordings/:rid/segments`, which commits a batch of keys and sizes.
  - Size limits per route.
  - The disk store also serves `PUT/GET /v1/blobs/:token` for self-hosting.
- **`tools/migrate-sqlite.ts`:** copies an existing `reader.db` and its files into the new store under the
  fixed self-hosted owner.

**Done when:**
- Every existing server test passes against PGlite.
- A new `owners.test.ts` checks every route against a second owner (all 404).
- Your library has been migrated and compared: same documents, clean-ups and recordings.

### P2. Modes, auth and limits (A4, A7, A8, C3)

- **[config.ts](../apps/server/src/config.ts):** `READER_MODE`, `READER_AUTH=none|supabase`,
  `SUPABASE_URL`, `DATABASE_URL`, the S3 settings, `READER_APP_ORIGIN`, `READER_ALLOWED_HOSTS`, and the
  demo caps (P4).
- **Auth plugin:**
  - `none` sets the fixed owner.
  - `supabase` verifies the JWT against the project's public keys (cached), and creates the `profiles`
    row on first sight.
- **CORS:** in cloud mode, only `READER_APP_ORIGIN`. The Host check runs in self-hosted mode and also
  allows `READER_ALLOWED_HOSTS`.
- **Limits:**
  - `@fastify/rate-limit`, per user (per IP before sign-in). Per instance for now, with a shared store
    later — `shortcut: limits multiply with instance count, add a shared store past ~5 instances`.
  - A 1 MB default body limit.
- **Accounts:**
  - `GET /v1/me`: entitlements, usage, storage and quota.
  - Storage accounting in `putFile` and the segment commit; 413 when over quota.
  - `DELETE /v1/me`: delete the account and all its data.
  - `GET /v1/me/export`: a zip of the metadata plus signed blob URLs.
- **Jobs:** scoped to their owner; `/v1/jobs` is not registered in cloud mode.

**Done when:**
- The owner tests pass with two real JWTs.
- Rate limits and quotas are covered by tests.
- Self-hosted mode needs no new environment variables.

### P3. Client (B3, B6, C1, C2, C7)

- **[api.ts](../apps/web/src/library/api.ts):**
  - `VITE_API_URL`.
  - An async token getter adds `Authorization` to every request (including
    [CompanionPanel.tsx:110](../apps/web/src/panels/CompanionPanel.tsx#L110)).
  - A 401 opens sign-in.
  - Clean-up saves are gzipped.
  - The unload save handles large maps (C1).
- **Sign-in page:** supabase-js auth only (email magic link + GitHub/Google OAuth). It's built in only when
  `VITE_SUPABASE_URL` is set.
- **Per-user state:** a Dexie database named by user id, settings namespaced by user, both cleared on
  sign-out. `GET/PUT /v1/settings` syncs settings, and the last write wins.
- **Files on the device:**
  - A document whose file isn't stored shows **"Open from this device"**. The client checks the hash,
    then caches the file.
  - Adding a book uploads the file only with `cloud_files`.
- **Recordings:**
  - Segment upload and playback use the batch target endpoints (100 keys per call).
  - URLs are refreshed when they expire.
- **Static host:**
  - Cloudflare Pages `_headers` with COOP/COEP and a CSP.
  - An SPA fallback for `/read/…`.
  - `VITE_VOICE_MODELS_URL` set to the R2 models folder.

**Done when:**
- The e2e run passes in self-hosted mode (no login) and in cloud mode against a staging Supabase.
- A book added on one browser opens on another after the file is given there once.

### P4. Gemini demo with an availability label (D8)

- **Provider:** a `gemini` provider in [packages/ai/src/providers](../packages/ai/src/providers) through
  `registerProvider`, and `ProviderType` gets `'gemini'` ([ai.ts](../packages/shared/src/ai.ts)).
  - It uses the REST API with `fetch` and JSON-schema output, so there's no SDK dependency.
  - On a 429 it reads `Retry-After` and raises a "limit reached" error, without retrying.
- **The endpoint:** `POST /v1/ai/run` runs the task within the request and streams `JobEvent`s as SSE. If
  the client disconnects, the model call stops. In the browser, a `StreamTransport` implements the same
  `AITransport`, so [clean.ts](../apps/web/src/state/clean.ts) and
  [companions.ts](../apps/web/src/state/companions.ts) don't change.
- **Limits:** Google publishes no fixed free-tier numbers per model; they vary by project and are shown
  in AI Studio. So the app enforces its own limits, below Google's, and treats any 429 as final:
  - **`ai_demo_usage (day, user_id, runs, tokens)`:** a per-user limit (e.g. 3 runs a day) and an
    overall limit (`DEMO_DAILY_RUNS`, e.g. 80% of the project's requests per day).
  - **`ai_demo_state (provider, exhausted_until)`:** set on a 429, until `Retry-After` or the next
    midnight Pacific (when the daily quota resets).
  - Input is limited to `DEMO_MAX_WORDS`, and longer books use the profile's `windowChars` to split the
    text. Measure against the project's tokens-per-minute limit.
- **The label:** `GET /v1/ai/profiles` computes the demo profile's `ready` and `status` for each request:
  - available, with "2 of 3 runs left today"
  - "Daily demo limit reached; back at 00:00 PT"
  - "Not available in your region"
  - "Not configured"

  [ReviewPanel.tsx:176-193](../apps/web/src/panels/ReviewPanel.tsx#L176-L193) already shows `status` when
  `ready === false`. Add a line for the available case.
- **Terms of the free tier**, from archived Gemini API terms (October 2025; check the current version):
  - Google may use prompts and responses from unpaid quota to improve its products, and human
    reviewers may read them. The demo shows this once per run, before the book is sent.
  - Apps made available to users in the EEA, Switzerland or the UK may use only paid services. Check
    the country header from Cloudflare or Cloud Run, and show the demo as unavailable there.
- **Self-hosting:** `GEMINI_API_KEY` enables the same provider with the self-hoster's own limits. The
  demo caps don't apply.
- The paste-in "Any AI chat" flow stays the default everywhere and needs nothing.

**Done when:**
- The provider is tested with a mocked 429.
- The label shows all four states in e2e (with the API mocked).
- Two instances share the caps correctly (two PGlite clients on one database, or staging).

### P5. Production setup

| Piece | Service | Setup | Free-tier limit, and when to upgrade |
|---|---|---|---|
| App | Cloudflare Pages | Builds from `main`; preview deploys for PRs; `_headers` | Unlimited bandwidth, commercial use allowed |
| Blobs + model | Cloudflare R2 | Two buckets. Private: CORS for the app's origin, lifecycle rule removing `*.part` after a day. Public (custom domain): the model under `models/v1/`, cached immutable | 10 GB, free egress. **No hard spending cap**, so the app's quotas are the guard; set a billing alert |
| Auth + DB | Supabase | Migrations through the release step; email templates; OAuth apps; captcha on sign-up; the transaction pooler URL for the API | 500 MB database, 50k MAU. **Pauses after 7 days without activity**: a daily GitHub Action query keeps it awake, or upgrade to Pro ($25/mo), which adds backups |
| API | Google Cloud Run | The self-hosted image with `READER_MODE=cloud`; min 0, max 10 instances; concurrency 80; request timeout 15 min (demo runs); secrets from Secret Manager | A free monthly allowance of requests and CPU time. Cold start is a second or two for Node. Set min 1 once real users arrive |
| DNS | Cloudflare | `app.<domain>` for Pages, `api.<domain>` for Cloud Run, `models.<domain>` for R2 | |
| CI/CD | GitHub Actions | On merge: test, build and push the image, run migrations, deploy to Cloud Run, smoke test `/api/v1/health` | |
| Monitoring | Sentry (free), an uptime checker, GCP and R2 budget alerts | Health checks on `/api/v1/health`, which checks the database and blob store | |
| Backups | GitHub Action, nightly | `pg_dump` to a separate R2 bucket, kept 30 days. Restore drill before launch | Pro adds daily backups |

There's a staging environment with the same pieces: a second Supabase project (free plans allow two), an
R2 bucket prefix and a Cloud Run service. It's what the e2e run in cloud mode targets.

### P6. Self-hosting for others

- **Images:**
  - `ghcr.io/<you>/reader` and `ghcr.io/<you>/reader-voice`, built by CI for amd64 and arm64 (a
    Raspberry Pi 5 is a likely home server).
  - [compose.yml](../deploy/compose.yml) uses them instead of building, adds `postgres:17`, and makes
    claude-runner's network optional (a compose profile).
- **Docs in `docs/self-hosting/`:**
  1. Quick start: compose up, open, add a book.
  2. Access: Tailscale (recommended), or a reverse proxy (Caddy) with an auth layer (Cloudflare Access,
     Authelia), and `READER_ALLOWED_HOSTS`.
  3. Voice: export the model and voices, the optional CPU voice server, and the hardware table.
  4. AI: paste-in (no setup), your own Gemini key, or claude-runner.
  5. Backup and restore: `pg_dump` plus the blob folder, and a restore check.
  6. Upgrades: migrations run on start under a lock; pin a version tag.
  7. Configuration reference, generated from [config.ts](../apps/server/src/config.ts)'s comment.
- **Repository:** remove personal details from compose and docs (paths, the `services` network name).

**Done when:** a clean VM following only the quick start reaches a working library with the voice, and
someone other than you has done it once.

### P7. Load and failure testing

- **k6 scenarios against staging:**
  - Library list, open, position saves.
  - Clean-up saves with a 2 MB map.
  - Batch signing for recordings.
  - Sign-in bursts.
- **Target:** 1,000 active users' worth of traffic (about 50 requests a second at peak) on **one** API
  instance, with p95 under 200 ms for metadata routes, no errors, and memory flat. Then 2 instances to
  check that nothing depends on one instance.
- **Failures:**
  - Kill an instance mid-upload and mid-demo-run.
  - Lose the database for 30 s (the client shows offline and recovers).
  - Expire R2 URLs during playback.
  - Restore last night's backup into staging.

**Done when:** the numbers are recorded in `docs/performance.md`, with each limit found and the setting
that moves it.

### P8 (later). Cloud rendering for entitled accounts

- **`render_jobs`** ([managed-cloud.md](managed-cloud.md#database-schema-supabase-postgres)):
  - Workers lease jobs with `FOR UPDATE SKIP LOCKED`, so any number of workers can drain the queue
    without double work.
  - A lease that expires returns the job to the queue.
- **Workers:**
  - [tools/render](../tools/render) gets `--watch`, using a worker token.
  - The same code runs in a Modal or RunPod container.
  - The desktop stays a worker.
- **Limits:** a monthly spending cap (`RENDER_BUDGET_SECONDS`) across all users, on top of each
  entitlement's quota. Live playback is a `now` job from the reading position (see
  [managed-cloud.md](managed-cloud.md#cloud-rendering-for-entitled-accounts)).

## What "scales further with ease" means here

| Load | What changes | Code changes |
|---|---|---|
| Up to a few thousand users | Free tiers; one API instance most of the time | None |
| Tens of thousands | Supabase Pro or larger compute; Cloud Run min instances; R2 paid storage | None |
| More instances (more than about 5) | A shared rate-limit store (Redis or Postgres) | The one marked `shortcut:` in P2 |
| Database becomes the bottleneck | A read replica for list routes; clean-up maps moved to R2 (B6) | Small, planned |
| Heavy rendering | More GPU workers on the same queue | None |

## Not in this plan

- Hosted AI beyond the demo.
- Sharing between users.
- Teams.
- Payments (entitlements are granted by hand).
- A native app.
- Multi-region.

## Sources

Checked 2026-12-17; pricing for Supabase, Vercel and Cloudflare is in [managed-cloud.md](managed-cloud.md#sources).

- Gemini API: [rate limits](https://ai.google.dev/gemini-api/docs/rate-limits), [pricing](https://ai.google.dev/gemini-api/docs/pricing), [Additional Terms (archived Oct 2025)](https://ai.google.dev/gemini-api/terms-archive/terms_10_07_25); free-tier numbers per model: [Activepieces guide](https://www.activepieces.com/blog/gemini-api-rate-limits-for-every-tier-in-2026.md)
