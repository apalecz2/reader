# Backup and restore

Two things hold your library; back up both, at the same moment if you can:

| What | Where (Docker) | Holds |
|---|---|---|
| The database | `reader_postgres` volume | Books' metadata and positions, clean-ups, notes, recording indexes, settings |
| The files | `reader_data` volume, `blobs/` | Book files and recording audio |

Everything else (`web-models`, `voice-models`) can be downloaded again.

## Back up

```sh
cd reader/deploy
day=$(date +%F)
docker compose exec -T postgres pg_dump -U reader -Fc reader > reader-$day.dump
docker run --rm -v reader_data:/data:ro -v "$PWD":/out alpine tar czf /out/reader-data-$day.tgz -C /data .
```

Run it from cron nightly and copy the two files off the machine. Dump the database first, then copy
the files, as above: a file is written before the database points at it, and deleted only after the
database stops pointing at it. So the only gap is something deleted between the two
steps, which the restored library then shows as a missing file.

Every library can also be exported as JSON (without book files and audio):
`curl https://<your server>/api/v1/me/export > reader-export.json`.

## Restore

```sh
docker compose stop reader
docker compose exec -T postgres pg_restore -U reader -d reader --clean --if-exists < reader-2026-01-31.dump
docker run --rm -v reader_data:/data -v "$PWD":/in alpine sh -c 'rm -rf /data/* && tar xzf /in/reader-data-2026-01-31.tgz -C /data'
docker compose start reader
```

Without Docker, with the embedded database: stop the server and copy `READER_DATA_DIR` whole
(`pg/` and `blobs/`).
