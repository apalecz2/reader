/* The database: Postgres, through one small interface with two drivers.
 *
 *   DATABASE_URL set   postgres.js: a real server (compose's postgres, Supabase's pooler)
 *   otherwise          PGlite: Postgres compiled to WASM, in this process, kept in <data>/pg
 *                      (development, tests, and a single-user self-hosted server)
 *
 * Every table lives in the `reader` schema and every query names it (reader.documents), so
 * nothing depends on search_path, which a transaction pooler doesn't keep. Migrations are the
 * numbered files in ../migrations, run once each under an advisory lock (two instances
 * starting together don't race). bigint comes back as a JS number (ids and sizes fit). */
import { mkdirSync, readdirSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { PGlite, types } from '@electric-sql/pglite';
import postgres from 'postgres';

export type Row = Record<string, any>;

export interface Queryable {
  query<T = Row>(text: string, params?: unknown[]): Promise<T[]>;
  /** Run SQL with several statements and no parameters (migrations). */
  exec(text: string): Promise<void>;
}

export interface Db extends Queryable {
  /** Run `fn` in one transaction: committed if it returns, rolled back if it throws. */
  tx<T>(fn: (q: Queryable) => Promise<T>): Promise<T>;
  close(): Promise<void>;
}

const MIGRATIONS_DIR = join(dirname(fileURLToPath(import.meta.url)), '../migrations');

function pglite(dir: string | null): Db {
  if (dir) mkdirSync(dir, { recursive: true });
  const pg = new PGlite(dir ?? undefined, { parsers: { [types.INT8]: Number } });
  return {
    async query(text, params) { return (await pg.query(text, params as any[])).rows as any[]; },
    async exec(text) { await pg.exec(text); },
    tx: (fn) => pg.transaction((t) => fn({
      async query(text, params) { return (await t.query(text, params as any[])).rows as any[]; },
      async exec(text) { await t.exec(text); },
    })),
    close: () => pg.close(),
  };
}

function server(url: string): Db {
  const sql = postgres(url, {
    // prepare: false: Supabase's transaction pooler can't keep prepared statements
    prepare: false, max: 10, idle_timeout: 30, onnotice: () => {},
    types: {
      bigint: { to: 20, from: [20], serialize: (x: number) => String(x), parse: (x: string) => Number(x) },
      // queries pass JSON as text already; the driver's own serializer would encode it a second time
      json: { to: 114, from: [114, 3802], serialize: (x: string) => x, parse: (x: string) => JSON.parse(x) },
    },
  });
  const q = (s: postgres.Sql | postgres.TransactionSql): Queryable => ({
    async query(text, params) { return await s.unsafe(text, (params ?? []) as any[]) as any[]; },
    async exec(text) { await s.unsafe(text); },
  });
  return {
    ...q(sql),
    tx: (fn) => sql.begin((t) => fn(q(t))) as Promise<any>,
    close: () => sql.end({ timeout: 5 }),
  };
}

/** Is this a unique violation of `constraint` (e.g. documents_pkey)? */
export const isUnique = (e: unknown, constraint: string) =>
  (e as { code?: string })?.code === '23505' && String((e as Error).message).includes(`"${constraint}"`);

/** Apply the migrations not yet applied. */
export async function migrate(db: Db): Promise<number> {
  const files = readdirSync(MIGRATIONS_DIR).filter((f) => /^\d+_.+\.sql$/.test(f)).sort();
  return db.tx(async (q) => {
    // held until the transaction ends: other instances wait here, then find nothing to do
    await q.query(`SELECT pg_advisory_xact_lock(hashtext('reader-migrate'))`);
    await q.query(`CREATE SCHEMA IF NOT EXISTS reader`);
    await q.query(`CREATE TABLE IF NOT EXISTS reader.migrations (version integer PRIMARY KEY, name text NOT NULL, at bigint NOT NULL)`);
    const done = new Set((await q.query<{ version: number }>('SELECT version FROM reader.migrations')).map((r) => r.version));
    let n = 0;
    for (const f of files) {
      const version = parseInt(f, 10);
      if (done.has(version)) continue;
      await q.exec(readFileSync(join(MIGRATIONS_DIR, f), 'utf8'));
      await q.query('INSERT INTO reader.migrations (version, name, at) VALUES ($1, $2, $3)', [version, f, Date.now()]);
      n++;
    }
    return n;
  });
}

/** Open the database (DATABASE_URL, else PGlite in `pgliteDir`; null = in memory) and migrate it. */
export async function openDb(o: { url?: string | null; pgliteDir?: string | null }): Promise<Db> {
  const db = o.url ? server(o.url) : pglite(o.pgliteDir ?? null);
  try { await migrate(db); } catch (e) { await db.close().catch(() => {}); throw e; }
  return db;
}
