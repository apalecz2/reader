/* Apply database migrations and exit: the release step before a cloud deploy (servers also
 * migrate at startup, under the same lock, so this only makes a bad migration fail the deploy
 * instead of the new instances).   DATABASE_URL=… npm run migrate -w @reader/server */
import { join } from 'node:path';
import { loadConfig } from './config';
import { openDb } from './db';

const env = { ...process.env, READER_MODE: 'self' }; // only the database settings matter here
const config = loadConfig(env);
const db = await openDb({ url: config.databaseUrl, pgliteDir: join(config.dataDir, 'pg') });
const v = await db.query<{ version: number; name: string }>('SELECT version, name FROM reader.migrations ORDER BY version DESC LIMIT 1');
console.log(`database at migration ${v[0]?.version ?? 0} (${v[0]?.name ?? 'none'})`);
await db.close();
