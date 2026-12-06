/* Local library: book metadata and file copies in IndexedDB (Dexie), positions in
 * localStorage (synchronous, safe to write on page unload). A book's id is the
 * SHA-256 of its file, so the same book matches across devices once sync exists.
 * This module is the StorageAdapter seam: a synced implementation can replace it. */
import Dexie, { type Table } from 'dexie';
import type { SkipMapJSON } from '@reader/core';
import { BookMeta, ReadingPosition, type SummaryRecord } from '@reader/shared';

class LibraryDB extends Dexie {
  books!: Table<BookMeta, string>;
  files!: Table<Blob, string>;
  /** Reserved for summaries (built later). */
  summaries!: Table<SummaryRecord & { key: string }, string>;
  /** Skip maps (AI clean-up marks and decisions), by book id. */
  skipmaps!: Table<SkipMapJSON, string>;

  constructor() {
    super('reader-library');
    this.version(1).stores({
      books: 'id, lastOpened, addedAt',
      files: '',
      summaries: 'key, bookId',
    });
    this.version(2).stores({ skipmaps: '' });
  }
}

let db: LibraryDB | null = null;
const getDb = () => (db ??= new LibraryDB());

export const library = {
  async all(): Promise<BookMeta[]> { return getDb().books.toArray(); },
  async get(id: string): Promise<BookMeta | undefined> { return getDb().books.get(id); },
  async put(meta: BookMeta): Promise<void> { await getDb().books.put(BookMeta.parse(meta)); },
  async getFile(id: string): Promise<Blob | undefined> { return getDb().files.get(id); },
  async putFile(id: string, file: Blob): Promise<void> { await getDb().files.put(file, id); },
  async getSkipMap(id: string): Promise<SkipMapJSON | undefined> { return getDb().skipmaps.get(id); },
  async putSkipMap(id: string, map: SkipMapJSON): Promise<void> { await getDb().skipmaps.put(map, id); },
  async remove(id: string): Promise<void> {
    await getDb().transaction('rw', getDb().books, getDb().files, getDb().skipmaps, async () => {
      await getDb().books.delete(id);
      await getDb().files.delete(id);
      await getDb().skipmaps.delete(id);
    });
    positions.remove(id);
  },
  /** Ask the browser not to evict stored books under storage pressure. */
  persist(): void {
    try { navigator.storage?.persist?.(); } catch { /* optional */ }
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
  set(id: string, index: number): void {
    try { localStorage.setItem(posKey(id), JSON.stringify({ index, at: Date.now() })); } catch { /* unavailable */ }
  },
  remove(id: string): void {
    try { localStorage.removeItem(posKey(id)); } catch { /* unavailable */ }
  },
};
