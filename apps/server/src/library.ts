/* The library: documents, clean-ups and recordings, in SQLite (db.ts) with files beside it:
 *
 *   <data>/files/<sha256>                     a document's file, stored once by its hash
 *   <data>/docs/<docId>/rec/<recId>/<key>.seg one recording segment (packages/voice packSegment,
 *                                             stored as is)
 *
 *   <data>/files/<sha256>                     also an attached companion's file (shared if the same)
 *
 * The server never parses books or audio: the browser does, and sends what it found. */
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import {
  ID_RE, type Cleanup, type CleanupCreate, type CleanupInfo, type Companion, type CompanionCreate, type CompanionInfo, type DocumentCreate, type DocumentInfo, type DocumentPatch, type RecordingCreate,
  type RecordingIndex, type RecordingInfo,
} from '@reader/shared';
import { openDb } from './db';

export class NotFound extends Error { constructor(what: string) { super(`no such ${what}`); } }
export class Conflict extends Error { constructor(message: string, readonly current?: unknown) { super(message); } }
export class BadRequest extends Error {}

type Row = Record<string, any>;

const SHA = /^[a-f0-9]{64}$/;
const B62 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789';

/** A random id matching ID_RE: 8 base-62 characters (~2e14 values; inserts retry on a clash). */
export function newId(): string {
  let id = '';
  while (id.length < 8) for (const b of randomBytes(16)) if (b < 248 && id.length < 8) id += B62[b % 62]; // 248 = 4×62: no bias
  return id;
}

const isClash = (e: unknown) => /UNIQUE constraint failed: \w+\.id\b/.test(String((e as Error)?.message));

/** Insert a row under a new id, picking again in the rare case it is taken. */
function insertWithId(run: (id: string) => void): string {
  for (let i = 0; ; i++) {
    const id = newId();
    try { run(id); return id; } catch (e) { if (i >= 4 || !isClash(e)) throw e; }
  }
}

const cleanupInfo = (r: Row): CleanupInfo => ({
  id: r.id, documentId: r.document_id, name: r.name, origin: r.origin,
  createdAt: r.created_at, updatedAt: r.updated_at, rev: r.rev, marks: r.marks,
});

function companionInfo(r: Row): CompanionInfo {
  let scope: CompanionInfo['scope'] = null;
  try { scope = r.scope ? JSON.parse(r.scope) : null; } catch { /* damaged */ }
  return {
    id: r.id, documentId: r.document_id, kind: r.kind, title: r.title, createdAt: r.created_at, updatedAt: r.updated_at,
    rev: r.rev, sha256: r.sha256 ?? null, fileKind: r.file_kind ?? null, scope,
  };
}
const COMPANION_COLS = 'id, document_id, kind, title, sha256, file_kind, scope, created_at, updated_at, rev';

function recordingInfo(r: Row): RecordingInfo {
  let meta: Row = {};
  try { meta = r.meta ? JSON.parse(r.meta) : {}; } catch { /* damaged: treat as empty */ }
  return {
    id: r.id, documentId: r.document_id, cleanupId: r.cleanup_id ?? null, voice: r.voice, ks: r.ks, format: r.format,
    createdAt: r.created_at, updatedAt: r.updated_at, stored: r.stored ?? 0, bytes: r.bytes ?? 0,
    segments: typeof meta.segments === 'number' ? meta.segments : 0, words: typeof meta.words === 'number' ? meta.words : 0,
  };
}

/** Marks in a SkipMapJSON (for the list), without trusting its shape. */
const countMarks = (map: unknown): number => {
  const m = (map as { marks?: unknown } | null)?.marks;
  return Array.isArray(m) ? m.length : 0;
};

export class Library {
  readonly db: DatabaseSync;

  constructor(readonly dataDir: string, private now: () => number = Date.now) {
    this.db = openDb(dataDir);
  }

  close() { this.db.close(); }

  private docDir(id: string) { return join(this.dataDir, 'docs', id); }
  private recDir(docId: string, recId: string) { return join(this.docDir(docId), 'rec', recId); }
  private filePath(sha: string) { return join(this.dataDir, 'files', sha); }

  private docRow(id: string): Row {
    if (!ID_RE.test(id)) throw new NotFound('document');
    const r = this.db.prepare('SELECT * FROM documents WHERE id = ?').get(id) as Row | undefined;
    if (!r) throw new NotFound('document');
    return r;
  }

  private cleanupRow(cid: string): Row {
    const r = this.db.prepare('SELECT * FROM cleanups WHERE id = ?').get(cid) as Row | undefined;
    if (!r) throw new NotFound('clean-up');
    return r;
  }

  private recordingRow(rid: string): Row {
    const r = this.db.prepare(`SELECT r.*, COUNT(s.key) AS stored, COALESCE(SUM(s.size), 0) AS bytes
      FROM recordings r LEFT JOIN segments s ON s.recording_id = r.id WHERE r.id = ? GROUP BY r.id`).get(rid) as Row | undefined;
    if (!r || r.id == null) throw new NotFound('recording');
    return r;
  }

  /* ------------------------------------------------------------ documents */

  list(): DocumentInfo[] {
    const docs = this.db.prepare('SELECT * FROM documents ORDER BY last_opened DESC').all() as Row[];
    const cleanups = this.db.prepare('SELECT id, document_id, name, origin, created_at, updated_at, rev, marks FROM cleanups ORDER BY created_at').all() as Row[];
    const recs = this.db.prepare(`SELECT r.*, COUNT(s.key) AS stored, COALESCE(SUM(s.size), 0) AS bytes
      FROM recordings r LEFT JOIN segments s ON s.recording_id = r.id GROUP BY r.id ORDER BY r.created_at`).all() as Row[];
    const comps = this.db.prepare(`SELECT ${COMPANION_COLS} FROM companions ORDER BY created_at`).all() as Row[];
    return docs.map((d) => this.docInfo(d, cleanups.filter((c) => c.document_id === d.id), recs.filter((r) => r.document_id === d.id),
      comps.filter((c) => c.document_id === d.id)));
  }

  get(id: string): DocumentInfo {
    const d = this.docRow(id);
    const cleanups = this.db.prepare('SELECT id, document_id, name, origin, created_at, updated_at, rev, marks FROM cleanups WHERE document_id = ? ORDER BY created_at').all(id) as Row[];
    const recs = this.db.prepare(`SELECT r.*, COUNT(s.key) AS stored, COALESCE(SUM(s.size), 0) AS bytes
      FROM recordings r LEFT JOIN segments s ON s.recording_id = r.id WHERE r.document_id = ? GROUP BY r.id ORDER BY r.created_at`).all(id) as Row[];
    const comps = this.db.prepare(`SELECT ${COMPANION_COLS} FROM companions WHERE document_id = ? ORDER BY created_at`).all(id) as Row[];
    return this.docInfo(d, cleanups, recs, comps);
  }

  private docInfo(d: Row, cleanups: Row[], recs: Row[], comps: Row[]): DocumentInfo {
    let toc: DocumentInfo['toc'] = [];
    try { toc = JSON.parse(d.toc); } catch { /* keep empty */ }
    return {
      id: d.id, sha256: d.sha256, name: d.name, size: d.size, kind: d.kind, title: d.title, author: d.author, words: d.words, toc, cover: d.cover ?? null,
      addedAt: d.added_at, lastOpened: d.last_opened, finishedAt: d.finished_at ?? null,
      position: d.pos_index == null ? null : { index: d.pos_index, at: d.pos_at ?? 0 },
      lastCleanupId: d.last_cleanup_id ?? null, lastRecordingId: d.last_recording_id ?? null,
      cleanups: cleanups.map(cleanupInfo), recordings: recs.map(recordingInfo), companions: comps.map(companionInfo),
    };
  }

  hasFile(sha: string): boolean { return SHA.test(sha) && existsSync(this.filePath(sha)); }

  /** Where a document's file is (it may be missing). */
  documentFile(id: string): string { return this.filePath(this.docRow(id).sha256); }

  /** Store a file under its SHA-256 (hex), which must match. */
  async putFile(sha: string, data: Buffer): Promise<void> {
    if (!SHA.test(sha)) throw new BadRequest('a file is stored under its SHA-256 (hex)');
    const hash = createHash('sha256').update(data).digest('hex');
    if (hash !== sha) throw new BadRequest(`the file's SHA-256 is ${hash}, not ${sha}`);
    if (this.hasFile(sha)) return;
    await mkdir(join(this.dataDir, 'files'), { recursive: true });
    const tmp = this.filePath(sha) + '.' + randomUUID() + '.part';
    await writeFile(tmp, data);
    await rename(tmp, this.filePath(sha));
  }

  /** Add a document for an uploaded file; the same file again updates what was read from it
   * (reading state is kept) and returns that document. */
  createDocument(m: DocumentCreate): { info: DocumentInfo; created: boolean } {
    if (!this.hasFile(m.sha256)) throw new Conflict('upload the file first');
    const same = this.db.prepare('SELECT id FROM documents WHERE sha256 = ?').get(m.sha256) as Row | undefined;
    const vals = [m.name, m.size, m.kind, m.title, m.author, m.words, JSON.stringify(m.toc)] as const;
    if (same) {
      this.db.prepare(`UPDATE documents SET name = ?, size = ?, kind = ?, title = ?, author = ?, words = ?, toc = ?,
        cover = COALESCE(?, cover) WHERE id = ?`).run(...vals, m.cover, same.id);
      return { info: this.get(same.id), created: false };
    }
    const now = this.now();
    const id = insertWithId((id) => this.db.prepare(`INSERT INTO documents (id, sha256, name, size, kind, title, author, words, toc, cover, added_at, last_opened)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(id, m.sha256, ...vals, m.cover, now, now));
    return { info: this.get(id), created: true };
  }

  patch(id: string, p: DocumentPatch): DocumentInfo {
    const d = this.docRow(id);
    const set: string[] = [], vals: (string | number | null)[] = [];
    if (p.position && (d.pos_at == null || p.position.at >= d.pos_at)) {
      set.push('pos_index = ?', 'pos_at = ?'); vals.push(p.position.index, p.position.at);
    }
    if (p.lastOpened !== undefined) { set.push('last_opened = MAX(last_opened, ?)'); vals.push(p.lastOpened); }
    if (p.finishedAt !== undefined) { set.push('finished_at = ?'); vals.push(p.finishedAt); }
    if (p.lastCleanupId !== undefined) {
      if (p.lastCleanupId && this.cleanupRow(p.lastCleanupId).document_id !== id) throw new BadRequest('that clean-up is another document’s');
      set.push('last_cleanup_id = ?'); vals.push(p.lastCleanupId);
    }
    if (p.lastRecordingId !== undefined) {
      if (p.lastRecordingId && this.recordingRow(p.lastRecordingId).document_id !== id) throw new BadRequest('that recording is another document’s');
      set.push('last_recording_id = ?'); vals.push(p.lastRecordingId);
    }
    if (set.length) this.db.prepare(`UPDATE documents SET ${set.join(', ')} WHERE id = ?`).run(...vals, id);
    return this.get(id);
  }

  async remove(id: string): Promise<void> {
    const d = this.docRow(id);
    const files = (this.db.prepare('SELECT sha256 FROM companions WHERE document_id = ? AND sha256 IS NOT NULL').all(id) as Row[]).map((r) => r.sha256 as string);
    this.db.prepare('DELETE FROM documents WHERE id = ?').run(id);
    await rm(this.docDir(id), { recursive: true, force: true });
    for (const sha of new Set([d.sha256 as string, ...files])) await this.dropFileIfUnused(sha);
  }

  /** A file goes once no document or attached companion uses it. */
  private async dropFileIfUnused(sha: string) {
    if (this.db.prepare('SELECT 1 FROM documents WHERE sha256 = ?').get(sha)) return;
    if (this.db.prepare('SELECT 1 FROM companions WHERE sha256 = ?').get(sha)) return;
    await rm(this.filePath(sha), { force: true });
  }

  /* ------------------------------------------------------------- clean-ups */

  getCleanup(cid: string): Cleanup {
    const r = this.cleanupRow(cid);
    let map: unknown = null;
    try { map = r.map ? JSON.parse(r.map) : null; } catch { /* damaged */ }
    return { ...cleanupInfo(r), map };
  }

  createCleanup(docId: string, c: CleanupCreate): Cleanup {
    this.docRow(docId);
    let map: string | null = null, marks = 0;
    if (c.from) {
      const src = this.cleanupRow(c.from);
      if (src.document_id !== docId) throw new BadRequest('that clean-up is another document’s');
      map = src.map; marks = src.marks;
    }
    const now = this.now();
    const id = insertWithId((id) => this.db.prepare(`INSERT INTO cleanups (id, document_id, name, origin, created_at, updated_at, rev, marks, map)
      VALUES (?, ?, ?, ?, ?, ?, 1, ?, ?)`).run(id, docId, c.name, c.from ? 'copy' : c.origin, now, now, marks, map));
    return this.getCleanup(id);
  }

  /** Save marks; `rev` must be the current one (another device may have saved since). */
  saveCleanup(cid: string, rev: number, map: unknown): CleanupInfo {
    const now = this.now();
    const r = this.db.prepare('UPDATE cleanups SET map = ?, marks = ?, rev = rev + 1, updated_at = ? WHERE id = ? AND rev = ?')
      .run(JSON.stringify(map), countMarks(map), now, cid, rev);
    if (!r.changes) {
      const cur = this.cleanupRow(cid);
      throw new Conflict('this clean-up was changed elsewhere', cleanupInfo(cur));
    }
    return cleanupInfo(this.cleanupRow(cid));
  }

  renameCleanup(cid: string, name: string): CleanupInfo {
    this.cleanupRow(cid);
    this.db.prepare('UPDATE cleanups SET name = ?, updated_at = ? WHERE id = ?').run(name, this.now(), cid);
    return cleanupInfo(this.cleanupRow(cid));
  }

  /** Delete a clean-up and the recordings made from it. */
  async removeCleanup(cid: string): Promise<void> {
    const c = this.cleanupRow(cid);
    const recs = this.db.prepare('SELECT id FROM recordings WHERE cleanup_id = ?').all(cid) as Row[];
    this.db.prepare('DELETE FROM cleanups WHERE id = ?').run(cid);
    this.db.prepare('UPDATE documents SET last_cleanup_id = NULL WHERE last_cleanup_id = ?').run(cid);
    for (const r of recs) {
      this.db.prepare('UPDATE documents SET last_recording_id = NULL WHERE last_recording_id = ?').run(r.id);
      await rm(this.recDir(c.document_id, r.id), { recursive: true, force: true });
    }
  }

  /* ------------------------------------------------------------ companions */

  private companionRow(mid: string): Row {
    const r = ID_RE.test(mid) ? this.db.prepare('SELECT * FROM companions WHERE id = ?').get(mid) as Row | undefined : undefined;
    if (!r) throw new NotFound('companion');
    return r;
  }

  getCompanion(mid: string): Companion {
    const r = this.companionRow(mid);
    return { ...companionInfo(r), body: r.body };
  }

  createCompanion(docId: string, c: CompanionCreate): Companion {
    this.docRow(docId);
    if (c.sha256 && !this.hasFile(c.sha256)) throw new Conflict('upload the file first');
    const now = this.now();
    const id = insertWithId((id) => this.db.prepare(`INSERT INTO companions (id, document_id, kind, title, body, sha256, file_kind, scope, created_at, updated_at, rev)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1)`).run(id, docId, c.kind, c.title, c.body ?? '', c.sha256 ?? null, c.fileKind ?? null,
      c.scope ? JSON.stringify(c.scope) : null, now, now));
    return this.getCompanion(id);
  }

  /** Save the body; `rev` must be the current one (another device may have saved since). */
  saveCompanion(mid: string, rev: number, body: string): CompanionInfo {
    const r = this.db.prepare('UPDATE companions SET body = ?, rev = rev + 1, updated_at = ? WHERE id = ? AND rev = ?').run(body, this.now(), mid, rev);
    if (!r.changes) throw new Conflict('this was changed elsewhere', companionInfo(this.companionRow(mid)));
    return companionInfo(this.companionRow(mid));
  }

  renameCompanion(mid: string, title: string): CompanionInfo {
    this.companionRow(mid);
    this.db.prepare('UPDATE companions SET title = ?, updated_at = ? WHERE id = ?').run(title, this.now(), mid);
    return companionInfo(this.companionRow(mid));
  }

  /** An attached companion's file (it may be missing). */
  companionFile(mid: string): string {
    const r = this.companionRow(mid);
    if (!r.sha256) throw new NotFound('file');
    return this.filePath(r.sha256);
  }

  async removeCompanion(mid: string): Promise<void> {
    const r = this.companionRow(mid);
    this.db.prepare('DELETE FROM companions WHERE id = ?').run(mid);
    if (r.sha256) await this.dropFileIfUnused(r.sha256);
  }

  /* ------------------------------------------------------------ recordings */

  /** A new recording, or the existing one with the same clean-up, voice, speed and format. */
  createRecording(docId: string, c: RecordingCreate): { info: RecordingInfo; created: boolean } {
    this.docRow(docId);
    if (c.cleanupId && this.cleanupRow(c.cleanupId).document_id !== docId) throw new BadRequest('that clean-up is another document’s');
    const ks = Math.round(c.ks * 100) / 100;
    const same = this.db.prepare(`SELECT id FROM recordings WHERE document_id = ? AND cleanup_id IS ? AND voice = ? AND ks = ? AND format = ?`)
      .get(docId, c.cleanupId, c.voice, ks, c.format) as Row | undefined;
    if (same) return { info: recordingInfo(this.recordingRow(same.id)), created: false };
    const now = this.now();
    const id = insertWithId((id) => this.db.prepare(`INSERT INTO recordings (id, document_id, cleanup_id, voice, ks, format, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)`).run(id, docId, c.cleanupId, c.voice, ks, c.format, now, now));
    return { info: recordingInfo(this.recordingRow(id)), created: true };
  }

  recordingIndex(rid: string): RecordingIndex {
    const r = this.recordingRow(rid);
    const sizes: Record<string, number> = {};
    for (const s of this.db.prepare('SELECT key, size FROM segments WHERE recording_id = ?').all(rid) as Row[]) sizes[s.key] = s.size;
    let meta: unknown = null;
    try { meta = r.meta ? JSON.parse(r.meta) : null; } catch { /* damaged */ }
    return { info: recordingInfo(r), meta, sizes };
  }

  saveRecordingMeta(rid: string, meta: unknown): RecordingInfo {
    this.recordingRow(rid);
    this.db.prepare('UPDATE recordings SET meta = ?, updated_at = ? WHERE id = ?').run(JSON.stringify(meta), this.now(), rid);
    return recordingInfo(this.recordingRow(rid));
  }

  async putSegment(rid: string, key: string, data: Buffer): Promise<void> {
    const r = this.recordingRow(rid);
    const dir = this.recDir(r.document_id, rid);
    await mkdir(dir, { recursive: true });
    const file = join(dir, key + '.seg');
    const tmp = file + '.' + randomUUID() + '.part';
    await writeFile(tmp, data);
    await rename(tmp, file);
    this.db.prepare(`INSERT INTO segments (recording_id, key, size) VALUES (?, ?, ?)
      ON CONFLICT(recording_id, key) DO UPDATE SET size = excluded.size`).run(rid, key, data.length);
    this.db.prepare('UPDATE recordings SET updated_at = ? WHERE id = ?').run(this.now(), rid);
  }

  async getSegment(rid: string, key: string): Promise<Buffer> {
    const r = this.recordingRow(rid);
    const has = this.db.prepare('SELECT 1 FROM segments WHERE recording_id = ? AND key = ?').get(rid, key);
    if (!has) throw new NotFound('segment');
    try {
      return await readFile(join(this.recDir(r.document_id, rid), key + '.seg'));
    } catch {
      // the file went missing: forget it so it gets saved again
      this.db.prepare('DELETE FROM segments WHERE recording_id = ? AND key = ?').run(rid, key);
      throw new NotFound('segment');
    }
  }

  /** Delete segments not in `keep` (left over after the clean-up changed). */
  async pruneRecording(rid: string, keep: string[]): Promise<number> {
    const r = this.recordingRow(rid);
    const k = new Set(keep);
    const gone = (this.db.prepare('SELECT key FROM segments WHERE recording_id = ?').all(rid) as Row[]).map((s) => s.key as string).filter((x) => !k.has(x));
    const del = this.db.prepare('DELETE FROM segments WHERE recording_id = ? AND key = ?');
    for (const key of gone) {
      del.run(rid, key);
      await rm(join(this.recDir(r.document_id, rid), key + '.seg'), { force: true });
    }
    return gone.length;
  }

  async removeRecording(rid: string): Promise<void> {
    const r = this.recordingRow(rid);
    this.db.prepare('DELETE FROM recordings WHERE id = ?').run(rid);
    this.db.prepare('UPDATE documents SET last_recording_id = NULL WHERE last_recording_id = ?').run(rid);
    await rm(this.recDir(r.document_id, rid), { recursive: true, force: true });
  }
}
