/* One-time import of a library from before Postgres: <data>/reader.db (SQLite) with its files in
 * <data>/files/<sha> and segments in <data>/docs/<doc>/rec/<rec>/<key>.seg. Runs at startup when
 * self-hosted and reader.db exists; afterwards reader.db is renamed reader.db.imported and the
 * old folders are left in place (delete them once the library looks right). Rows keep their ids,
 * so links and device caches stay valid. */
import { existsSync, renameSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import type { FastifyBaseLogger } from 'fastify';
import { keys, type BlobStore } from './blobs';
import type { Db, Row } from './db';

const json = (v: unknown) => {
  if (v == null) return null;
  try { JSON.parse(String(v)); return String(v); } catch { return null; } // damaged: dropped
};

export async function importLegacy(dataDir: string, db: Db, blobs: BlobStore, owner: string, log: FastifyBaseLogger): Promise<boolean> {
  const file = join(dataDir, 'reader.db');
  if (!existsSync(file)) return false;
  if ((await db.query('SELECT 1 FROM reader.documents LIMIT 1')).length) {
    log.warn(`${file} exists but the library isn't empty: not importing it (rename or remove it to silence this)`);
    return false;
  }
  log.info(`importing the library from ${file}`);
  const old = new DatabaseSync(file, { readOnly: true });
  const all = (sql: string) => old.prepare(sql).all() as Row[];
  const has = (t: string) => !!old.prepare(`SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?`).get(t);

  const docs = all('SELECT * FROM documents');
  const cleanups = all('SELECT * FROM cleanups');
  const recordings = all('SELECT * FROM recordings');
  const segments = all('SELECT * FROM segments');
  const companions = has('companions') ? all('SELECT * FROM companions') : [];
  old.close();

  // the bytes first (idempotent: a failed import can simply run again)
  const sizes = new Map<string, number>();
  for (const sha of new Set([...docs.map((d) => d.sha256), ...companions.filter((c) => c.sha256).map((c) => c.sha256)])) {
    const p = join(dataDir, 'files', sha);
    if (!existsSync(p)) { log.warn(`missing file ${p}: that document opens only where it is cached`); continue; }
    const data = await readFile(p);
    await blobs.put(keys.file(owner, sha), data);
    sizes.set(sha, data.length);
  }
  const recDoc = new Map(recordings.map((r) => [r.id as string, r.document_id as string]));
  const kept: Row[] = [];
  for (const s of segments) {
    const p = join(dataDir, 'docs', recDoc.get(s.recording_id) ?? '', 'rec', s.recording_id, `${s.key}.seg`);
    if (!existsSync(p)) continue;
    const data = await readFile(p);
    await blobs.put(keys.segment(owner, s.recording_id, s.key), data);
    kept.push({ ...s, size: data.length });
  }

  await db.tx(async (q) => {
    const now = Date.now();
    let total = 0;
    for (const [sha, size] of sizes) {
      await q.query('INSERT INTO reader.blobs (owner_id, sha256, size, at) VALUES ($1, $2, $3, $4) ON CONFLICT DO NOTHING', [owner, sha, size, now]);
      total += size;
    }
    for (const d of docs) {
      await q.query(`INSERT INTO reader.documents (id, owner_id, sha256, name, size, kind, title, author, words, toc, cover, added_at, last_opened,
        finished_at, pos_index, pos_at, last_cleanup_id, last_recording_id) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10::json,$11,$12,$13,$14,$15,$16,$17,$18)`,
      [d.id, owner, d.sha256, d.name, d.size, d.kind, d.title, d.author ?? '', d.words, json(d.toc) ?? '[]', d.cover, d.added_at, d.last_opened,
        d.finished_at, d.pos_index, d.pos_at, d.last_cleanup_id, d.last_recording_id]);
    }
    for (const c of cleanups) {
      await q.query(`INSERT INTO reader.cleanups (id, owner_id, document_id, name, origin, created_at, updated_at, rev, marks, map)
        VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10::json)`, [c.id, owner, c.document_id, c.name, c.origin, c.created_at, c.updated_at, c.rev, c.marks, json(c.map)]);
    }
    for (const c of companions) {
      await q.query(`INSERT INTO reader.companions (id, owner_id, document_id, kind, title, body, sha256, file_kind, scope, created_at, updated_at, rev)
        VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9::json,$10,$11,$12)`,
      [c.id, owner, c.document_id, c.kind, c.title, c.body ?? '', c.sha256, c.file_kind, json(c.scope), c.created_at, c.updated_at, c.rev]);
    }
    const per = new Map<string, { n: number; bytes: number }>();
    for (const s of kept) {
      const p = per.get(s.recording_id) ?? { n: 0, bytes: 0 };
      p.n++; p.bytes += s.size;
      per.set(s.recording_id, p);
    }
    for (const r of recordings) {
      const p = per.get(r.id) ?? { n: 0, bytes: 0 };
      await q.query(`INSERT INTO reader.recordings (id, owner_id, document_id, cleanup_id, voice, ks, format, created_at, updated_at, stored, bytes, meta)
        VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12::json)`,
      [r.id, owner, r.document_id, r.cleanup_id, r.voice, r.ks, r.format, r.created_at, r.updated_at, p.n, p.bytes, json(r.meta)]);
      total += p.bytes;
    }
    for (const s of kept) await q.query('INSERT INTO reader.segments (recording_id, key, size) VALUES ($1, $2, $3)', [s.recording_id, s.key, s.size]);
    await q.query('UPDATE reader.users SET storage_used = $2 WHERE id = $1', [owner, total]);
  });
  renameSync(file, `${file}.imported`);
  log.info(`imported ${docs.length} documents, ${cleanups.length} clean-ups, ${companions.length} companions, ${recordings.length} recordings (${kept.length} segments); ` +
    `the old files/ and docs/ folders in ${dataDir} can be deleted once the library looks right`);
  return true;
}
