/* A clean database per test file: a new one on the server at TEST_DATABASE_URL (CI's Postgres, so
 * the postgres.js driver is tested too), else null: embedded Postgres. */
import { randomBytes } from 'node:crypto';
import postgres from 'postgres';

export async function testDb(): Promise<{ url: string | null; drop: () => Promise<void> }> {
  const base = process.env.TEST_DATABASE_URL;
  if (!base) return { url: null, drop: async () => {} };
  const name = `reader_test_${randomBytes(6).toString('hex')}`;
  const admin = postgres(base, { max: 1, onnotice: () => {} });
  await admin.unsafe(`CREATE DATABASE ${name}`);
  const url = new URL(base);
  url.pathname = `/${name}`;
  return { url: url.href, drop: async () => { await admin.unsafe(`DROP DATABASE ${name} WITH (FORCE)`); await admin.end(); } };
}
