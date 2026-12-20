# A managed cloud version: feasibility and design

Written 2026-12-17. Free-tier limits come from public pricing pages checked the same day (see
[Sources](#sources)). They change often, so check them before deciding. Nothing here has been built or
measured yet. Cloud GPU rendering costs are covered in [cloud-rendering.md](cloud-rendering.md).

## Summary

- **Feasible, with moderate work.** The app is already set up for this:
  - The server never parses books or audio.
  - Everything that crosses client and server is a zod schema.
  - Files are content-addressed.
  - The voice model URL is already configurable (`VITE_VOICE_MODELS_URL`).

  Most of the work is adding an owner to every row, auth, and moving blobs to object storage. The reader
  experience itself doesn't change.
- **Keep the Fastify server as the API.** Don't replace it with direct Supabase calls from the browser.
  AI jobs (long-running, streamed over SSE), revision conflicts on clean-ups, the render queue, quotas and
  signed storage URLs all need a server anyway. Supabase provides **Auth and Postgres**; the server checks
  Supabase's JWT on each request.
- **Book files stay on the user's device by default in the cloud too.** Cloud storage of files is an
  extra each account can be granted. Everything else syncs: positions, clean-ups, notes, the recording
  index and settings. Self-hosting keeps storing everything on the server, as it does today.
- **Blobs go to object storage, never the database.** Use Cloudflare R2: 10 GB free and free egress.
  Supabase's free plan has 1 GB of storage and 5 GB of egress, and one recording is about 63 MB.
- **The voice model goes on R2, loaded on demand as it is today.** Don't bundle it with the client.
  Pointing `VITE_VOICE_MODELS_URL` at the bucket is the whole client change.
- **Cloud rendering is one feature, not two.** "Live" cloud playback is a recording job of the most
  urgent kind: the player already plays a partly rendered recording and fills the gaps with the live
  voice. Accounts are granted it with an entitlement row that the server checks.
- **Three things to settle before any launch.** These are not technical:
  1. **AI:** claude-runner runs on your personal Claude sign-in and can't serve other people. *Decided
     2026-12-17:* no hosted AI. The cloud uses the paste-in flow plus a small Gemini free-tier demo
     ([cloud-plan.md](cloud-plan.md) P4).
  2. **espeak-ng is GPL-3** and ships to every browser. This is the open question in
     [roadmap.md](roadmap.md).
  3. **Hosting other people's uploaded books** raises a copyright question.

## Architecture

```
 browser (static host: Cloudflare Pages / Vercel / Render)
   │  app bundle, COOP/COEP headers
   ├── Supabase Auth ─────────────── sign in, JWT
   ├── API (Fastify, apps/server) ── Authorization: Bearer <JWT>
   │      ├── Supabase Postgres      metadata (schema below)
   │      ├── R2 (S3 API)            book files, companion files, recording segments: signed URLs
   │      ├── Gemini API             free-tier demo of AI clean-up (cloud-plan.md P4)
   │      └── render queue ───────── GPU workers (Modal / RunPod, the desktop), entitled accounts
   └── R2 public bucket ──────────── voice model + voices (immutable, CORS)
```

| Piece | Where | Free-tier fit |
|---|---|---|
| App bundle | Cloudflare Pages (recommended), Vercel, or Render static | Pages: unlimited bandwidth, commercial use allowed, 25 MiB per file (fine without the model). **Vercel Hobby is non-commercial only**, so any paid account tier needs Pro |
| Auth + Postgres | Supabase | 500 MB database, 50k MAU. **A free project pauses after 7 days without activity** and stays paused until resumed. Pro ($25/mo) removes that |
| API server | Render web service, Fly.io, or the home server through a tunnel | Render's free plan sleeps when idle (about 1 minute to wake). The app already copes with an unreachable server |
| Blobs | Cloudflare R2 | 10 GB storage, free egress, 1M writes and 10M reads a month |
| GPU rendering | Modal / RunPod serverless, plus the desktop | Pay per use, ~$0.05–0.25 per novel ([cloud-rendering.md](cloud-rendering.md)) |

## Database schema (Supabase Postgres)

It mirrors [db.ts](../apps/server/src/db.ts) and adds these:

- `owner_id` on every row, so policies need no joins.
- A `blobs` table that records which files a user has stored in the cloud, for quotas and deletion.
- Entitlements, usage records and a render queue.

Timestamps stay as epoch milliseconds (`bigint`), so the zod schemas in `packages/shared` don't change.
Ids stay as today's 8-character ids.

```sql
-- in a schema the Data API doesn't expose; only the API server (a direct connection) reads it.
-- RLS is on anyway, in case the schema is ever exposed: the anon key ships in the browser.
create schema reader;

create table reader.profiles (
  user_id      uuid primary key references auth.users on delete cascade,
  created_at   bigint not null,
  storage_used bigint not null default 0          -- bytes in R2, kept by the API
);

-- what an account may use beyond the free basics; no row = not allowed
create table reader.entitlements (
  user_id    uuid not null references auth.users on delete cascade,
  feature    text not null check (feature in ('cloud_files', 'cloud_render', 'ai')),
  quota      bigint,           -- cloud_files: bytes; cloud_render: audio seconds/month; ai: tokens/month; null = unlimited
  expires_at bigint,           -- null = no end
  primary key (user_id, feature)
);

-- metered use, summed per month against entitlements.quota
create table reader.usage (
  id       bigint generated always as identity primary key,
  user_id  uuid not null references auth.users on delete cascade,
  feature  text not null,
  amount   bigint not null,     -- audio seconds rendered, tokens used
  ref      text,                -- recording or job id
  at       bigint not null
);
create index usage_user_month on reader.usage (user_id, feature, at);

-- a user's files held in R2, by hash: one object per (owner, hash), shared by their documents and companions
create table reader.blobs (
  owner_id uuid not null references auth.users on delete cascade,
  sha256   text not null check (sha256 ~ '^[a-f0-9]{64}$'),
  size     bigint not null,
  at       bigint not null,
  primary key (owner_id, sha256)
);

create table reader.documents (
  id        text primary key,
  owner_id  uuid not null references auth.users on delete cascade,
  sha256    text not null,               -- the file's identity; the file itself may be only on the user's devices
  name text not null, size bigint not null, kind text not null,
  title text not null, author text not null default '', words integer not null,
  toc jsonb not null default '[]', cover text,
  added_at bigint not null, last_opened bigint not null, finished_at bigint,
  pos_index integer, pos_at bigint,
  last_cleanup_id text, last_recording_id text,
  unique (owner_id, sha256)              -- today: unique (sha256)
);

create table reader.cleanups (
  id          text primary key,
  owner_id    uuid not null references auth.users on delete cascade,
  document_id text not null references reader.documents on delete cascade,
  name text not null, origin text not null,
  created_at bigint not null, updated_at bigint not null,
  rev integer not null default 1, marks integer not null default 0,
  map jsonb                               -- a few MB for a long book; see "Database size" below
);
create index cleanups_doc on reader.cleanups (document_id);

create table reader.companions (
  id          text primary key,
  owner_id    uuid not null references auth.users on delete cascade,
  document_id text not null references reader.documents on delete cascade,
  kind text not null, title text not null, body text not null default '',
  sha256 text, file_kind text, scope jsonb,
  created_at bigint not null, updated_at bigint not null, rev integer not null default 1
);
create index companions_doc on reader.companions (document_id);

create table reader.recordings (
  id          text primary key,
  owner_id    uuid not null references auth.users on delete cascade,
  document_id text not null references reader.documents on delete cascade,
  cleanup_id  text references reader.cleanups on delete cascade,
  voice text not null, ks real not null, format text not null,
  created_at bigint not null, updated_at bigint not null,
  meta jsonb
);
create index recordings_doc on reader.recordings (document_id);

-- segment objects live in R2 at <owner>/rec/<recording>/<key>.seg
create table reader.segments (
  recording_id text not null references reader.recordings on delete cascade,
  key  text not null,
  size integer not null,
  primary key (recording_id, key)
);

-- cloud rendering (cloud-rendering.md, "Proposed design"); also serves "live" (urgency = 'now')
create table reader.render_jobs (
  id           text primary key,
  owner_id     uuid not null references auth.users on delete cascade,
  recording_id text not null references reader.recordings on delete cascade,
  plan_key     text not null,             -- R2 object holding the segment list the browser uploaded (1–2 MB)
  urgency      text not null check (urgency in ('now', 'later')),
  from_word    integer not null default 0,
  status       text not null default 'queued' check (status in ('queued', 'running', 'done', 'failed', 'cancelled')),
  worker       text,                      -- which worker holds it
  lease_until  bigint,                    -- a worker that stops reporting loses the job
  done_segments integer not null default 0, total_segments integer not null,
  not_before   bigint, error text,
  created_at   bigint not null, updated_at bigint not null
);
create index render_jobs_queue on reader.render_jobs (status, urgency, created_at);

-- settings follow the user (today they are per device, in localStorage)
create table reader.settings (
  user_id    uuid primary key references auth.users on delete cascade,
  settings   jsonb not null,
  updated_at bigint not null
);

-- RLS on every table with no policies: the anon and authenticated roles can read nothing, and the API's
-- direct connection (the table owner) is unaffected. Ownership is enforced in the API's queries
-- (cloud-plan.md D6, D7).
alter table reader.documents enable row level security;
-- … and the same for every other table in the schema
```

**Not in the database:** AI jobs stay in memory, as in [jobs.ts](../apps/server/src/jobs.ts). That works
while there is one API instance; a second instance would need them in a table.

**Database size:** 500 MB on the free plan. Clean-up maps are the large rows: a few MB of JSON for a long
book, and Postgres compresses them roughly 3–5×. That allows a few hundred clean-ups in total. If that
becomes the limit, move `map` to R2 (`<owner>/maps/<cleanup>/<rev>.json`) and keep `rev` and `marks` in
the row.

**Granting cloud rendering to "certain accounts"** is an `insert into reader.entitlements` from the
Supabase SQL editor or a small admin script. Nothing in the app needs to change. The API checks the
entitlement on each request; the client only uses it to show or hide the options.

## Book files: on the device, in the cloud, or both?

**Recommendation:**
- **In the cloud, files stay on the user's devices by default.** Accounts with the `cloud_files`
  entitlement can also store them in R2, within a quota.
- **Self-hosting keeps today's behaviour:** the server stores everything. No other option is needed
  there.

The design already supports this. A document's identity is its file's SHA-256. Clean-ups, positions and
recordings depend on word indexes, not on where the file is kept.

- **Book metadata syncs on every device.** The cloud gets the parse results (title, TOC, cover, word
  count) and the hash, never the file.
- **When a second device opens a book**, it asks for the file once ("open *Title* from this device"). It
  checks that the hash matches and keeps the file in the Dexie cache it already has
  ([db.ts](../apps/web/src/library/db.ts)). Everything else is already synced.

| | Files on the device (cloud default) | Files in the cloud |
|---|---|---|
| Storage cost | None | ~1–5 MB per EPUB, more for PDFs |
| Copyright exposure | You never host the books | You host user uploads. You need takedown handling (a DMCA agent) and terms of service |
| A new device | Opens the file once | Works at once |
| Lost device | The user still has their files | Nothing is lost |

**Recordings are always stored in the cloud** when made by cloud rendering, because keeping them is the
whole point. They are also the largest item, at ~63 MB per novel, so 10 GB of R2 holds about 150. Charge
them to the same storage quota. Recordings made in the browser can stay on the device, or count against
the quota.

**Never deduplicate across users.** One user's segments must never be served to another user, even when
the keys match. Sharing them would turn a private recording into distributing audio of the book.

## Serving the voice model

**Recommendation:** put it in an R2 bucket under a versioned path, e.g. `models/v1/kokoro-timed-fp32.onnx`.
- Mark it `Cache-Control: public, max-age=31536000, immutable`.
- Add a CORS rule for the app's origin.
- Set `VITE_VOICE_MODELS_URL` to that folder.

The worker already downloads the model on first use and keeps it in Cache Storage
([worker.ts](../packages/voice/src/kokoro/worker.ts)). "Dynamically loaded when the user asks for it" is
therefore what it does today. The only decision is where the URL points.

| Option | Verdict |
|---|---|
| **Bundle it with the client** (on the static host) | **No.** The file is 325 MB: Cloudflare Pages refuses files over 25 MiB, and Vercel Hobby's 100 GB a month covers only about 300 first downloads. It would also come into every deploy. The ~0.5 MB voice files and `espeak-en.bin` can stay in the bundle |
| **Download from the API server** (today's `/models/`) | No in the cloud. A small free instance would spend its bandwidth and time on a static file. Keep it for self-hosting |
| **R2 bucket** (recommended) | Free egress, one bucket for everything, you control the version |
| Hugging Face Hub (a public model repo) | It works: free, CDN-backed and CORS-enabled, and Kokoro is Apache-2.0. The catch is that you depend on their rate limits and redirects. Good as a fallback URL |

Cross-origin isolation matters here: the app sends `Cross-Origin-Embedder-Policy: require-corp`, so every
cross-origin file must be fetched with CORS. A bucket without a CORS rule fails silently, and the voice
just shows as unavailable. Test this first.

## Cloud rendering for entitled accounts

1. **Recording.** Build the queue from [cloud-rendering.md](cloud-rendering.md) as the `render_jobs`
   table:
   - The browser uploads the segment list.
   - A worker leases a job and writes each segment to R2 with a presigned PUT.
   - The worker records the segment and reports progress. Each audio second is recorded in `usage`.

   This replaces the Tailscale problem from that document: workers authenticate with a worker token
   against the public API.
2. **Live playback** is the same job with `urgency = 'now'` and `from_word` set to the reading position.
   The player already plays partial recordings and uses the live voice for parts not yet rendered, so
   there's no second path to build.
   - Running warm, the first segment arrives in about a second.
   - From cold (30–90 s to pull the image, then load the model), the browser's voice covers the gap.

   A true streaming GPU voice server, like today's `/voice-api` on a GPU, needs a GPU kept warm (about
   $0.5/h even when idle). Consider it only if the cold start proves to matter.
3. **The client option** shows "Record in the cloud" in the Recording panel and an automatic
   "cloud" source in the Voice view when `/v1/me` lists `cloud_render`. Without it, the app behaves
   exactly as now.

## Changes to the current app

### Server ([apps/server](../apps/server))

| File | Change |
|---|---|
| [config.ts](../apps/server/src/config.ts) | `READER_MODE=self\|cloud`. Cloud adds: `DATABASE_URL`, `SUPABASE_URL` (for the JWT keys), the R2 endpoint, bucket and keys, `READER_APP_ORIGIN` (CORS), `ANTHROPIC_API_KEY`, `RENDER_WORKER_TOKEN` |
| [app.ts](../apps/server/src/app.ts) | The Host-header (DNS rebinding) check runs only in `self` mode. In `cloud` mode: CORS for the app's origin, and an `onRequest` hook that verifies the Supabase JWT (against the project's public keys) and sets `req.owner`. Self mode uses one fixed owner |
| [db.ts](../apps/server/src/db.ts) | Postgres in both modes (embedded PGlite when self-hosting without `DATABASE_URL`); the SQL above as numbered migrations in [apps/server/migrations](../apps/server/migrations) |
| [library.ts](../apps/server/src/library.ts) | Every method takes the owner and filters by it. The SQL is mostly portable; the methods become `async` (the routes already `await`). File and segment reads and writes go through a small blob store: disk in self mode, R2 in cloud mode. Quota checks run in `putFile` and `putSegment` |
| [plugins/library.ts](../apps/server/src/plugins/library.ts) | In cloud mode, `GET …/file` and `GET …/seg/:key` redirect (302) to a short-lived signed R2 URL, so blobs never pass through the API. `PUT /v1/files/:sha` returns 403 without `cloud_files`. New routes: `GET /v1/me` (entitlements, usage, storage) and `GET/PUT /v1/settings` |
| [plugins/ai.ts](../apps/server/src/plugins/ai.ts) | A `gemini` provider and a request-scoped `POST /v1/ai/run` for the demo, with its own limits ([cloud-plan.md](cloud-plan.md) P4). Jobs stay for self-hosting only. The copy-paste "any AI chat" flow stays free for everyone |
| new `plugins/render.ts` | The render queue: create, lease, progress, cancel, and segment upload URLs for workers |
| [plugins/web.ts](../apps/server/src/plugins/web.ts) | Not used in cloud mode: the static host serves the app, and R2 serves the models |

### Web app ([apps/web](../apps/web))

| Where | Change |
|---|---|
| [library/api.ts](../apps/web/src/library/api.ts) | `API` from `VITE_API_URL` (default `/api`). Every request sends `Authorization: Bearer <token>`, including the `keepalive` saves on page unload and the direct `fetch` in [CompanionPanel.tsx](../apps/web/src/panels/CompanionPanel.tsx). A 401 opens sign-in |
| new sign-in page | `@supabase/supabase-js` for auth only (email link and/or OAuth). Shown only when `VITE_SUPABASE_URL` is set, so self-hosting has no login, as today |
| [library/db.ts](../apps/web/src/library/db.ts) | One Dexie database per user (name it by user id), cleared on sign-out. Documents whose file isn't on this device show "open from this device", which checks the hash and caches the file |
| [state/settings.ts](../apps/web/src/state/settings.ts) | Also save to `/v1/settings` when signed in. The last write wins |
| [voice/engines.ts](../apps/web/src/voice/engines.ts) | `MODELS_URL` already reads `VITE_VOICE_MODELS_URL`, so nothing changes. Add the cloud-render option when `/v1/me` allows it |
| Recording panel | "Record in the cloud": upload the segment list, create a job, show its progress |
| Static host config | Send `Cross-Origin-Opener-Policy: same-origin` and `Cross-Origin-Embedder-Policy: require-corp` on every page (`_headers` on Cloudflare Pages, `vercel.json` on Vercel, the Headers setting on Render), plus an SPA fallback to `index.html` for `/read/…` |

### Shared ([packages/shared](../packages/shared))

- A `Me` schema (entitlements, usage, storage used and quota).
- `DocumentInfo.fileStored: boolean`.
- Schemas for the render job.

### Tools and deploy

- [tools/render](../tools/render): a `--watch` mode that leases jobs from the API with a worker token.
  The same code runs in the serverless container.
- Deploy: an R2 bucket with CORS, a Supabase project, a static site, and an API service. The
  [compose.yml](../deploy/compose.yml) home-server setup is unchanged.

### Order of work

Superseded by [cloud-plan.md](cloud-plan.md). Note the changes there: Postgres in both modes (PGlite for
development), tables in a schema the Data API doesn't expose with RLS and no policies, and the Gemini demo
in place of a hosted AI provider.

## Settle before launch

- **AI provider.** claude-runner uses one person's Claude sign-in, and that can't serve other users.
  Decided: no hosted AI, only the paste-in flow and the Gemini demo ([cloud-plan.md](cloud-plan.md) P4).
- **espeak-ng GPL-3.** Every visitor receives it, so the obligations apply. Simplest answer: publish the
  client's source. The alternatives are server-side phonemes or a permissively licensed G2P.
- **Copyright.** Storing users' books, and audio made from them, needs terms of service and a takedown
  process. Keeping files on the device by default keeps this small.
- **Free tiers in production.**
  - A Supabase free project pauses after a week of inactivity.
  - Render's free plan sleeps when idle.
  - Vercel Hobby forbids commercial use.

  This is fine for a private beta; a paid tier means at least Supabase Pro ($25/mo) and an API host that
  stays on.

## Still to check

- That `keepalive` requests carrying an `Authorization` header (which forces a CORS preflight) still go
  through on page unload in Chrome. Otherwise, proxy `/api` through the static host's rewrites to stay on
  one origin. Check those rewrites' limits on SSE.
- An R2 bucket with CORS, and the model loading under COEP `require-corp`.
- Cold start for the "now" render path on the chosen serverless GPU.

## Sources

Checked 2026-12-17:

- Supabase: [pricing](https://supabase.com/pricing), [billing](https://supabase.com/docs/guides/platform/billing-on-supabase), [free database size changelog](https://supabase.com/changelog/33121-relaxing-database-size-limit-on-free-plan-0-5-gb-database-size-per-project)
- Vercel: [Hobby plan](https://vercel.com/docs/plans/hobby), [fair use guidelines](https://vercel.com/docs/limits/fair-use-guidelines)
- Cloudflare: [Pages limits](https://developers.cloudflare.com/pages/platform/limits), [R2 pricing](https://developers.cloudflare.com/r2/platform/pricing/)
