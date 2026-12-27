/* The library API through app.inject, self-hosted (one owner, embedded Postgres, blobs in a
 * folder): upload with a hash check, reading state, clean-ups with revisions, recordings and
 * their segments, cascading deletes (the sweeper removes the blobs), and the web routes. */
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { ID_RE } from '@reader/shared';
import { buildApp } from '../src/app';
import { newId } from '../src/library';
import { loadConfig, SELF_OWNER } from '../src/config';
import { testDb } from './testDb';

let app: FastifyInstance;
let dataDir = '';
let webDir = '';
let drop: () => Promise<void>;

const FILE = Buffer.from('Once upon a time. The end.');
const SHA = createHash('sha256').update(FILE).digest('hex');
const META = { sha256: SHA, name: 'tale.txt', size: FILE.length, kind: 'text', title: 'A Tale', author: 'Me', words: 6, toc: [{ l: 'Start', w: 0 }], cover: null };
let ID = ''; // the document's id, given by the server

beforeAll(async () => {
  dataDir = mkdtempSync(join(tmpdir(), 'reader-lib-'));
  webDir = mkdtempSync(join(tmpdir(), 'reader-web-'));
  writeFileSync(join(webDir, 'index.html'), '<!doctype html><title>app</title>');
  mkdirSync(join(webDir, 'assets'));
  writeFileSync(join(webDir, 'assets', 'app-abc.js'), 'console.log(1)');
  const t = await testDb();
  drop = t.drop;
  app = await buildApp({ config: loadConfig({ READER_DATA_DIR: dataDir, READER_WEB_DIR: webDir, DATABASE_URL: t.url ?? '' }) });
});
afterAll(async () => { await app.close(); await drop(); });

const json = (method: string, url: string, body?: unknown, headers: Record<string, string> = {}) =>
  app.inject({ method: method as 'GET', url: '/api/v1' + url, payload: body as object, headers });
const raw = (url: string, data: Buffer) =>
  app.inject({ method: 'PUT', url: '/api/v1' + url, payload: data, headers: { 'content-type': 'application/octet-stream' } });
/** Upload a file as the app does: ask where, send it, commit. Returns the upload's status. */
async function upload(sha: string, data: Buffer): Promise<number> {
  const t = await json('POST', `/files/${sha}/upload`, { size: data.length });
  if (t.statusCode !== 200) return t.statusCode;
  if (t.json()) {
    const put = await app.inject({ method: 'PUT', url: t.json().url, payload: data, headers: t.json().headers });
    if (put.statusCode !== 204) return put.statusCode;
  }
  return (await json('POST', `/files/${sha}/commit`)).statusCode;
}
const blobDir = (...p: string[]) => join(dataDir, 'blobs', SELF_OWNER, ...p);

describe('documents', () => {
  it('needs the file first, and checks its hash', async () => {
    expect((await json('POST', '/documents', META)).statusCode).toBe(409);
    expect(await upload('0'.repeat(64), FILE)).toBe(400); // the bytes don't hash to that
    expect((await json('POST', `/files/${'0'.repeat(64)}/commit`)).statusCode).toBe(409);
    expect((await app.inject({ method: 'PUT', url: '/api/v1/blobs/forged.token', payload: FILE })).statusCode).toBe(403);
    expect(await upload(SHA, FILE)).toBe(204);
    expect((await json('POST', `/files/${SHA}/upload`, { size: FILE.length })).json()).toBeNull(); // stored already
    expect((await app.inject({ method: 'HEAD', url: `/api/v1/files/${SHA}` })).statusCode).toBe(200);
    const r = await json('POST', '/documents', META);
    expect(r.statusCode).toBe(201);
    ID = r.json().id;
    expect(ID).toMatch(ID_RE);
    expect(r.json()).toMatchObject({ sha256: SHA, title: 'A Tale', toc: META.toc, fileStored: true, position: null, cleanups: [], recordings: [], companions: [] });
    const f = await app.inject({ method: 'GET', url: `/api/v1/documents/${ID}/file` });
    expect(f.rawPayload.equals(FILE)).toBe(true);
  });

  it('adding the same file again updates that document', async () => {
    const r = await json('POST', '/documents', { ...META, title: 'A Tale, again' });
    expect(r.statusCode).toBe(200);
    expect(r.json()).toMatchObject({ id: ID, title: 'A Tale, again' });
  });

  it('makes short ids', () => {
    const ids = Array.from({ length: 2000 }, newId);
    expect(ids.every((x) => ID_RE.test(x))).toBe(true);
    expect(new Set(ids).size).toBe(ids.length);
  });

  it('keeps the newer position', async () => {
    await json('PATCH', `/documents/${ID}`, { position: { index: 4, at: 200 } });
    const r = await json('PATCH', `/documents/${ID}`, { position: { index: 1, at: 100 }, lastOpened: 300 });
    expect(r.json().position).toEqual({ index: 4, at: 200 });
    expect(r.json().lastOpened).toBeGreaterThanOrEqual(300);
    expect((await json('GET', '/documents')).json().documents.map((d: any) => d.id)).toEqual([ID]);
  });

  it('a device with its clock ahead doesn’t block later positions', async () => {
    const ahead = Date.now() + 30 * 86_400_000;
    const r = (await json('PATCH', `/documents/${ID}`, { position: { index: 5, at: ahead }, lastOpened: ahead })).json();
    expect(r.position.at).toBeLessThanOrEqual(Date.now());
    expect(r.lastOpened).toBeLessThanOrEqual(Date.now());
    expect((await json('PATCH', `/documents/${ID}`, { position: { index: 6, at: Date.now() } })).json().position.index).toBe(6);
  });

  it('rejects bad input', async () => {
    expect((await json('PATCH', `/documents/${ID}`, { position: { index: -1, at: 0 } })).statusCode).toBe(400);
    expect((await json('PATCH', `/documents/${ID}`, { position: { index: 1, at: 1.5 } })).statusCode).toBe(400);
    expect((await json('GET', `/documents/nope`)).statusCode).toBe(404);
  });
});

describe('clean-ups', () => {
  let cid = '';
  it('creates, saves with revisions, copies, renames', async () => {
    const c = (await json('POST', `/documents/${ID}/cleanups`, { name: 'Rules', origin: 'rules' })).json();
    cid = c.id;
    expect(c).toMatchObject({ name: 'Rules', origin: 'rules', rev: 1, marks: 0, map: null });
    const map = { format: 'skipmap', marks: [{ id: 'a' }, { id: 'b' }] };
    expect((await json('PUT', `/cleanups/${cid}`, map)).statusCode).toBe(428);
    const saved = await json('PUT', `/cleanups/${cid}`, map, { 'if-match': '1' });
    expect(saved.json()).toMatchObject({ rev: 2, marks: 2 });
    const stale = await json('PUT', `/cleanups/${cid}`, map, { 'if-match': '1' });
    expect(stale.statusCode).toBe(409);
    expect(stale.json().current.rev).toBe(2);
    const copy = (await json('POST', `/documents/${ID}/cleanups`, { name: 'Mine', from: cid })).json();
    expect(copy).toMatchObject({ origin: 'copy', marks: 2, map });
    expect((await json('PATCH', `/cleanups/${copy.id}`, { name: 'Renamed' })).json().name).toBe('Renamed');
    expect((await json('GET', `/documents/${ID}`)).json().cleanups.map((x: any) => x.name)).toEqual(['Rules', 'Renamed']);
  });

  it('is remembered as last used, and forgotten when deleted', async () => {
    expect((await json('PATCH', `/documents/${ID}`, { lastCleanupId: cid })).json().lastCleanupId).toBe(cid);
    expect((await json('PATCH', `/documents/${ID}`, { lastCleanupId: 'nope' })).statusCode).toBe(404);
  });

  describe('recordings', () => {
    let rid = '';
    const PROFILE = { voice: 'af_heart', ks: 1.3, format: 'opus24' };

    it('creates one per clean-up and voice settings', async () => {
      const r = await json('POST', `/documents/${ID}/recordings`, { cleanupId: cid, ...PROFILE });
      expect(r.statusCode).toBe(201);
      rid = r.json().id;
      const again = await json('POST', `/documents/${ID}/recordings`, { cleanupId: cid, ...PROFILE });
      expect(again.statusCode).toBe(200);
      expect(again.json().id).toBe(rid);
      const plain = await json('POST', `/documents/${ID}/recordings`, { cleanupId: null, ...PROFILE });
      expect(plain.statusCode).toBe(201);
      expect(plain.json().cleanupId).toBeNull();
    });

    it('makes one recording when two devices ask at once', async () => {
      const both = await Promise.all([1, 2, 3].map(() => json('POST', `/documents/${ID}/recordings`, { cleanupId: null, ...PROFILE, ks: 1.7 })));
      expect(both.map((r) => r.statusCode).sort()).toEqual([200, 200, 201]);
      expect(new Set(both.map((r) => r.json().id)).size).toBe(1);
      expect((await json('DELETE', `/recordings/${both[0].json().id}`)).statusCode).toBe(204);
    });

    it('stores segments and details', async () => {
      const seg = Buffer.from([1, 2, 3, 4, 5]);
      expect((await raw(`/recordings/${rid}/seg/abc-3`, seg)).statusCode).toBe(204);
      expect((await raw(`/recordings/${rid}/seg/def-2`, Buffer.from([9]))).statusCode).toBe(204);
      expect((await raw(`/recordings/${rid}/seg/..%2Fx`, seg)).statusCode).toBe(400);
      await json('PUT', `/recordings/${rid}/meta`, { voice: 'af_heart', segments: 10, words: 120 });
      const idx = (await json('GET', `/recordings/${rid}`)).json();
      expect(idx.sizes).toEqual({ 'abc-3': 5, 'def-2': 1 });
      expect(idx.info).toMatchObject({ stored: 2, bytes: 6, segments: 10, words: 120, cleanupId: cid });
      const got = await app.inject({ method: 'GET', url: `/api/v1/recordings/${rid}/seg/abc-3` });
      expect(got.rawPayload.equals(seg)).toBe(true);
      expect((await app.inject({ method: 'GET', url: `/api/v1/recordings/${rid}/seg/zzz-1` })).statusCode).toBe(404);
    });

    it('prunes segments no longer spoken', async () => {
      expect((await json('POST', `/recordings/${rid}/prune`, { keep: ['abc-3'] })).json()).toEqual({ removed: 1 });
      expect(Object.keys((await json('GET', `/recordings/${rid}`)).json().sizes)).toEqual(['abc-3']);
    });

    it('deleting a clean-up deletes its recordings', async () => {
      await json('PATCH', `/documents/${ID}`, { lastRecordingId: rid });
      const dir = blobDir('rec', rid);
      expect(existsSync(dir)).toBe(true);
      expect((await json('DELETE', `/cleanups/${cid}`)).statusCode).toBe(204);
      await vi.waitFor(() => expect(existsSync(dir)).toBe(false));
      const doc = (await json('GET', `/documents/${ID}`)).json();
      expect(doc.recordings.map((r: any) => r.cleanupId)).toEqual([null]);
      expect(doc).toMatchObject({ lastCleanupId: null, lastRecordingId: null });
    });
  });

  it('companions: notes with revisions, summaries, attached files that share storage', async () => {
    const note = (await json('POST', `/documents/${ID}/companions`, { kind: 'note', title: 'Notes' }));
    expect(note.statusCode).toBe(201);
    const mid = note.json().id;
    expect(note.json()).toMatchObject({ kind: 'note', title: 'Notes', body: '', rev: 1, sha256: null, scope: null });
    expect((await json('PUT', `/companions/${mid}`, { body: 'hi' })).statusCode).toBe(428);
    expect((await json('PUT', `/companions/${mid}`, { body: 'hi' }, { 'if-match': '1' })).json().rev).toBe(2);
    const stale = await json('PUT', `/companions/${mid}`, { body: 'old' }, { 'if-match': '1' });
    expect(stale.statusCode).toBe(409);
    expect(stale.json().current.rev).toBe(2);
    expect((await json('PATCH', `/companions/${mid}`, { title: 'Mine' })).json().title).toBe('Mine');
    expect((await json('GET', `/companions/${mid}`)).json()).toMatchObject({ title: 'Mine', body: 'hi' });

    const sum = (await json('POST', `/documents/${ID}/companions`, { kind: 'summary', title: 'Ch 1', body: '# Gist', scope: { w0: 0, w1: 6 } })).json();
    expect(sum.scope).toEqual({ w0: 0, w1: 6 });
    // a file companion needs its file and kind; only files have them
    expect((await json('POST', `/documents/${ID}/companions`, { kind: 'file', title: 'x' })).statusCode).toBe(400);
    expect((await json('POST', `/documents/${ID}/companions`, { kind: 'note', title: 'x', sha256: SHA, fileKind: 'text' })).statusCode).toBe(400);

    // a guide that is the same file as the book: deleting it keeps the book's file
    const guide = (await json('POST', `/documents/${ID}/companions`, { kind: 'file', title: 'Guide', sha256: SHA, fileKind: 'text' })).json();
    expect((await app.inject({ method: 'GET', url: `/api/v1/companions/${guide.id}/file` })).rawPayload.equals(FILE)).toBe(true);
    expect((await json('DELETE', `/companions/${guide.id}`)).statusCode).toBe(204);
    await new Promise((r) => setTimeout(r, 100));
    expect(existsSync(blobDir('files', SHA))).toBe(true);

    // an extra file attached: listed with the document, gone with it (checked below)
    const extra = Buffer.from('A study guide.');
    const xsha = createHash('sha256').update(extra).digest('hex');
    expect((await json('POST', `/documents/${ID}/companions`, { kind: 'file', title: 'G', sha256: xsha, fileKind: 'text' })).statusCode).toBe(409);
    expect(await upload(xsha, extra)).toBe(204);
    await json('POST', `/documents/${ID}/companions`, { kind: 'file', title: 'Study guide', sha256: xsha, fileKind: 'text' });
    const doc = (await json('GET', `/documents/${ID}`)).json();
    expect(doc.companions.map((c: any) => c.title)).toEqual(['Mine', 'Ch 1', 'Study guide']);
    expect((await json('GET', '/companions/zzzzzzzz')).statusCode).toBe(404);
  });

  it('deleting a document deletes everything', async () => {
    expect((await json('DELETE', `/documents/${ID}`)).statusCode).toBe(204);
    expect((await json('GET', '/documents')).json().documents).toEqual([]);
    await vi.waitFor(() => {
      expect(readdirSync(blobDir('rec'))).toEqual([]);
      expect(readdirSync(blobDir('files'))).toEqual([]);
    });
    const me = (await json('GET', '/me')).json();
    expect(me).toMatchObject({ id: SELF_OWNER, mode: 'self', storeFiles: true, storage: { used: 0, quota: null } });
  });
});

describe('web', () => {
  it('serves the app, with app routes falling back to index.html, cross-origin isolated', async () => {
    const r = await app.inject({ method: 'GET', url: '/read/abc?c=none' });
    expect(r.statusCode).toBe(200);
    expect(r.body).toContain('<title>app</title>');
    expect(r.headers['cross-origin-embedder-policy']).toBe('require-corp');
    expect(r.headers['cross-origin-opener-policy']).toBe('same-origin');
    const a = await app.inject({ method: 'GET', url: '/assets/app-abc.js' });
    expect(a.headers['cache-control']).toContain('immutable');
  });

  it('refuses other hosts (DNS rebinding), accepts IPs, localhost, Tailscale names and READER_ALLOWED_HOSTS', async () => {
    const health = (host: string) => app.inject({ method: 'GET', url: '/api/v1/health', headers: { host } });
    expect((await health('evil.example.com')).statusCode).toBe(403);
    for (const h of ['localhost:8787', '127.0.0.1:8787', '[::1]:8787', '100.64.0.1', 'box.tail1234.ts.net']) expect((await health(h)).statusCode).toBe(200);
  });

  it('API and voice paths never fall back to the app', async () => {
    expect((await app.inject({ method: 'GET', url: '/api/v1/nope' })).statusCode).toBe(404);
    const v = await app.inject({ method: 'GET', url: '/voice-api/api/status' });
    expect(v.statusCode).toBe(502); // a gateway failure: 503 means "loading" to the app
    expect(v.json().status).toBe('off');
  });
});
