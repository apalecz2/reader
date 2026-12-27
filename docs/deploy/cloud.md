# Running the managed cloud

The hosted version of Reader: accounts, one library per account, files on the user's devices unless the
account may store them. This is the runbook for the production setup. The design is in
[../managed-cloud.md](../managed-cloud.md); what was built and why is in [../cloud-plan.md](../cloud-plan.md).
Self-hosting needs none of this ([../self-hosting/](../self-hosting/README.md)).

```
browser ── app.example.com ─────────── Cloudflare Pages (the static app)
   │  ├─── auth ────────────────────── Supabase Auth (magic link, Google/GitHub)
   │  ├─── api.example.com/api/v1 ──── Cloud Run: the reader server, READER_MODE=cloud
   │  │                                   ├─ Supabase Postgres (transaction pooler)
   │  │                                   └─ R2 bucket reader-blobs (private)
   │  ├─── presigned PUT/GET ───────── R2 reader-blobs (book files; the API redirects downloads)
   │  └─── models.example.com/v1/ ──── R2 bucket reader-models (public, immutable)
```

Free tiers cover a portfolio's traffic: Pages (unlimited static requests), Supabase (500 MB database,
50k monthly users), R2 (10 GB, no egress fees), Cloud Run (2M requests a month, scales to zero). The code
has no single-instance state (jobs aside, which cloud mode doesn't run), so growing is changing limits,
not code: see the scale table in [../cloud-plan.md](../cloud-plan.md).

## 1. Supabase

1. Create a project. Note the URL (`https://<ref>.supabase.co`) and the anon (publishable) key.
2. **Authentication → URL configuration:** Site URL `https://app.example.com`; redirect URLs
   `https://app.example.com/**` (and a Pages preview pattern if you use previews).
3. **Authentication → Providers:** email is on by default (magic links). Add Google and/or GitHub if
   wanted; their callback is `https://<ref>.supabase.co/auth/v1/callback`.
4. **Authentication → Emails → SMTP:** set a real sender (Resend, Postmark, SES). The built-in one sends
   only a few emails an hour and is for testing.
5. Use the asymmetric JWT signing keys (the default for new projects): the API then verifies tokens
   against the project's public keys and needs no secret. For an older project still on the shared
   secret, set `SUPABASE_JWT_SECRET` on the API instead.
6. Connection strings (**Connect**): the **transaction pooler** (port 6543) is the API's `DATABASE_URL`;
   the **session pooler or direct** connection (port 5432) is for migrations and backups
   (`DATABASE_URL_DIRECT`).
7. Leave **Data API → exposed schemas** as they are. The `reader` schema must not be exposed: its tables
   have row-level security on with no policies, so only the API (the table owner) can read them.

The API creates its tables on first start. Accounts are Supabase's `auth.users`; the API adds a
`reader.users` row the first time each one calls it.

## 2. Cloudflare R2

1. Buckets: `reader-blobs` (private) and `reader-models` (public, through a custom domain such as
   `models.example.com`). Optionally `reader-backups` with a lifecycle rule deleting objects after 30 days.
2. On `reader-blobs`, set the CORS rules in [r2-cors.json](r2-cors.json) (bucket → Settings → CORS
   policy). Origins are `*` on purpose: a download is the API's redirect to a presigned URL, and a
   redirected cross-origin request carries `Origin: null`. Presigned URLs are the access control.
3. On `reader-models`, the same rules with `"AllowedMethods": ["GET", "HEAD"]` (the app is
   cross-origin isolated, so the model must be fetched with CORS).
4. An API token with Object Read & Write on `reader-blobs` (and `reader-backups`): its access key id and
   secret are `S3_ACCESS_KEY_ID` and `S3_SECRET_ACCESS_KEY`; `S3_ENDPOINT` is
   `https://<account id>.r2.cloudflarestorage.com`.
5. The voice model, once per model version, under a new prefix each time (files never change in place,
   so they can be cached forever):

   ```sh
   python3 tools/voice-assets/export.py --out out/v1
   rclone copy out/v1 r2:reader-models/v1 --header-upload "Cache-Control: public, max-age=31536000, immutable"
   ```

## 3. The API on Cloud Run

One-time setup (the [deploy workflow](../../.github/workflows/deploy-cloud.yml) does every later deploy):

```sh
P=<project id>; R=us-central1
gcloud services enable run.googleapis.com artifactregistry.googleapis.com secretmanager.googleapis.com iamcredentials.googleapis.com
gcloud artifacts repositories create reader --repository-format docker --location $R
printf '%s' '<transaction pooler URL>' | gcloud secrets create reader-database-url --data-file=-
printf '%s' '<R2 secret>'              | gcloud secrets create reader-s3-secret --data-file=-
printf '%s' '<service role key>'       | gcloud secrets create reader-supabase-service-role --data-file=-
```

The service role key is used for one thing: deleting a person's sign-in when they delete their account.

A deploy service account (`roles/run.admin`, `roles/artifactregistry.writer`,
`roles/iam.serviceAccountUser`) reached from GitHub through Workload Identity Federation (no key file:
[google-github-actions/auth](https://github.com/google-github-actions/auth#workload-identity-federation-through-a-service-account)).
The runtime service account needs `roles/secretmanager.secretAccessor`.

GitHub repository **variables**: `GCP_PROJECT`, `GCP_REGION`, `GCP_WIF_PROVIDER`, `GCP_SERVICE_ACCOUNT`,
`API_URL`, `APP_ORIGIN`, `SUPABASE_URL`, `S3_ENDPOINT`, `S3_BUCKET`, `S3_ACCESS_KEY_ID`. **Secrets**:
`DATABASE_URL_DIRECT`. Push to `main` and the workflow runs the tests, builds, migrates, deploys and checks health.

Map `api.example.com` to the service (Cloud Run domain mappings, or a Cloudflare proxied CNAME to the
`run.app` URL with an Origin Rule rewriting the Host).

Cloud mode environment ([config.ts](../../apps/server/src/config.ts)); it refuses to start without the
required ones:

| Variable | |
|---|---|
| `READER_MODE=cloud` | Required |
| `DATABASE_URL` | Required. The transaction pooler |
| `S3_ENDPOINT`, `S3_BUCKET`, `S3_ACCESS_KEY_ID`, `S3_SECRET_ACCESS_KEY`, `S3_REGION` (`auto`) | Required |
| `SUPABASE_URL` | Required |
| `READER_APP_ORIGIN` | Required. The only origin allowed to call (CORS) |
| `SUPABASE_JWT_SECRET` | Only for projects on the legacy shared secret |
| `SUPABASE_SERVICE_ROLE_KEY` | To delete sign-ins with accounts |
| `READER_FREE_STORAGE_MB` | 200. Storage for accounts with no `storage` entitlement |
| `READER_FREE_TEXT_MB` | 20. Database space per account for clean-ups, notes and covers |
| `READER_RATE_LIMIT` | 600 requests a minute per account (per IP before sign-in), per instance |

## 4. The app on Cloudflare Pages

Connect the repository; Pages builds every push to `main` (and previews for branches).

| Setting | Value |
|---|---|
| Build command | `npm ci && npm run build` |
| Output directory | `apps/web/dist` |
| Environment | `NODE_VERSION=24` |
| | `VITE_SUPABASE_URL=https://<ref>.supabase.co`, `VITE_SUPABASE_ANON_KEY=<anon key>` |
| | `VITE_SUPABASE_OAUTH=google,github` (the providers enabled in step 1.3; empty for email only) |
| | `VITE_API_URL=https://api.example.com/api` |
| | `VITE_VOICE_MODELS_URL=https://models.example.com/v1/` |
| | `VITE_VOICE_SERVER=off` (the cloud has no CPU voice server) |

With `VITE_SUPABASE_URL` set, the build writes `dist/_headers`: cross-origin isolation (the in-browser
voice needs it), security headers, and long caching for hashed assets. Add the custom domain
`app.example.com`.

## 5. Daily chores

The [maintenance workflow](../../.github/workflows/maintenance.yml) runs at 04:17 UTC: a health request
(which also keeps a free Supabase project from pausing after a week idle) and a backup of the `reader`
schema and the sign-ins to `reader-backups`. It needs `BACKUP_BUCKET`, `S3_ENDPOINT`,
`BACKUP_S3_ACCESS_KEY_ID` (a token that can write the backups bucket, not the API's own), and the
secrets `DATABASE_URL_DIRECT` and `BACKUP_S3_SECRET_ACCESS_KEY` (that token's secret). Supabase's own daily backups are on paid plans only. Blobs aren't
backed up: R2 keeps them durably, and a deleted account's files are meant to be gone.

Restore into a fresh project: `pg_restore --no-owner -d "$DATABASE_URL_DIRECT" auth-*.dump` and then the
reader dump; the API migrates nothing further if the dump is current.

## 6. Accounts and entitlements

Everyone gets a library with files kept on their devices, and `READER_FREE_STORAGE_MB` for recordings.
More is an entitlement, granted in the Supabase SQL editor:

```sql
-- keep book files in the cloud
INSERT INTO reader.entitlements (user_id, feature)
SELECT id, 'cloud_files' FROM auth.users WHERE email = 'someone@example.com';
-- 5 GB of storage instead of the free amount, for 30 days
INSERT INTO reader.entitlements (user_id, feature, quota, expires_at)
SELECT id, 'storage', 5e9, (extract(epoch FROM now() + interval '30 days') * 1000)::bigint
FROM auth.users WHERE email = 'someone@example.com';
```

Times in `reader.*` are milliseconds since 1970. A later payment integration only has to write these
rows.

## 7. Watching it

- Health: `GET https://api.example.com/api/v1/health` checks the database and the bucket. Point an
  uptime monitor at it (Better Stack, UptimeRobot).
- Logs: Cloud Run's logs, JSON, one line per request with the account id (never an email).
- Limits worth an alert: Supabase database size (500 MB free), R2 storage, Cloud Run instance count.
- Load: [../../tools/load/](../../tools/load/README.md) has the k6 scenarios to run against staging before
  raising limits.
