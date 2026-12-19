/* The reader server in cloud mode, for the end-to-end run: accounts whose tokens are signed with a
 * test secret (as server/test/owners.test.ts does), embedded Postgres, blobs in a folder, and the
 * cloud build (dist-cloud) served on the same origin, which a CDN does in production.
 *   tsx apps/web/e2e/cloud-server.ts   (READER_DATA_DIR, READER_WEB_DIR=…/dist-cloud)
 * E2E_GRANTS: entitlements to give before start, as granted by hand in production:
 *   [{ "user": "<uuid>", "feature": "cloud_files" | "storage", "quota": bytes? }] */
import { createServer } from 'node:net';
import { join, resolve } from 'node:path';
import { buildApp } from '../../server/src/app';
import { DiskBlobStore } from '../../server/src/blobs';
import { loadConfig } from '../../server/src/config';
import { openDb } from '../../server/src/db';
import { webPlugin } from '../../server/src/plugins/web';
import { JWT_SECRET, SUPABASE_URL } from './cloud';

// pick the port first: the app's origin (for CORS) has to be known before the server is built
const port = await new Promise<number>((res) => { const s = createServer().listen(0, '127.0.0.1', () => { const p = (s.address() as any).port; s.close(() => res(p)); }); });
const origin = `http://127.0.0.1:${port}`;
const base = loadConfig();
const config = {
  ...base, mode: 'cloud' as const, port, supabase: { url: SUPABASE_URL, jwtSecret: JWT_SECRET }, appOrigin: origin,
  webDir: resolve(process.env.READER_WEB_DIR!), rateLimit: 100_000,
};
const db = await openDb({ pgliteDir: null });
for (const g of JSON.parse(process.env.E2E_GRANTS || '[]') as { user: string; feature: string; quota?: number }[]) {
  await db.query('INSERT INTO reader.users (id, created_at) VALUES ($1, $2) ON CONFLICT (id) DO NOTHING', [g.user, Date.now()]);
  await db.query('INSERT INTO reader.entitlements (user_id, feature, quota) VALUES ($1, $2, $3)', [g.user, g.feature, g.quota ?? null]);
}
const app = await buildApp({ config, logger: true, db, blobs: new DiskBlobStore(join(config.dataDir, 'blobs'), '/api') });
// cloud mode serves only the API; serve the app as the static host would
await app.register(webPlugin, { config });
await app.listen({ host: '127.0.0.1', port });
const stop = async () => { await app.close(); process.exit(0); };
process.on('SIGINT', stop);
process.on('SIGTERM', stop);
