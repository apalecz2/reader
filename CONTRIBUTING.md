# Contributing

Issues and pull requests are welcome. For anything bigger than a fix, open an issue first so we can agree
on the approach.

## Setup

Node 24+, and Chrome for the end-to-end checks.

```sh
npm install
READER_DATA_DIR=./.data npm run server   # the server, with an embedded database, at :8787
npm run dev                              # the app at http://localhost:5173
```

The server runs self-hosted (no accounts) by default. The cloud mode's tests sign their own tokens, so
no Supabase project is needed to work on it.

## Before a pull request

The same as CI ([.github/workflows/ci.yml](.github/workflows/ci.yml)):

```sh
npm run typecheck
npm test
npm run build && npm run e2e -w @reader/web
```

The end-to-end checks are Playwright journeys in [apps/web/e2e/specs](apps/web/e2e/specs), one file per user path,
each against its own server and empty library. Run one with `npx playwright test -c apps/web/e2e reading`; a
failure leaves a trace in `apps/web/test-results/` (`npx playwright show-trace <file>`). The natural-voice
journey needs WebGPU and the model files: add `E2E_GPU=1`.

## How the code is laid out

[README.md](README.md) has the map. A few rules hold everywhere:

- Everything crossing client and server is a zod schema in `packages/shared`.
- Every database query is scoped by owner, in self-hosted mode too (it has one fixed owner). A route that
  takes an id answers 404, not 403, for someone else's id; [owners.test.ts](apps/server/test/owners.test.ts)
  checks each route, so add a new one there.
- Schema changes are a new numbered file in `apps/server/migrations/`; never edit one that has shipped.
- Nothing on the server may keep state in memory that another instance would need (the cloud runs
  several). Blobs go through `BlobStore`, deletions through `reader.blob_deletions`.
- Loaders stay word-for-word identical to the prototypes; the golden tests enforce it.

## License

By contributing you agree that your work is licensed under the [GPL-3.0](LICENSE), like the rest of the
project.
