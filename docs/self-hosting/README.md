# Self-hosting Reader

Reader runs on one machine you own and every device you use opens the same library: books, clean-ups,
recordings, reading positions and settings. There are no accounts: whoever can reach the server is the
reader. Access is limited by where the port is reachable from ([access.md](access.md)).

| Page | What it covers |
|---|---|
| This page | Quick start, the voice model, upgrades |
| [access.md](access.md) | Tailscale, or a reverse proxy with your own domain |
| [ai.md](ai.md) | AI clean-up: your own chat (default), or a claude-runner service |
| [backup.md](backup.md) | What to back up, and restoring it |
| [configuration.md](configuration.md) | Every environment variable |

## Quick start (Docker)

Needs Docker with Compose, on amd64 or arm64 (a Raspberry Pi 5 works; the CPU voice is slow there).

```sh
git clone https://github.com/apalecz2/reader.git && cd reader/deploy
cp example.env .env                     # set POSTGRES_PASSWORD (openssl rand -hex 24)
docker compose up -d
```

That starts three containers:

| Service | What it does |
|---|---|
| `reader` | The app and its API on `127.0.0.1:8787`; book files and recordings in the `reader_data` volume |
| `postgres` | The library database, in the `reader_postgres` volume; reachable only inside compose |
| `reader-voice` | Optional. Kokoro on the CPU for devices without WebGPU. Loads on first request, exits after 2 idle minutes (`cpus: 2`, `mem_limit: 3g`) |

Then make it reachable over HTTPS ([access.md](access.md)). HTTPS is not optional: the in-browser voice,
the device cache and recording all need a secure origin. With Tailscale it is one command:

```sh
tailscale serve --bg --https=443 http://127.0.0.1:8787
```

## The voice model

Read-aloud works without any of this (browser voices). For the natural voice, download the model once:

```sh
# the voice server's model (for devices without WebGPU)
docker compose run --rm reader-voice python -m focal_voice.download_models
# the files browsers download to run the voice themselves (~325 MB, served at /models/)
docker compose run --rm -v reader_web-models:/web-models reader-voice \
  python tools/voice-assets/export.py --out /web-models --copy
```

After either, **Check again** in the app's Voice view picks it up without a restart. To leave the CPU voice
out entirely, delete the `reader-voice` service and `READER_VOICE_URL` from `compose.yml`: devices
without WebGPU then use Kokoro in WASM (≤ 250 wpm) or browser voices.

## Upgrades

```sh
cd reader/deploy && git pull && docker compose pull && docker compose up -d
```

Database migrations run on start. Pin a release with `READER_VERSION=1.2` in `.env` to upgrade on your
own schedule. Back up first ([backup.md](backup.md)).

**From a version before Postgres** (your `reader_data` volume has a `reader.db`): the first start imports
it into Postgres, keeping every id, so links and bookmarks still work. The old file is renamed
`reader.db.imported` and nothing else is removed: delete it once you're happy. The import runs only into
an empty library.

## Without Docker

Node 24+:

```sh
npm ci && npm run build
READER_DATA_DIR=/srv/reader npm run server     # http://127.0.0.1:8787
```

Without `DATABASE_URL` the server keeps its database embedded in `READER_DATA_DIR/pg` (PGlite: Postgres
compiled to WebAssembly, no install). That is fine for one person; for more, or for `pg_dump` backups,
point `DATABASE_URL` at a Postgres 15+.
