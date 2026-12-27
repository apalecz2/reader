/* 002_repair.sql on a database as version 1 left it: double-encoded JSON, times in the future and
 * duplicate recordings. */
import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { migrate, openDb, type Db } from '../src/db';
import { testDb } from './testDb';

let db: Db;
let drop: () => Promise<void>;
beforeAll(async () => {
  const t = await testDb();
  drop = t.drop;
  db = await openDb({ url: t.url, pgliteDir: null });
});
afterAll(async () => { await db.close(); await drop(); });

it('repairs what version 1 stored wrongly', async () => {
  const U = randomUUID();
  await db.exec(`DROP INDEX reader.recordings_same; DELETE FROM reader.migrations WHERE version = 2`);
  await db.query('INSERT INTO reader.users (id, created_at, storage_used) VALUES ($1, 1, 1000)', [U]);
  await db.exec(`
    INSERT INTO reader.documents (id, owner_id, sha256, name, size, kind, title, words, toc, added_at, last_opened, pos_index, pos_at, last_recording_id)
      VALUES ('doc', '${U}', 'x', 'n', 1, 'text', 't', 1, to_json('[{"title":"One"}]'::text), 1, 99999999999999, 3, 99999999999999, 'dup');
    INSERT INTO reader.cleanups (id, owner_id, document_id, name, origin, created_at, updated_at, map) VALUES
      ('bad', '${U}', 'doc', 'a', 'manual', 1, 1, to_json('{"marks":[1]}'::text)),
      ('good', '${U}', 'doc', 'b', 'manual', 2, 2, '{"marks":[2]}'), ('none', '${U}', 'doc', 'c', 'manual', 3, 3, NULL);
    INSERT INTO reader.settings VALUES ('${U}', to_json('{"wpm":300}'::text), 1);
    INSERT INTO reader.recordings (id, owner_id, document_id, cleanup_id, voice, ks, format, created_at, updated_at, stored, bytes) VALUES
      ('dup',   '${U}', 'doc', NULL,   'v', 1.3, 'opus24', 1, 1, 1, 100),
      ('keep',  '${U}', 'doc', NULL,   'v', 1.3, 'opus24', 2, 2, 5, 500),
      ('other', '${U}', 'doc', 'good', 'v', 1.3, 'opus24', 3, 3, 4, 400);`);
  expect(await migrate(db)).toBe(1);

  expect((await db.query(`SELECT map #>> '{marks,0}' AS m FROM reader.cleanups ORDER BY id`)).map((r) => r.m)).toEqual(['1', '2', null]);
  expect((await db.query(`SELECT settings ->> 'wpm' AS w FROM reader.settings`))[0].w).toBe('300');
  const d = (await db.query(`SELECT toc #>> '{0,title}' AS title, pos_at, last_opened, last_recording_id FROM reader.documents`))[0];
  expect(d).toMatchObject({ title: 'One', last_recording_id: 'keep' });
  expect(d.pos_at).toBeLessThanOrEqual(Date.now() + 60_000);
  expect(d.last_opened).toBeLessThanOrEqual(Date.now() + 60_000);
  expect((await db.query('SELECT id FROM reader.recordings ORDER BY id')).map((r) => r.id)).toEqual(['keep', 'other']);
  expect((await db.query('SELECT storage_used AS n FROM reader.users'))[0].n).toBe(900);
  expect((await db.query('SELECT key FROM reader.blob_deletions')).map((r) => r.key)).toEqual([`${U}/rec/dup/`]);
});
