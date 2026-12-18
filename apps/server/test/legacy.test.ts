/* Upgrading a self-hosted server: a library from before Postgres (SQLite reader.db, files/,
 * docs/<doc>/rec/<rec>/*.seg) is imported at the first start, with the same ids. */
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { describe, expect, it } from 'vitest';
import { buildApp } from '../src/app';
import { loadConfig } from '../src/config';

// the schema as it was (apps/server/src/db.ts before Postgres)
const OLD_SCHEMA = `
  CREATE TABLE documents (id TEXT PRIMARY KEY, sha256 TEXT NOT NULL UNIQUE, name TEXT NOT NULL, size INTEGER NOT NULL, kind TEXT NOT NULL,
    title TEXT NOT NULL, author TEXT NOT NULL DEFAULT '', words INTEGER NOT NULL, toc TEXT NOT NULL DEFAULT '[]', cover TEXT,
    added_at INTEGER NOT NULL, last_opened INTEGER NOT NULL, finished_at INTEGER, pos_index INTEGER, pos_at INTEGER,
    last_cleanup_id TEXT, last_recording_id TEXT);
  CREATE TABLE cleanups (id TEXT PRIMARY KEY, document_id TEXT NOT NULL, name TEXT NOT NULL, origin TEXT NOT NULL,
    created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL, rev INTEGER NOT NULL DEFAULT 1, marks INTEGER NOT NULL DEFAULT 0, map TEXT);
  CREATE TABLE recordings (id TEXT PRIMARY KEY, document_id TEXT NOT NULL, cleanup_id TEXT, voice TEXT NOT NULL, ks REAL NOT NULL,
    format TEXT NOT NULL, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL, meta TEXT);
  CREATE TABLE segments (recording_id TEXT NOT NULL, key TEXT NOT NULL, size INTEGER NOT NULL, PRIMARY KEY (recording_id, key)) WITHOUT ROWID;
  CREATE TABLE companions (id TEXT PRIMARY KEY, document_id TEXT NOT NULL, kind TEXT NOT NULL, title TEXT NOT NULL, body TEXT NOT NULL DEFAULT '',
    sha256 TEXT, file_kind TEXT, scope TEXT, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL, rev INTEGER NOT NULL DEFAULT 1);`;

describe('importing a library from before Postgres', () => {
  it('moves rows, files and segments, keeping ids, once', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'reader-legacy-'));
    const file = Buffer.from('Old book. Still here.');
    const sha = createHash('sha256').update(file).digest('hex');
    mkdirSync(join(dir, 'files'));
    writeFileSync(join(dir, 'files', sha), file);
    mkdirSync(join(dir, 'docs', 'Doc00001', 'rec', 'Rec00001'), { recursive: true });
    writeFileSync(join(dir, 'docs', 'Doc00001', 'rec', 'Rec00001', 'seg-1.seg'), Buffer.alloc(42, 7));

    const old = new DatabaseSync(join(dir, 'reader.db'));
    old.exec(OLD_SCHEMA);
    old.prepare(`INSERT INTO documents VALUES ('Doc00001', ?, 'old.txt', ?, 'text', 'Old', 'Someone', 4, '[{"l":"One","w":0}]', NULL, 1, 2, NULL, 3, 99, 'Cln00001', 'Rec00001')`)
      .run(sha, file.length);
    old.prepare(`INSERT INTO cleanups VALUES ('Cln00001', 'Doc00001', 'Rules', 'rules', 1, 2, 5, 1, '{"format":"skipmap","marks":[{"id":"a"}]}')`).run();
    old.prepare(`INSERT INTO recordings VALUES ('Rec00001', 'Doc00001', 'Cln00001', 'am_eric', 1.3, 'opus24', 1, 2, '{"segments":10,"words":4}')`).run();
    old.prepare(`INSERT INTO segments VALUES ('Rec00001', 'seg-1', 42)`).run();
    old.prepare(`INSERT INTO companions VALUES ('Cmp00001', 'Doc00001', 'note', 'Notes', 'hello', NULL, NULL, NULL, 1, 2, 3)`).run();
    old.close();

    const app = await buildApp({ config: loadConfig({ READER_DATA_DIR: dir, READER_WEB_DIR: join(dir, 'no-web') }) });
    const get = async (url: string) => (await app.inject({ url: '/api/v1' + url })).json();
    const doc = await get('/documents/Doc00001');
    expect(doc).toMatchObject({
      title: 'Old', author: 'Someone', fileStored: true, toc: [{ l: 'One', w: 0 }], position: { index: 3, at: 99 },
      lastCleanupId: 'Cln00001', lastRecordingId: 'Rec00001',
      cleanups: [{ id: 'Cln00001', rev: 5, marks: 1 }], companions: [{ id: 'Cmp00001', rev: 3 }],
      recordings: [{ id: 'Rec00001', ks: 1.3, stored: 1, bytes: 42, segments: 10 }],
    });
    expect((await get('/cleanups/Cln00001')).map).toEqual({ format: 'skipmap', marks: [{ id: 'a' }] });
    expect((await get('/companions/Cmp00001')).body).toBe('hello');
    expect((await app.inject({ url: '/api/v1/documents/Doc00001/file' })).rawPayload.equals(file)).toBe(true);
    expect((await app.inject({ url: '/api/v1/recordings/Rec00001/seg/seg-1' })).rawPayload.length).toBe(42);
    expect((await get('/me')).storage.used).toBe(file.length + 42);
    await app.close();

    expect(existsSync(join(dir, 'reader.db'))).toBe(false);
    expect(existsSync(join(dir, 'reader.db.imported'))).toBe(true);
    // a second start doesn't import again
    const again = await buildApp({ config: loadConfig({ READER_DATA_DIR: dir, READER_WEB_DIR: join(dir, 'no-web') }) });
    expect((await again.inject({ url: '/api/v1/documents' })).json().documents).toHaveLength(1);
    await again.close();
  });
});
