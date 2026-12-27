/* Cloud mode: accounts (Supabase tokens, here signed with a test secret), each seeing only its own
 * library. Every route answers 404 for another account's ids; sign-in, CORS, entitlements, quotas,
 * settings, export, account deletion and rate limits. Blobs go to a folder (the S3 store is
 * tested in blobs.test.ts); the database is embedded Postgres. */
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { existsSync, mkdtempSync, readdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { SignJWT } from 'jose';
import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { buildApp } from '../src/app';
import { DiskBlobStore } from '../src/blobs';
import { loadConfig, type ServerConfig } from '../src/config';
import { openDb, type Db } from '../src/db';
import { testDb } from './testDb';

const SECRET = 'test-secret-test-secret-test-secret';
const SUPABASE = 'https://test.supabase.co';
const ORIGIN = 'https://app.example.com';
const A = randomUUID(), B = randomUUID();

const token = (sub: string, o: { secret?: string; exp?: string } = {}) => new SignJWT({ role: 'authenticated' })
  .setProtectedHeader({ alg: 'HS256' }).setSubject(sub).setIssuer(`${SUPABASE}/auth/v1`).setAudience('authenticated')
  .setIssuedAt().setExpirationTime(o.exp ?? '1h').sign(new TextEncoder().encode(o.secret ?? SECRET));

let app: FastifyInstance;
let db: Db;
let drop: () => Promise<void>;
let dataDir = '';
let blobs: DiskBlobStore;
let config: ServerConfig;
let auth: Record<string, string> = {};

function cloudConfig(extra: Partial<ServerConfig> = {}): ServerConfig {
  dataDir = mkdtempSync(join(tmpdir(), 'reader-cloud-'));
  return {
    ...loadConfig({ READER_DATA_DIR: dataDir }), mode: 'cloud', supabase: { url: SUPABASE, jwtSecret: SECRET },
    appOrigin: ORIGIN, freeStorageBytes: 1000, rateLimit: 10_000, ...extra,
  };
}

beforeAll(async () => {
  config = cloudConfig();
  const t = await testDb();
  drop = t.drop;
  db = await openDb({ url: t.url, pgliteDir: null });
  blobs = new DiskBlobStore(join(dataDir, 'blobs'), '/api');
  app = await buildApp({ config, db, blobs });
  auth = { [A]: `Bearer ${await token(A)}`, [B]: `Bearer ${await token(B)}` };
});
afterAll(async () => { await app.close(); await db.close(); await drop(); });

const as = (who: string, method: string, url: string, body?: unknown, headers: Record<string, string> = {}) =>
  app.inject({ method: method as 'GET', url: '/api/v1' + url, payload: body as object, headers: { authorization: auth[who], ...headers } });

const FILE = Buffer.from('A short book. The end.');
const SHA = createHash('sha256').update(FILE).digest('hex');
/** Upload as the app does: ask where, send it, commit. */
async function upload(who: string, sha: string, data: Buffer): Promise<number> {
  const t = await as(who, 'POST', `/files/${sha}/upload`, { size: data.length });
  if (t.statusCode !== 200) return t.statusCode;
  if (t.json()) {
    const put = await app.inject({ method: 'PUT', url: t.json().url, payload: data, headers: t.json().headers });
    if (put.statusCode !== 204) return put.statusCode;
  }
  return (await as(who, 'POST', `/files/${sha}/commit`)).statusCode;
}

const META = { sha256: SHA, name: 'b.txt', size: FILE.length, kind: 'text', title: 'Mine', author: '', words: 5, toc: [], cover: null };

describe('signing in', () => {
  it('needs a valid token, except for health', async () => {
    expect((await app.inject({ url: '/api/v1/documents' })).statusCode).toBe(401);
    const bad = [await token(A, { secret: 'another-secret-another-secret-xx' }), await token(A, { exp: '-1m' }), await token('not-a-uuid'), 'junk'];
    for (const t of bad) expect((await app.inject({ url: '/api/v1/documents', headers: { authorization: `Bearer ${t}` } })).statusCode).toBe(401);
    expect((await as(A, 'GET', '/documents')).json()).toEqual({ documents: [] });
    expect((await app.inject({ url: '/api/v1/health' })).json()).toMatchObject({ ok: true, mode: 'cloud' });
  });

  it('answers the app origin across origins (CORS), and nobody else', async () => {
    const pre = await app.inject({ method: 'OPTIONS', url: '/api/v1/documents', headers: { origin: ORIGIN, 'access-control-request-method': 'PUT' } });
    expect(pre.statusCode).toBe(204);
    expect(pre.headers['access-control-allow-origin']).toBe(ORIGIN);
    expect(pre.headers['access-control-allow-headers']).toContain('Authorization');
    const other = await app.inject({ url: '/api/v1/documents', headers: { origin: 'https://evil.example', authorization: auth[A] } });
    expect(other.headers['access-control-allow-origin']).toBeUndefined();
    // a refusal still carries CORS headers, so the app can read it
    expect((await app.inject({ url: '/api/v1/documents', headers: { origin: ORIGIN } })).headers['access-control-allow-origin']).toBe(ORIGIN);
  });

  it('has no AI jobs, and no AI profiles (copy-paste only)', async () => {
    expect((await as(A, 'GET', '/ai/profiles')).json()).toEqual({ profiles: [] });
    expect((await as(A, 'POST', '/jobs', { task: 'skip-clean', input: {} })).statusCode).toBe(404);
  });
});

describe('one account never sees another', () => {
  const ids: Record<string, string> = {};

  it('A builds a library: a book with its file on the device only, a clean-up, a note, a recording', async () => {
    expect((await as(A, 'GET', '/me')).json()).toMatchObject({ id: A, mode: 'cloud', storeFiles: false, storage: { used: 0, quota: 1000 } });
    // no cloud_files entitlement: the file stays on the device, the document is still made
    expect((await as(A, 'POST', `/files/${SHA}/upload`, { size: FILE.length })).statusCode).toBe(403);
    const d = await as(A, 'POST', '/documents', META);
    expect(d.statusCode).toBe(201);
    expect(d.json().fileStored).toBe(false);
    ids.doc = d.json().id;
    expect((await as(A, 'GET', `/documents/${ids.doc}/file`)).statusCode).toBe(404);
    ids.cleanup = (await as(A, 'POST', `/documents/${ids.doc}/cleanups`, { name: 'Rules' })).json().id;
    ids.note = (await as(A, 'POST', `/documents/${ids.doc}/companions`, { kind: 'note', title: 'N' })).json().id;
    ids.rec = (await as(A, 'POST', `/documents/${ids.doc}/recordings`, { cleanupId: null, voice: 'am_eric', ks: 1.3, format: 'opus24' })).json().id;
    const seg = await app.inject({ method: 'PUT', url: `/api/v1/recordings/${ids.rec}/seg/k-1`, payload: Buffer.alloc(100, 1),
      headers: { authorization: auth[A], 'content-type': 'application/octet-stream' } });
    expect(seg.statusCode).toBe(204);
    expect((await as(A, 'GET', '/me')).json().storage.used).toBe(100);
  });

  it('B gets 404 for every one of A’s ids, and changes nothing', async () => {
    const seg = { 'content-type': 'application/octet-stream' };
    const routes: [string, string, unknown?, Record<string, string>?][] = [
      ['GET', `/documents/${ids.doc}`], ['GET', `/documents/${ids.doc}/file`], ['PATCH', `/documents/${ids.doc}`, { lastOpened: 1 }],
      ['DELETE', `/documents/${ids.doc}`],
      ['POST', `/documents/${ids.doc}/cleanups`, { name: 'x' }], ['GET', `/cleanups/${ids.cleanup}`],
      ['PUT', `/cleanups/${ids.cleanup}`, { marks: [] }, { 'if-match': '1' }], ['PATCH', `/cleanups/${ids.cleanup}`, { name: 'x' }],
      ['DELETE', `/cleanups/${ids.cleanup}`],
      ['POST', `/documents/${ids.doc}/companions`, { kind: 'note', title: 'x' }], ['GET', `/companions/${ids.note}`],
      ['PUT', `/companions/${ids.note}`, { body: 'x' }, { 'if-match': '1' }], ['PATCH', `/companions/${ids.note}`, { title: 'x' }],
      ['GET', `/companions/${ids.note}/file`], ['DELETE', `/companions/${ids.note}`],
      ['POST', `/documents/${ids.doc}/recordings`, { cleanupId: null, voice: 'am_eric', ks: 1.3, format: 'opus24' }],
      ['GET', `/recordings/${ids.rec}`], ['PUT', `/recordings/${ids.rec}/meta`, { a: 1 }], ['GET', `/recordings/${ids.rec}/seg/k-1`],
      ['POST', `/recordings/${ids.rec}/prune`, { keep: [] }], ['DELETE', `/recordings/${ids.rec}`],
    ];
    for (const [m, url, body, h] of routes) {
      const r = await as(B, m, url, body, h);
      expect([m, url, r.statusCode]).toEqual([m, url, 404]);
    }
    const put = await app.inject({ method: 'PUT', url: `/api/v1/recordings/${ids.rec}/seg/k-2`, payload: Buffer.alloc(10), headers: { authorization: auth[B], ...seg } });
    expect(put.statusCode).toBe(404);
    // ids of A's that B names in its own requests are refused too
    const own = (await as(B, 'POST', '/documents', { ...META, title: 'B’s copy' })).json();
    expect(own.id).not.toBe(ids.doc); // the same file makes B its own document
    expect((await as(B, 'PATCH', `/documents/${own.id}`, { lastCleanupId: ids.cleanup })).statusCode).toBe(404);
    expect((await as(B, 'POST', `/documents/${own.id}/cleanups`, { name: 'x', from: ids.cleanup })).statusCode).toBe(404);
    expect((await as(B, 'GET', '/documents')).json().documents.map((d: any) => d.id)).toEqual([own.id]);
    // and A's library is as it was
    const mine = (await as(A, 'GET', `/documents/${ids.doc}`)).json();
    expect(mine).toMatchObject({ title: 'Mine', cleanups: [{ id: ids.cleanup, rev: 1 }], companions: [{ id: ids.note, rev: 1 }], recordings: [{ id: ids.rec, stored: 1 }] });
  });

  it('files are per account: A storing a book says nothing to B', async () => {
    await db.query(`INSERT INTO reader.entitlements (user_id, feature) VALUES ($1, 'cloud_files')`, [A]);
    expect(await upload(A, SHA, FILE)).toBe(204);
    expect((await as(A, 'HEAD', `/files/${SHA}`)).statusCode).toBe(200);
    expect((await as(B, 'HEAD', `/files/${SHA}`)).statusCode).toBe(404);
    expect((await as(A, 'GET', `/documents/${ids.doc}`)).json().fileStored).toBe(true);
    expect((await as(B, 'GET', '/documents')).json().documents[0].fileStored).toBe(false);
  });

  it('an upload never committed is queued for deletion after its URL expires; committing keeps it', async () => {
    const data = Buffer.from('never committed'), sha = createHash('sha256').update(data).digest('hex');
    const t = (await as(A, 'POST', `/files/${sha}/upload`, { size: data.length })).json();
    expect((await app.inject({ method: 'PUT', url: t.url, payload: data, headers: t.headers })).statusCode).toBe(204);
    const queued = () => db.query<{ at: number }>('SELECT at FROM reader.blob_deletions WHERE key = $1', [`${A}/files/${sha}`]);
    expect((await queued())[0].at).toBeGreaterThan(Date.now() + 60 * 60 * 1000);
    expect((await as(A, 'POST', `/files/${sha}/commit`)).statusCode).toBe(204);
    expect(await queued()).toEqual([]);
  });
});

describe('entitlements and quotas', () => {
  it('refuses growth past the quota (413), counting what is deleted', async () => {
    const doc = (await as(B, 'GET', '/documents')).json().documents[0].id;
    const rec = (await as(B, 'POST', `/documents/${doc}/recordings`, { cleanupId: null, voice: 'am_eric', ks: 1, format: 'opus24' })).json().id;
    const put = (key: string, n: number) => app.inject({ method: 'PUT', url: `/api/v1/recordings/${rec}/seg/${key}`, payload: Buffer.alloc(n, 2),
      headers: { authorization: auth[B], 'content-type': 'application/octet-stream' } });
    expect((await put('a', 600)).statusCode).toBe(204);
    const full = await put('b', 600);
    expect(full.statusCode).toBe(413);
    expect(full.json().error).toContain('storage is full');
    expect((await put('a', 900)).statusCode).toBe(204); // replacing counts only the difference
    expect((await as(B, 'GET', '/me')).json().storage.used).toBe(900);
    expect((await as(B, 'DELETE', `/recordings/${rec}`)).statusCode).toBe(204);
    expect((await as(B, 'GET', '/me')).json().storage.used).toBe(0);
    await db.query(`INSERT INTO reader.entitlements (user_id, feature, quota) VALUES ($1, 'storage', 5000)`, [B]);
    expect((await as(B, 'GET', '/me')).json()).toMatchObject({ storage: { used: 0, quota: 5000 }, entitlements: [{ feature: 'storage', quota: 5000 }] });
  });

  it('holds the quota when segments arrive at once, and leaves no file behind', async () => {
    const C = randomUUID();
    auth[C] = `Bearer ${await token(C)}`;
    const doc = (await as(C, 'POST', '/documents', META)).json().id;
    // one segment in each of 8 recordings: writes to one recording wait for each other anyway
    const recs: string[] = [];
    for (let i = 0; i < 8; i++) recs.push((await as(C, 'POST', `/documents/${doc}/recordings`, { cleanupId: null, voice: `v${i}`, ks: 1, format: 'opus24' })).json().id);
    const put = (r: string) => app.inject({ method: 'PUT', url: `/api/v1/recordings/${r}/seg/a`, payload: Buffer.alloc(400, 2),
      headers: { authorization: auth[C], 'content-type': 'application/octet-stream' } });
    const codes = (await Promise.all(recs.map(put))).map((r) => r.statusCode);
    expect(codes.filter((c) => c === 204)).toHaveLength(2);
    expect(codes.filter((c) => c === 413)).toHaveLength(6);
    expect((await as(C, 'GET', '/me')).json().storage.used).toBe(800);
    const files = () => recs.flatMap((r) => { const d = join(dataDir, 'blobs', C, 'rec', r); return existsSync(d) ? readdirSync(d) : []; });
    await vi.waitFor(() => expect(files()).toHaveLength(2));

    // deleted while a segment of it is being written
    for (const r of recs.slice(1)) await as(C, 'DELETE', `/recordings/${r}`);
    const real = blobs.put.bind(blobs);
    const spy = vi.spyOn(blobs, 'put').mockImplementationOnce(async (k, d) => {
      await as(C, 'DELETE', `/recordings/${recs[0]}`);
      await vi.waitFor(() => expect(existsSync(join(dataDir, 'blobs', C, 'rec', recs[0]))).toBe(false)); // swept already: only putSegment can queue it again
      await real(k, d);
    });
    expect((await put(recs[0])).json()).toEqual({ error: 'no such recording' });
    spy.mockRestore();
    await vi.waitFor(() => expect(files()).toEqual([]));
    expect((await as(C, 'GET', '/me')).json().storage.used).toBe(0);
  });

  it('limits the text kept in the database, undoing the write that passes it', async () => {
    const small = await buildApp({ config: { ...config, freeTextBytes: 5000 }, db, blobs });
    const C = randomUUID(), authorization = `Bearer ${await token(C)}`;
    const call = (method: string, url: string, payload?: unknown, headers = {}) =>
      small.inject({ method: method as 'GET', url: '/api/v1' + url, payload: payload as object, headers: { authorization, ...headers } });
    const text = (n: number) => randomBytes(n / 2).toString('hex'); // barely compresses
    const doc = (await call('POST', '/documents', META)).json().id;
    const cid = (await call('POST', `/documents/${doc}/cleanups`, { name: 'x' })).json().id;
    const map = { marks: [], x: text(1000) };
    expect((await call('PUT', `/cleanups/${cid}`, map, { 'if-match': '1' })).statusCode).toBe(200);
    const note = (await call('POST', `/documents/${doc}/companions`, { kind: 'note', title: 'n', body: text(1500) })).json().id;
    const big = { marks: [], x: text(3000) };
    const full = await call('PUT', `/cleanups/${cid}`, big, { 'if-match': '2' });
    expect(full.statusCode).toBe(413);
    expect(full.json().error).toContain('clean-ups and notes is full');
    expect((await call('GET', `/cleanups/${cid}`)).json()).toMatchObject({ rev: 2, map });
    expect((await call('DELETE', `/companions/${note}`)).statusCode).toBe(204);
    expect((await call('PUT', `/cleanups/${cid}`, big, { 'if-match': '2' })).statusCode).toBe(200);
    await small.close();
  });

  it('expired entitlements don’t count', async () => {
    const C = randomUUID();
    auth[C] = `Bearer ${await token(C)}`;
    await as(C, 'GET', '/me');
    await db.query(`INSERT INTO reader.entitlements (user_id, feature, expires_at) VALUES ($1, 'cloud_files', 1)`, [C]);
    expect((await as(C, 'GET', '/me')).json()).toMatchObject({ storeFiles: false, entitlements: [] });
  });
});

describe('the account', () => {
  it('keeps settings between devices', async () => {
    expect((await as(A, 'GET', '/settings')).statusCode).toBe(404);
    expect((await as(A, 'PUT', '/settings', [1])).statusCode).toBe(400);
    expect((await as(A, 'PUT', '/settings', { reader: { wpm: 420 } })).statusCode).toBe(200);
    expect((await as(A, 'GET', '/settings')).json()).toMatchObject({ settings: { reader: { wpm: 420 } } });
    expect((await as(B, 'GET', '/settings')).statusCode).toBe(404);
  });

  it('exports everything it holds', async () => {
    const x = (await as(A, 'GET', '/me/export')).json();
    expect(x.documents).toHaveLength(1);
    expect(x.cleanups).toHaveLength(1);
    expect(x.companions[0]).toMatchObject({ kind: 'note', body: '' });
    expect(x.recordings).toHaveLength(1);
    expect(x.settings).toEqual({ reader: { wpm: 420 } });
  });

  it('accepts gzipped bodies (large clean-up saves)', async () => {
    const { gzipSync } = await import('node:zlib');
    const cid = (await as(A, 'GET', '/documents')).json().documents[0].cleanups[0].id;
    const map = { format: 'skipmap', marks: Array.from({ length: 2000 }, (_, i) => ({ id: `m${i}`, from: i, to: i })) };
    const r = await app.inject({ method: 'PUT', url: `/api/v1/cleanups/${cid}`, payload: gzipSync(JSON.stringify(map)),
      headers: { authorization: auth[A], 'content-type': 'application/json', 'content-encoding': 'gzip', 'if-match': '1' } });
    expect(r.statusCode).toBe(200);
    expect(r.json()).toMatchObject({ rev: 2, marks: 2000 });
  });

  it('deleting the account deletes everything, files included', async () => {
    const dir = join(dataDir, 'blobs', A);
    expect(existsSync(dir)).toBe(true);
    expect((await as(A, 'DELETE', '/me')).statusCode).toBe(204);
    await vi.waitFor(() => expect(existsSync(dir)).toBe(false));
    expect((await db.query('SELECT count(*) AS n FROM reader.documents WHERE owner_id = $1', [A]))[0].n).toBe(0);
    // signing in again starts an empty account
    expect((await as(A, 'GET', '/documents')).json()).toEqual({ documents: [] });
  });
});

describe('rate limits', () => {
  it('limits requests per account per minute', async () => {
    const config = cloudConfig({ rateLimit: 3 });
    const small = await buildApp({ config, db, blobs: new DiskBlobStore(join(dataDir, 'blobs'), '/api') });
    const codes: number[] = [];
    for (let i = 0; i < 5; i++) codes.push((await small.inject({ url: '/api/v1/documents', headers: { authorization: auth[B] } })).statusCode);
    expect(codes).toEqual([200, 200, 200, 429, 429]);
    // another account has its own allowance
    expect((await small.inject({ url: '/api/v1/documents', headers: { authorization: auth[A] } })).statusCode).toBe(200);
    await small.close();
  });
});
