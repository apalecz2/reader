/* This device's cache of the library (the reader server holds the real copy):
 * documents as last listed, their files (a document's file never changes, so a cached file
 * never goes stale) and clean-ups as last loaded. Positions also live in localStorage
 * (synchronous, safe to write on page unload) and go to the server from there. */
import Dexie, { type Table } from 'dexie';
import { ReadingPosition, type Cleanup, type DocumentInfo } from '@reader/shared';

/** A clean-up as kept here. unsent: its marks couldn't be saved yet (`rev` is the one they started from). */
export type CachedCleanup = Cleanup & { unsent?: true };

class LibraryDB extends Dexie {
  /** File blobs by document id. */
  files!: Table<Blob, string>;
  docs!: Table<DocumentInfo, string>;
  cleanups!: Table<CachedCleanup, string>;

  constructor(name: string) {
    super(name);
    this.version(1).stores({ files: '', docs: 'id', cleanups: 'id, documentId' });
  }
}

/* One cache per account in the cloud build (two people may share a browser); self-hosted, one. */
const BASE = 'reader-library';
let dbName = BASE;
let db: LibraryDB | null = null;
const getDb = () => (db ??= new LibraryDB(dbName));

/** Use `userId`'s cache from now on (null: signed out, or self-hosted). */
export function setCacheUser(userId: string | null): void {
  const name = userId ? `${BASE}-${userId}` : BASE;
  if (name === dbName) return;
  db?.close();
  db = null;
  dbName = name;
}

/** Forget what this device kept for `userId` (signing out): their cached books and positions. */
export async function clearUserCache(userId: string): Promise<void> {
  if (dbName === `${BASE}-${userId}`) { db?.close(); db = null; dbName = BASE; }
  await Dexie.delete(`${BASE}-${userId}`).catch(() => {});
  try {
    for (const k of Object.keys(localStorage)) if (k.startsWith('reader:pos:')) localStorage.removeItem(k);
  } catch { /* unavailable */ }
}
const quiet = async <T>(p: Promise<T>, fallback: T): Promise<T> => { try { return await p; } catch (e) { console.warn('library cache:', e); return fallback; } };

export const cache = {
  docs: () => quiet(getDb().docs.toArray(), [] as DocumentInfo[]),
  /** Replace the cached list; documents no longer listed (removed, maybe on another device)
   * drop out with their files and clean-ups. */
  async setDocs(list: DocumentInfo[]) {
    const d = getDb();
    const ids = list.map((x) => x.id);
    await quiet(d.transaction('rw', [d.docs, d.files, d.cleanups], async () => {
      await d.docs.clear();
      await d.docs.bulkPut(list);
      const keep = new Set(ids);
      await d.files.bulkDelete((await d.files.toCollection().primaryKeys()).filter((k) => !keep.has(k)));
      await d.cleanups.where('documentId').noneOf(ids).delete();
    }), undefined);
  },
  putDoc: (d: DocumentInfo) => quiet(getDb().docs.put(d), undefined),
  file: (id: string) => quiet(getDb().files.get(id), undefined),
  /** Ids of the documents whose file this device keeps. */
  fileIds: () => quiet(getDb().files.toCollection().primaryKeys() as Promise<string[]>, [] as string[]),
  putFile: (id: string, f: Blob) => quiet(getDb().files.put(f, id), undefined),
  cleanup: (cid: string) => quiet(getDb().cleanups.get(cid), undefined),
  putCleanup: (c: CachedCleanup) => quiet(getDb().cleanups.put(c), undefined),
  async removeDoc(id: string) {
    await quiet(getDb().transaction('rw', getDb().docs, getDb().files, getDb().cleanups, async () => {
      await getDb().docs.delete(id);
      await getDb().files.delete(id);
      await getDb().cleanups.where('documentId').equals(id).delete();
    }), undefined);
    positions.remove(id);
  },
  removeCleanup: (cid: string) => quiet(getDb().cleanups.delete(cid), undefined),


  /** Ask the browser not to evict the cache under storage pressure. */
  persist(): void {
    try { void navigator.storage?.persist?.(); } catch { /* optional */ }
  },
};

const posKey = (id: string) => `reader:pos:${id}`;

export const positions = {
  get(id: string): ReadingPosition | null {
    try {
      const r = ReadingPosition.safeParse(JSON.parse(localStorage.getItem(posKey(id)) || 'null'));
      return r.success ? r.data : null;
    } catch { return null; }
  },
  set(id: string, index: number, at = Date.now()): ReadingPosition {
    const p = { index, at };
    try { localStorage.setItem(posKey(id), JSON.stringify(p)); } catch { /* unavailable */ }
    return p;
  },
  remove(id: string): void {
    try { localStorage.removeItem(posKey(id)); } catch { /* unavailable */ }
  },
  /** The newer of this device's and the server's position. */
  newest(id: string, server: ReadingPosition | null | undefined): ReadingPosition | null {
    const local = positions.get(id);
    if (!server) return local;
    if (!local || server.at > local.at) return server;
    return local;
  },
};
