# Configuration

Everything is an environment variable of the reader server ([config.ts](../../apps/server/src/config.ts)).
In Docker, set them in `deploy/compose.yml` (or `deploy/.env` for the ones it passes through).

## Self-hosted

| Variable | Default | What it does |
|---|---|---|
| `READER_MODE` | `self` | `self`: one library, no login. `cloud`: accounts ([../deploy/cloud.md](../deploy/cloud.md)) |
| `READER_HOST` | `127.0.0.1` (`0.0.0.0` in Docker) | Address to listen on |
| `READER_PORT` (or `PORT`) | `8787` | Port to listen on |
| `READER_DATA_DIR` | `data` (`/data` in Docker) | Book files and recordings (`blobs/`); the embedded database (`pg/`) |
| `DATABASE_URL` | none: embedded | A Postgres 15+ to use instead of the embedded one |
| `READER_ALLOWED_HOSTS` | none | Extra host names the server answers to, comma separated; `*.example.com` for subdomains ([access.md](access.md)) |
| `READER_WEB_DIR` | `apps/web/dist` | The built app it serves |
| `READER_MODELS_DIR` | none | The in-browser voice's model files, served at `/models/` |
| `READER_VOICE_URL` | none | The CPU voice server, proxied at `/voice-api` |
| `CLAUDE_RUNNER_URL`, `CLAUDE_RUNNER_KEY` or `CLAUDE_RUNNER_KEY_FILE` | none | AI clean-up through claude-runner ([ai.md](ai.md)) |
| `READER_PROFILES` | built in | Path to a JSON file replacing the AI profiles |
| `READER_JOB_CONCURRENCY` | `1` | AI jobs run at once |

Book files and recordings can live in S3-compatible storage instead of `READER_DATA_DIR` (MinIO,
Cloudflare R2, AWS S3) by setting `S3_ENDPOINT`, `S3_BUCKET`, `S3_ACCESS_KEY_ID`, `S3_SECRET_ACCESS_KEY`
and optionally `S3_REGION` (`auto`). The bucket needs the CORS rules in
[../deploy/r2-cors.json](../deploy/r2-cors.json), since browsers fetch files from it directly.

## Voice server

`workers/voice/server.py --help`: `--unload-after` (120 s), `--threads` (2), `--queue` (8), `--nice` (10),
`--provider`, `--preload`.
