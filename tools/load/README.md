# Load tests

[reading.js](reading.js) is a k6 scenario of people reading: each virtual user opens the library and a
book, then for a minute saves its position every 5 seconds, edits a shared clean-up (conflicts are
expected and checked), and writes and reads recording segments. That is a heavier mix than real reading:
50 virtual users stand for a few hundred people reading at once.

Install [k6](https://grafana.com/docs/k6/latest/set-up/install-k6/), then:

```sh
# self-hosted, against a throwaway server (it adds and deletes a book per account)
READER_DATA_DIR=/tmp/reader-load npm run server
k6 run tools/load/reading.js

# the cloud, against staging: one Supabase access token per test account (sign in as each, copy
# the token from the app's local storage or with supabase-js); more accounts spread the rows
k6 run -e API=https://api.staging.example.com/api -e TOKENS=<jwt>,<jwt> -e VUS=200 tools/load/reading.js
```

Options: `VUS` (50), `RAMP` (1m), `HOLD` (3m). Never point it at production: it writes.

## What passing means

The thresholds in the script fail the run when:

| | Limit |
|---|---|
| Failed requests | ≥ 1% |
| Reads, p95 | ≥ 300 ms |
| Writes, p95 | ≥ 500 ms |

What to raise when they fail is in the scale table of [docs/cloud-plan.md](../../docs/cloud-plan.md).
In short: Cloud Run's `--max-instances` and `READER_RATE_LIMIT` for request rate; Supabase's compute
size, then the pool size in [db.ts](../../apps/server/src/db.ts) times instances, for database time.

## Failures worth trying on staging

- Stop the database mid-run (pause the Supabase project): requests fail with 500s and health turns
  503; nothing is half-written, and the app keeps working read-only from its device cache.
- Revoke the bucket token: uploads fail, the library still lists; deletions wait in
  `reader.blob_deletions` and drain once it is back.
- Deploy mid-run: Cloud Run drains old instances; there should be no failed requests.

Record the baseline of each run (date, instance count, VUS, p95s) at the end of this file.

## Baselines

_None yet. Staging needs to exist first._
