/* The library: documents, clean-ups, companions and recordings, per owner, in Postgres (db.ts),
 * with their bytes in the blob store (blobs.ts).
 *
 * Every method takes the owner first and every query is scoped to it: another owner's id
 * reads as "no such thing" (404), never as someone else's data. The server never parses books
 * or audio: the browser does, and sends what it found.
 *
 * Blob deletions go through reader.blob_deletions in the same transaction as the rows, and the
 * sweeper (sweeper.ts) deletes them; a write of a key first cancels any pending deletion of it. */
import { randomBytes } from 'node:crypto';
import {
  ID_RE, type Cleanup, type CleanupCreate, type CleanupInfo, type Companion, type CompanionCreate, type CompanionInfo, type DocumentCreate, type DocumentInfo, type DocumentPatch, type RecordingCreate,
  type RecordingIndex, type RecordingInfo,
} from '@reader/shared';
import { keys, type BlobRead, type BlobStore, type UploadTarget } from './blobs';
import { isUnique, type Db, type Queryable, type Row } from './db';

export class NotFound extends Error { constructor(what: string) { super(`no such ${what}`); } }
export class Conflict extends Error { constructor(message: string, readonly current?: unknown) { super(message); } }
export class BadRequest extends Error {}
/** Not allowed for this account (403), e.g. storing files without the entitlement. */
export class Forbidden extends Error {}
/** Over the account's storage quota (413). */
export class OverQuota extends Error {}

const SHA = /^[a-f0-9]{64}$/;
const B62 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789';

/** A random id matching ID_RE: 8 base-62 characters (~2e14 values; inserts retry on a clash). */
export function newId(): string {
  let id = '';
  while (id.length < 8) for (const b of randomBytes(16)) if (b < 248 && id.length < 8) id += B62[b % 62]; // 248 = 4×62: no bias
  return id;
}

/** Insert a row under a new id, picking again in the rare case it is taken. */
async function insertWithId(table: string, run: (id: string) => Promise<unknown>): Promise<string> {
  for (let i = 0; ; i++) {
    const id = newId();
    try { await run(id); return id; } catch (e) { if (i >= 4 || !isUnique(e, `${table}_pkey`)) throw e; }
  }
}

const cleanupInfo = (r: Row): CleanupInfo => ({
  id: r.id, documentId: r.document_id, name: r.name, origin: r.origin,
  createdAt: r.created_at, updatedAt: r.updated_at, rev: r.rev, marks: r.marks,
});

const companionInfo = (r: Row): CompanionInfo => ({
  id: r.id, documentId: r.document_id, kind: r.kind, title: r.title, createdAt: r.created_at, updatedAt: r.updated_at,
  rev: r.rev, sha256: r.sha256 ?? null, fileKind: r.file_kind ?? null, scope: r.scope ?? null,
});

function recordingInfo(r: Row): RecordingInfo {
  const meta: Row = r.meta && typeof r.meta === 'object' ? r.meta : {};
  return {
    id: r.id, documentId: r.document_id, cleanupId: r.cleanup_id ?? null, voice: r.voice, ks: r.ks, format: r.format,
    createdAt: r.created_at, updatedAt: r.updated_at, stored: r.stored, bytes: r.bytes,
    segments: typeof meta.segments === 'number' ? meta.segments : 0, words: typeof meta.words === 'number' ? meta.words : 0,
  };
}

/** Marks in a SkipMapJSON (for the list), without trusting its shape. */
/** How long an uploaded file may wait for its commit: past the upload URL's hour. */
const UNCOMMITTED_MS = 2 * 60 * 60 * 1000;

const countMarks = (map: unknown): number => {
  const m = (map as { marks?: unknown } | null)?.marks;
  return Array.isArray(m) ? m.length : 0;
};

const CLEANUP_COLS = 'id, document_id, name, origin, created_at, updated_at, rev, marks';
const COMPANION_COLS = 'id, document_id, kind, title, sha256, file_kind, scope, created_at, updated_at, rev';
const RECORDING_COLS = 'id, document_id, cleanup_id, voice, ks, format, created_at, updated_at, stored, bytes, meta';
const DOC_COLS = `d.*, EXISTS (SELECT 1 FROM reader.blobs b WHERE b.owner_id = d.owner_id AND b.sha256 = d.sha256) AS file_stored`;

/** What an account may do. Self-hosted: everything, no quota. */
export interface Policy {
  /** May this owner store book and attached files? */
  storeFiles(q: Queryable, owner: string): Promise<boolean>;
  /** Storage quota in bytes; null = unlimited. */
  quota(q: Queryable, owner: string): Promise<number | null>;
  /** Most bytes of text (marks, notes, covers) an owner may keep in the database; null = unlimited. */
  textLimit: number | null;
}

export const OPEN_POLICY: Policy = { storeFiles: async () => true, quota: async () => null, textLimit: null };

/** Cloud: files need the cloud_files entitlement; storage is `freeBytes` unless a 'storage' entitlement says otherwise. */
export function entitlementPolicy(freeBytes: number, textLimit: number): Policy {
  const has = async (q: Queryable, owner: string, feature: string) =>
    (await q.query(`SELECT quota FROM reader.entitlements WHERE user_id = $1 AND feature = $2 AND (expires_at IS NULL OR expires_at > $3)`, [owner, feature, Date.now()]))[0];
  return {
    storeFiles: async (q, owner) => !!(await has(q, owner, 'cloud_files')),
    quota: async (q, owner) => {
      const e = await has(q, owner, 'storage');
      return e ? (e.quota ?? null) : freeBytes;
    },
    textLimit,
  };
}

export interface LibraryOptions {
  policy?: Policy;
  /** Documents need their file on the server (self-hosted); in the cloud it may stay on the owner's devices. */
  requireFiles?: boolean;
  now?: () => number;
  /** Called after deletions are queued (the sweeper drains them). */
  onDeletions?: () => void;
}

export class Library {
  private policy: Policy;
  private requireFiles: boolean;
  private now: () => number;
  private known = new Set<string>();

  constructor(readonly db: Db, readonly blobs: BlobStore, private o: LibraryOptions = {}) {
    this.policy = o.policy ?? OPEN_POLICY;
    this.requireFiles = o.requireFiles ?? true;
    this.now = o.now ?? Date.now;
  }

  /** Make sure the owner's row exists (first request of a new account). */
  async ensureUser(owner: string): Promise<void> {
    if (this.known.has(owner)) return;
    await this.db.query('INSERT INTO reader.users (id, created_at) VALUES ($1, $2) ON CONFLICT (id) DO NOTHING', [owner, this.now()]);
    if (this.known.size > 10_000) this.known.clear();
    this.known.add(owner);
  }

  /* ------------------------------------------------------------- rows */

  private async docRow(q: Queryable, owner: string, id: string): Promise<Row> {
    if (!ID_RE.test(id)) throw new NotFound('document');
    const r = (await q.query(`SELECT ${DOC_COLS} FROM reader.documents d WHERE d.id = $1 AND d.owner_id = $2`, [id, owner]))[0];
    if (!r) throw new NotFound('document');
    return r;
  }

  private async cleanupRow(q: Queryable, owner: string, cid: string): Promise<Row> {
    const r = ID_RE.test(cid) ? (await q.query('SELECT * FROM reader.cleanups WHERE id = $1 AND owner_id = $2', [cid, owner]))[0] : undefined;
    if (!r) throw new NotFound('clean-up');
    return r;
  }

  private async companionRow(q: Queryable, owner: string, mid: string): Promise<Row> {
    const r = ID_RE.test(mid) ? (await q.query('SELECT * FROM reader.companions WHERE id = $1 AND owner_id = $2', [mid, owner]))[0] : undefined;
    if (!r) throw new NotFound('companion');
    return r;
  }

  private async recordingRow(q: Queryable, owner: string, rid: string, lock = false): Promise<Row> {
    const r = ID_RE.test(rid)
      ? (await q.query(`SELECT ${RECORDING_COLS} FROM reader.recordings WHERE id = $1 AND owner_id = $2${lock ? ' FOR UPDATE' : ''}`, [rid, owner]))[0]
      : undefined;
    if (!r) throw new NotFound('recording');
    return r;
  }

  /* ------------------------------------------------------ storage */

  /** Refuse `delta` more bytes past the owner's quota. `lock` (in a transaction): nobody else adds
   * until it ends. Rows are locked before the user's, never after, so writers don't deadlock; NO KEY
   * because inserting a row that references the user already holds a key lock on it. */
  private async checkQuota(q: Queryable, owner: string, delta: number, lock = false): Promise<void> {
    if (delta <= 0) return;
    const quota = await this.policy.quota(q, owner);
    if (quota == null) return;
    const used = (await q.query(`SELECT storage_used FROM reader.users WHERE id = $1${lock ? ' FOR NO KEY UPDATE' : ''}`, [owner]))[0]?.storage_used ?? 0;
    if (used + delta > quota) throw new OverQuota(`This account's storage is full (${mb(used)} of ${mb(quota)} used).`);
  }

  /** Add `delta` bytes to the owner's storage, refusing growth past the quota. */
  private async addStorage(q: Queryable, owner: string, delta: number): Promise<void> {
    await this.checkQuota(q, owner, delta, true);
    if (delta) await q.query('UPDATE reader.users SET storage_used = GREATEST(0, storage_used + $2) WHERE id = $1', [owner, delta]);
  }

  /** Write text rows in one transaction, undone if the owner's text then passes the limit.
   * shortcut: rows count as 500 bytes, and segment rows not at all (their audio has the quota). */
  private writeText<T>(owner: string, write: (q: Queryable) => Promise<T>): Promise<T> {
    return this.db.tx(async (q) => {
      const r = await write(q);
      const limit = this.policy.textLimit;
      if (limit == null) return r;
      await q.query('SELECT 1 FROM reader.users WHERE id = $1 FOR NO KEY UPDATE', [owner]);
      // pg_column_size: the stored (compressed) size, without loading the text
      const used = (await q.query(`SELECT COALESCE(sum(n + 500), 0)::bigint AS used FROM (
          SELECT COALESCE(pg_column_size(map), 0) AS n FROM reader.cleanups WHERE owner_id = $1
          UNION ALL SELECT pg_column_size(body) FROM reader.companions WHERE owner_id = $1
          UNION ALL SELECT pg_column_size(toc) + COALESCE(pg_column_size(cover), 0) FROM reader.documents WHERE owner_id = $1
          UNION ALL SELECT COALESCE(pg_column_size(meta), 0) FROM reader.recordings WHERE owner_id = $1) t`, [owner]))[0].used;
      if (used > limit) throw new OverQuota(`This account's space for clean-ups and notes is full (${mb(limit)}). Delete some to save more.`);
      return r;
    });
  }

  /** Queue blob keys (or prefixes) for deletion. */
  private async queueDeletions(q: Queryable, list: string[]): Promise<void> {
    if (!list.length) return;
    await q.query('INSERT INTO reader.blob_deletions (key, at) SELECT k, $2 FROM json_array_elements_text($1::json) AS k', [JSON.stringify(list), this.now()]);
  }

  /** About to write `key`: drop a pending deletion of it (waits if the sweeper is deleting it now). */
  private async cancelDeletion(key: string): Promise<void> {
    await this.db.query('DELETE FROM reader.blob_deletions WHERE key = $1', [key]);
  }

  /** A file goes once none of the owner's documents or companions uses it. */
  private async dropFileIfUnused(q: Queryable, owner: string, sha: string): Promise<void> {
    if ((await q.query('SELECT 1 FROM reader.documents WHERE owner_id = $1 AND sha256 = $2 LIMIT 1', [owner, sha])).length) return;
    if ((await q.query('SELECT 1 FROM reader.companions WHERE owner_id = $1 AND sha256 = $2 LIMIT 1', [owner, sha])).length) return;
    const gone = (await q.query('DELETE FROM reader.blobs WHERE owner_id = $1 AND sha256 = $2 RETURNING size', [owner, sha]))[0];
    if (!gone) return;
    await this.addStorage(q, owner, -gone.size);
    await this.queueDeletions(q, [keys.file(owner, sha)]);
  }

  private deleted() { this.o.onDeletions?.(); }

  /* ------------------------------------------------------------ files */

  async hasFile(owner: string, sha: string): Promise<boolean> {
    return SHA.test(sha) && (await this.db.query('SELECT 1 FROM reader.blobs WHERE owner_id = $1 AND sha256 = $2', [owner, sha])).length > 0;
  }

  /** Where to upload a file (null: already stored). */
  async fileUploadTarget(owner: string, sha: string, size: number): Promise<UploadTarget | null> {
    if (!SHA.test(sha)) throw new BadRequest('a file is stored under its SHA-256 (hex)');
    if (await this.hasFile(owner, sha)) return null;
    if (!(await this.policy.storeFiles(this.db, owner))) throw new Forbidden('This account keeps book files on your devices, not on the server.');
    await this.checkQuota(this.db, owner, size);
    const key = keys.file(owner, sha);
    await this.cancelDeletion(key);
    // an upload never committed (abandoned, or bigger than claimed and never counted) is swept
    // once its upload URL has expired; commitFile cancels this
    await this.db.query('INSERT INTO reader.blob_deletions (key, at) VALUES ($1, $2)', [key, this.now() + UNCOMMITTED_MS]);
    return this.blobs.uploadTarget(key, { size, sha256: sha });
  }

  /** Record an uploaded file (after its upload target was used). */
  async commitFile(owner: string, sha: string): Promise<void> {
    if (!SHA.test(sha)) throw new BadRequest('a file is stored under its SHA-256 (hex)');
    const key = keys.file(owner, sha);
    const size = await this.blobs.size(key);
    if (size == null) throw new Conflict('upload the file first');
    await this.cancelDeletion(key);
    try {
      await this.db.tx(async (q) => {
        const added = await q.query('INSERT INTO reader.blobs (owner_id, sha256, size, at) VALUES ($1, $2, $3, $4) ON CONFLICT DO NOTHING RETURNING size', [owner, sha, size, this.now()]);
        if (added.length) await this.addStorage(q, owner, size);
      });
    } catch (e) {
      if (e instanceof OverQuota) { await this.db.query('INSERT INTO reader.blob_deletions (key, at) VALUES ($1, $2)', [key, this.now()]); this.deleted(); }
      throw e;
    }
  }

  /** A document's file: where to read it. */
  async documentFile(owner: string, id: string): Promise<BlobRead> {
    const d = await this.docRow(this.db, owner, id);
    if (!d.file_stored) throw new NotFound('file');
    const r = await this.blobs.read(keys.file(owner, d.sha256));
    if (!r) throw new NotFound('file');
    return r;
  }

  /* ------------------------------------------------------- documents */

  async list(owner: string): Promise<DocumentInfo[]> {
    // shortcut: covers come inline as data URLs (~15 KB each); move them to the blob store once libraries pass ~500 books
    const [docs, cleanups, recs, comps] = await Promise.all([
      this.db.query(`SELECT ${DOC_COLS} FROM reader.documents d WHERE d.owner_id = $1 ORDER BY d.last_opened DESC`, [owner]),
      this.db.query(`SELECT ${CLEANUP_COLS} FROM reader.cleanups WHERE owner_id = $1 ORDER BY created_at`, [owner]),
      this.db.query(`SELECT ${RECORDING_COLS} FROM reader.recordings WHERE owner_id = $1 ORDER BY created_at`, [owner]),
      this.db.query(`SELECT ${COMPANION_COLS} FROM reader.companions WHERE owner_id = $1 ORDER BY created_at`, [owner]),
    ]);
    const by = (rows: Row[]) => {
      const m = new Map<string, Row[]>();
      for (const r of rows) (m.get(r.document_id) ?? m.set(r.document_id, []).get(r.document_id)!).push(r);
      return m;
    };
    const c = by(cleanups), r = by(recs), m = by(comps);
    return docs.map((d) => this.docInfo(d, c.get(d.id) ?? [], r.get(d.id) ?? [], m.get(d.id) ?? []));
  }

  async get(owner: string, id: string): Promise<DocumentInfo> {
    const d = await this.docRow(this.db, owner, id);
    const [cleanups, recs, comps] = await Promise.all([
      this.db.query(`SELECT ${CLEANUP_COLS} FROM reader.cleanups WHERE document_id = $1 ORDER BY created_at`, [id]),
      this.db.query(`SELECT ${RECORDING_COLS} FROM reader.recordings WHERE document_id = $1 ORDER BY created_at`, [id]),
      this.db.query(`SELECT ${COMPANION_COLS} FROM reader.companions WHERE document_id = $1 ORDER BY created_at`, [id]),
    ]);
    return this.docInfo(d, cleanups, recs, comps);
  }

  private docInfo(d: Row, cleanups: Row[], recs: Row[], comps: Row[]): DocumentInfo {
    return {
      id: d.id, sha256: d.sha256, name: d.name, size: d.size, kind: d.kind, title: d.title, author: d.author, words: d.words,
      toc: Array.isArray(d.toc) ? d.toc : [], cover: d.cover ?? null, fileStored: !!d.file_stored,
      addedAt: d.added_at, lastOpened: d.last_opened, finishedAt: d.finished_at ?? null,
      position: d.pos_index == null ? null : { index: d.pos_index, at: d.pos_at ?? 0 },
      lastCleanupId: d.last_cleanup_id ?? null, lastRecordingId: d.last_recording_id ?? null,
      cleanups: cleanups.map(cleanupInfo), recordings: recs.map(recordingInfo), companions: comps.map(companionInfo),
    };
  }

  /** Add a document for a file; the same file again updates what was read from it (reading state
   * is kept) and returns that document. */
  async createDocument(owner: string, m: DocumentCreate): Promise<{ info: DocumentInfo; created: boolean }> {
    if (this.requireFiles && !(await this.hasFile(owner, m.sha256))) throw new Conflict('upload the file first');
    const now = this.now();
    let created = false;
    let docId = '';
    await insertWithId('documents', async (id) => {
      const r = (await this.writeText(owner, (q) => q.query(`INSERT INTO reader.documents (id, owner_id, sha256, name, size, kind, title, author, words, toc, cover, added_at, last_opened)
        VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10::json, $11, $12, $12)
        ON CONFLICT (owner_id, sha256) DO UPDATE SET name = excluded.name, size = excluded.size, kind = excluded.kind, title = excluded.title,
          author = excluded.author, words = excluded.words, toc = excluded.toc, cover = COALESCE(excluded.cover, reader.documents.cover)
        RETURNING id, (xmax = 0) AS inserted`,
      [id, owner, m.sha256, m.name, m.size, m.kind, m.title, m.author, m.words, JSON.stringify(m.toc), m.cover, now])))[0];
      docId = r.id;
      created = r.inserted;
    });
    return { info: await this.get(owner, docId), created };
  }

  async patch(owner: string, id: string, p: DocumentPatch): Promise<DocumentInfo> {
    await this.docRow(this.db, owner, id);
    const set: string[] = [], vals: unknown[] = [id, owner];
    const v = (x: unknown) => { vals.push(x); return `$${vals.length}`; };
    // a position only replaces an older one (or none): another device may have saved a newer one.
    // Times are capped at now: one from a clock that is ahead would block every later one
    if (p.position) set.push(`pos_index = CASE WHEN pos_at IS NULL OR ${v(Math.min(p.position.at, this.now()))} >= pos_at THEN ${v(p.position.index)} ELSE pos_index END`,
      `pos_at = CASE WHEN pos_at IS NULL OR $${vals.length - 1} >= pos_at THEN $${vals.length - 1} ELSE pos_at END`);
    if (p.lastOpened !== undefined) set.push(`last_opened = GREATEST(last_opened, ${v(Math.min(p.lastOpened, this.now()))})`);
    if (p.finishedAt !== undefined) set.push(`finished_at = ${v(p.finishedAt)}`);
    if (p.lastCleanupId !== undefined) {
      if (p.lastCleanupId && (await this.cleanupRow(this.db, owner, p.lastCleanupId)).document_id !== id) throw new BadRequest('that clean-up is another document’s');
      set.push(`last_cleanup_id = ${v(p.lastCleanupId)}`);
    }
    if (p.lastRecordingId !== undefined) {
      if (p.lastRecordingId && (await this.recordingRow(this.db, owner, p.lastRecordingId)).document_id !== id) throw new BadRequest('that recording is another document’s');
      set.push(`last_recording_id = ${v(p.lastRecordingId)}`);
    }
    if (set.length) await this.db.query(`UPDATE reader.documents SET ${set.join(', ')} WHERE id = $1 AND owner_id = $2`, vals);
    return this.get(owner, id);
  }

  async remove(owner: string, id: string): Promise<void> {
    await this.db.tx(async (q) => {
      // locked: a segment stored meanwhile would leave its bytes counted
      await q.query('SELECT 1 FROM reader.documents WHERE id = $1 AND owner_id = $2 FOR UPDATE', [id, owner]);
      const d = await this.docRow(q, owner, id);
      const recs = await q.query('SELECT id, bytes FROM reader.recordings WHERE document_id = $1 ORDER BY id FOR UPDATE', [id]);
      const files = (await q.query('SELECT DISTINCT sha256 FROM reader.companions WHERE document_id = $1 AND sha256 IS NOT NULL', [id])).map((r) => r.sha256 as string);
      await q.query('DELETE FROM reader.documents WHERE id = $1', [id]);
      await this.addStorage(q, owner, -recs.reduce((n, r) => n + r.bytes, 0));
      await this.queueDeletions(q, recs.map((r) => keys.recording(owner, r.id)));
      for (const sha of new Set([d.sha256 as string, ...files])) await this.dropFileIfUnused(q, owner, sha);
    });
    this.deleted();
  }

  /* ------------------------------------------------------------- clean-ups */

  async getCleanup(owner: string, cid: string): Promise<Cleanup> {
    const r = await this.cleanupRow(this.db, owner, cid);
    return { ...cleanupInfo(r), map: r.map ?? null };
  }

  async createCleanup(owner: string, docId: string, c: CleanupCreate): Promise<Cleanup> {
    await this.docRow(this.db, owner, docId);
    let map: unknown = null, marks = 0;
    if (c.from) {
      const src = await this.cleanupRow(this.db, owner, c.from);
      if (src.document_id !== docId) throw new BadRequest('that clean-up is another document’s');
      map = src.map; marks = src.marks;
    }
    const now = this.now();
    const id = await insertWithId('cleanups', (id) => this.writeText(owner, (q) => q.query(`INSERT INTO reader.cleanups (id, owner_id, document_id, name, origin, created_at, updated_at, rev, marks, map)
      VALUES ($1, $2, $3, $4, $5, $6, $6, 1, $7, $8::json)`, [id, owner, docId, c.name, c.from ? 'copy' : c.origin, now, marks, map == null ? null : JSON.stringify(map)])));
    return this.getCleanup(owner, id);
  }

  /** Save marks; `rev` must be the current one (another device may have saved since). */
  async saveCleanup(owner: string, cid: string, rev: number, map: unknown): Promise<CleanupInfo> {
    const r = await this.writeText(owner, (q) => q.query(`UPDATE reader.cleanups SET map = $1::json, marks = $2, rev = rev + 1, updated_at = $3
      WHERE id = $4 AND owner_id = $5 AND rev = $6 RETURNING ${CLEANUP_COLS}`, [JSON.stringify(map), countMarks(map), this.now(), cid, owner, rev]));
    if (!r.length) throw new Conflict('this clean-up was changed elsewhere', cleanupInfo(await this.cleanupRow(this.db, owner, cid)));
    return cleanupInfo(r[0]);
  }

  async renameCleanup(owner: string, cid: string, name: string): Promise<CleanupInfo> {
    const r = await this.db.query(`UPDATE reader.cleanups SET name = $1, updated_at = $2 WHERE id = $3 AND owner_id = $4 RETURNING ${CLEANUP_COLS}`, [name, this.now(), cid, owner]);
    if (!r.length) throw new NotFound('clean-up');
    return cleanupInfo(r[0]);
  }

  /** Delete a clean-up and the recordings made from it. */
  async removeCleanup(owner: string, cid: string): Promise<void> {
    await this.db.tx(async (q) => {
      await q.query('SELECT 1 FROM reader.cleanups WHERE id = $1 AND owner_id = $2 FOR UPDATE', [cid, owner]); // as in remove
      await this.cleanupRow(q, owner, cid);
      const recs = await q.query('SELECT id, bytes FROM reader.recordings WHERE cleanup_id = $1 ORDER BY id FOR UPDATE', [cid]);
      await q.query('DELETE FROM reader.cleanups WHERE id = $1', [cid]);
      await q.query('UPDATE reader.documents SET last_cleanup_id = NULL WHERE owner_id = $1 AND last_cleanup_id = $2', [owner, cid]);
      if (recs.length) {
        await q.query('UPDATE reader.documents SET last_recording_id = NULL WHERE owner_id = $1 AND last_recording_id IN (SELECT json_array_elements_text($2::json))',
          [owner, JSON.stringify(recs.map((r) => r.id))]);
      }
      await this.addStorage(q, owner, -recs.reduce((n, r) => n + r.bytes, 0));
      await this.queueDeletions(q, recs.map((r) => keys.recording(owner, r.id)));
    });
    this.deleted();
  }

  /* ------------------------------------------------------------ companions */

  async getCompanion(owner: string, mid: string): Promise<Companion> {
    const r = await this.companionRow(this.db, owner, mid);
    return { ...companionInfo(r), body: r.body };
  }

  async createCompanion(owner: string, docId: string, c: CompanionCreate): Promise<Companion> {
    await this.docRow(this.db, owner, docId);
    if (c.sha256 && !(await this.hasFile(owner, c.sha256))) throw new Conflict('upload the file first');
    const now = this.now();
    const id = await insertWithId('companions', (id) => this.writeText(owner, (q) => q.query(`INSERT INTO reader.companions (id, owner_id, document_id, kind, title, body, sha256, file_kind, scope, created_at, updated_at, rev)
      VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9::json, $10, $10, 1)`, [id, owner, docId, c.kind, c.title, c.body ?? '', c.sha256 ?? null, c.fileKind ?? null,
      c.scope ? JSON.stringify(c.scope) : null, now])));
    return this.getCompanion(owner, id);
  }

  /** Save the body; `rev` must be the current one (another device may have saved since). */
  async saveCompanion(owner: string, mid: string, rev: number, body: string): Promise<CompanionInfo> {
    const r = await this.writeText(owner, (q) => q.query(`UPDATE reader.companions SET body = $1, rev = rev + 1, updated_at = $2 WHERE id = $3 AND owner_id = $4 AND rev = $5 RETURNING ${COMPANION_COLS}`,
      [body, this.now(), mid, owner, rev]));
    if (!r.length) throw new Conflict('this was changed elsewhere', companionInfo(await this.companionRow(this.db, owner, mid)));
    return companionInfo(r[0]);
  }

  async renameCompanion(owner: string, mid: string, title: string): Promise<CompanionInfo> {
    const r = await this.db.query(`UPDATE reader.companions SET title = $1, updated_at = $2 WHERE id = $3 AND owner_id = $4 RETURNING ${COMPANION_COLS}`, [title, this.now(), mid, owner]);
    if (!r.length) throw new NotFound('companion');
    return companionInfo(r[0]);
  }

  /** An attached companion's file: where to read it. */
  async companionFile(owner: string, mid: string): Promise<BlobRead> {
    const r = await this.companionRow(this.db, owner, mid);
    const read = r.sha256 ? await this.blobs.read(keys.file(owner, r.sha256)) : null;
    if (!read) throw new NotFound('file');
    return read;
  }

  async removeCompanion(owner: string, mid: string): Promise<void> {
    await this.db.tx(async (q) => {
      const r = await this.companionRow(q, owner, mid);
      await q.query('DELETE FROM reader.companions WHERE id = $1', [mid]);
      if (r.sha256) await this.dropFileIfUnused(q, owner, r.sha256);
    });
    this.deleted();
  }

  /* ------------------------------------------------------------ recordings */

  /** A new recording, or the existing one with the same clean-up, voice, speed and format. */
  async createRecording(owner: string, docId: string, c: RecordingCreate): Promise<{ info: RecordingInfo; created: boolean }> {
    await this.docRow(this.db, owner, docId);
    if (c.cleanupId && (await this.cleanupRow(this.db, owner, c.cleanupId)).document_id !== docId) throw new BadRequest('that clean-up is another document’s');
    const ks = Math.round(c.ks * 100) / 100;
    const now = this.now();
    let created = false;
    await insertWithId('recordings', async (id) => {
      created = (await this.writeText(owner, (q) => q.query(`INSERT INTO reader.recordings (id, owner_id, document_id, cleanup_id, voice, ks, format, created_at, updated_at)
        VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $8) ON CONFLICT (document_id, cleanup_id, voice, ks, format) DO NOTHING RETURNING id`,
      [id, owner, docId, c.cleanupId, c.voice, ks, c.format, now]))).length > 0;
    });
    const r = (await this.db.query(`SELECT ${RECORDING_COLS} FROM reader.recordings WHERE document_id = $1 AND cleanup_id IS NOT DISTINCT FROM $2
      AND voice = $3 AND ks = $4 AND format = $5`, [docId, c.cleanupId, c.voice, ks, c.format]))[0];
    if (!r) throw new NotFound('recording'); // deleted just now
    return { info: recordingInfo(r), created };
  }

  async recordingIndex(owner: string, rid: string): Promise<RecordingIndex> {
    const r = await this.recordingRow(this.db, owner, rid);
    const sizes: Record<string, number> = {};
    for (const s of await this.db.query('SELECT key, size FROM reader.segments WHERE recording_id = $1', [rid])) sizes[s.key] = s.size;
    return { info: recordingInfo(r), meta: r.meta ?? null, sizes };
  }

  async saveRecordingMeta(owner: string, rid: string, meta: unknown): Promise<RecordingInfo> {
    const r = await this.writeText(owner, (q) => q.query(`UPDATE reader.recordings SET meta = $1::json, updated_at = $2 WHERE id = $3 AND owner_id = $4 RETURNING ${RECORDING_COLS}`,
      [JSON.stringify(meta), this.now(), rid, owner]));
    if (!r.length) throw new NotFound('recording');
    return recordingInfo(r[0]);
  }

  /** Store one segment (small: the route caps it), then index it and count it. */
  async putSegment(owner: string, rid: string, key: string, data: Buffer): Promise<void> {
    await this.recordingRow(this.db, owner, rid);
    const bk = keys.segment(owner, rid, key);
    await this.cancelDeletion(bk);
    // checked again in the transaction; this one avoids writing a blob that can't be kept
    const before = (await this.db.query('SELECT size FROM reader.segments WHERE recording_id = $1 AND key = $2', [rid, key]))[0]?.size ?? 0;
    await this.checkQuota(this.db, owner, data.length - before);
    await this.blobs.put(bk, data);
    const index = this.db.tx(async (q) => {
      await this.recordingRow(q, owner, rid, true); // serializes writes to one recording, so the counters stay exact
      const old = (await q.query('SELECT size FROM reader.segments WHERE recording_id = $1 AND key = $2', [rid, key]))[0];
      const delta = data.length - (old?.size ?? 0);
      await this.addStorage(q, owner, delta);
      await q.query(`INSERT INTO reader.segments (recording_id, key, size) VALUES ($1, $2, $3)
        ON CONFLICT (recording_id, key) DO UPDATE SET size = excluded.size`, [rid, key, data.length]);
      await q.query('UPDATE reader.recordings SET stored = stored + $2, bytes = bytes + $3, updated_at = $4 WHERE id = $1', [rid, old ? 0 : 1, delta, this.now()]);
    });
    try { await index; } catch (e) {
      // the recording was deleted meanwhile, or another write took the space: don't leave the blob behind
      if (e instanceof NotFound || e instanceof OverQuota) {
        await this.db.query(`INSERT INTO reader.blob_deletions (key, at) SELECT $1, $2::bigint
          WHERE NOT EXISTS (SELECT 1 FROM reader.segments WHERE recording_id = $3 AND key = $4)`, [bk, this.now(), rid, key]);
        this.deleted();
      }
      throw e;
    }
  }

  /** Where to read one segment. */
  async segment(owner: string, rid: string, key: string): Promise<BlobRead> {
    await this.recordingRow(this.db, owner, rid);
    const has = (await this.db.query('SELECT size FROM reader.segments WHERE recording_id = $1 AND key = $2', [rid, key]))[0];
    if (!has) throw new NotFound('segment');
    const r = await this.blobs.read(keys.segment(owner, rid, key));
    if (r) return r;
    // the file went missing: forget it so it gets saved again
    await this.forgetSegments(owner, rid, [key]);
    throw new NotFound('segment');
  }

  /** Delete segments not in `keep` (left over after the clean-up changed). */
  async pruneRecording(owner: string, rid: string, keep: string[]): Promise<number> {
    await this.recordingRow(this.db, owner, rid);
    const k = new Set(keep);
    const gone = (await this.db.query('SELECT key FROM reader.segments WHERE recording_id = $1', [rid])).map((s) => s.key as string).filter((x) => !k.has(x));
    if (gone.length) await this.forgetSegments(owner, rid, gone);
    return gone.length;
  }

  private async forgetSegments(owner: string, rid: string, list: string[]): Promise<void> {
    await this.db.tx(async (q) => {
      await this.recordingRow(q, owner, rid, true);
      const rows = await q.query(`DELETE FROM reader.segments WHERE recording_id = $1 AND key IN (SELECT json_array_elements_text($2::json)) RETURNING key, size`,
        [rid, JSON.stringify(list)]);
      const bytes = rows.reduce((n, r) => n + r.size, 0);
      await q.query('UPDATE reader.recordings SET stored = stored - $2, bytes = bytes - $3 WHERE id = $1', [rid, rows.length, bytes]);
      await this.addStorage(q, owner, -bytes);
      await this.queueDeletions(q, rows.map((r) => keys.segment(owner, rid, r.key)));
    });
    this.deleted();
  }

  async removeRecording(owner: string, rid: string): Promise<void> {
    await this.db.tx(async (q) => {
      const r = await this.recordingRow(q, owner, rid, true);
      await q.query('DELETE FROM reader.recordings WHERE id = $1', [rid]);
      await q.query('UPDATE reader.documents SET last_recording_id = NULL WHERE owner_id = $1 AND last_recording_id = $2', [owner, rid]);
      await this.addStorage(q, owner, -r.bytes);
      await this.queueDeletions(q, [keys.recording(owner, rid)]);
    });
    this.deleted();
  }

  /* --------------------------------------------------------------- account */

  async me(owner: string) {
    const u = (await this.db.query('SELECT storage_used FROM reader.users WHERE id = $1', [owner]))[0];
    const ent = await this.db.query('SELECT feature, quota, expires_at FROM reader.entitlements WHERE user_id = $1 AND (expires_at IS NULL OR expires_at > $2) ORDER BY feature',
      [owner, this.now()]);
    return {
      id: owner,
      storeFiles: await this.policy.storeFiles(this.db, owner),
      storage: { used: u?.storage_used ?? 0, quota: await this.policy.quota(this.db, owner) },
      entitlements: ent.map((e) => ({ feature: e.feature as string, quota: e.quota ?? null, expiresAt: e.expires_at ?? null })),
    };
  }

  async settings(owner: string): Promise<{ settings: unknown; updatedAt: number } | null> {
    const r = (await this.db.query('SELECT settings, updated_at FROM reader.settings WHERE user_id = $1', [owner]))[0];
    return r ? { settings: r.settings, updatedAt: r.updated_at } : null;
  }

  async saveSettings(owner: string, settings: unknown): Promise<{ updatedAt: number }> {
    const at = this.now();
    await this.db.query(`INSERT INTO reader.settings (user_id, settings, updated_at) VALUES ($1, $2::json, $3)
      ON CONFLICT (user_id) DO UPDATE SET settings = excluded.settings, updated_at = excluded.updated_at`, [owner, JSON.stringify(settings), at]);
    return { updatedAt: at };
  }

  /** Everything the account holds, as pieces of one JSON object (files and segments stay in the blob
   * store). Clean-ups and companions are loaded one at a time: together they may not fit in memory. */
  async *exportAll(owner: string): AsyncGenerator<string> {
    const ids = async (table: 'cleanups' | 'companions') =>
      (await this.db.query(`SELECT id FROM reader.${table} WHERE owner_id = $1 ORDER BY created_at, id`, [owner])).map((r) => r.id as string);
    const recordings = await this.db.query(`SELECT ${RECORDING_COLS} FROM reader.recordings WHERE owner_id = $1`, [owner]);
    const settings = (await this.settings(owner))?.settings ?? null;
    yield `{"exportedAt":${this.now()},"documents":${JSON.stringify(await this.list(owner))},"cleanups":[`;
    yield* this.exportEach(await ids('cleanups'), (id) => this.getCleanup(owner, id));
    yield '],"companions":[';
    yield* this.exportEach(await ids('companions'), (id) => this.getCompanion(owner, id));
    yield `],"recordings":${JSON.stringify(recordings.map((r) => ({ ...recordingInfo(r), meta: r.meta ?? null })))},"settings":${JSON.stringify(settings)}}`;
  }

  private async *exportEach(ids: string[], get: (id: string) => Promise<unknown>): AsyncGenerator<string> {
    let sep = '';
    for (const id of ids) {
      let x: unknown;
      try { x = await get(id); } catch (e) { if (e instanceof NotFound) continue; throw e; } // deleted meanwhile
      yield sep + JSON.stringify(x);
      sep = ',';
    }
  }

  /** Delete the account and everything it holds. */
  async removeAccount(owner: string): Promise<void> {
    await this.db.tx(async (q) => {
      await this.queueDeletions(q, [keys.owner(owner)]);
      await q.query('DELETE FROM reader.users WHERE id = $1', [owner]);
    });
    this.known.delete(owner);
    this.deleted();
  }
}

const mb = (n: number) => `${Math.round(n / 1e6)} MB`;
