/* A recording kept on the reader server, with a cache on this device.
 *
 * The server holds every segment (packSegment bytes) and the recording's details; opening
 * fetches which segments exist, so has/count/bytes stay synchronous like the other stores.
 * Segments that were played or saved here are kept in a device cache (OPFS) as well, with a
 * copy of the index: away from the server the recording still opens, read-only, with what
 * this device has. */
import {
  fromB64, newMeta, packSegment, parseMeta, unpackSegment, type SavedMeta, type SavedProfile, type SegmentStore, type StoredSegment, toB64,
} from './store';

/** The server side of one recording. */
export interface SegmentRemote {
  index(): Promise<{ meta: unknown; sizes: Record<string, number> }>;
  put(key: string, data: Uint8Array): Promise<void>;
  get(key: string): Promise<Uint8Array | null>;
  /** Save the details; `unloading` when the page is closing (must not wait). */
  saveMeta(meta: SavedMeta, unloading?: boolean): Promise<void>;
}

/** The device cache of one recording. */
export interface SegmentCache {
  get(key: string): Promise<Uint8Array | null>;
  put(key: string, data: Uint8Array): Promise<void>;
  keys(): Promise<string[]>;
  readIndex(): Promise<{ meta: unknown; sizes: Record<string, number> } | null>;
  writeIndex(index: { meta: unknown; sizes: Record<string, number> }): Promise<void>;
  remove(keys: string[]): Promise<void>;
}

/** Thrown by put/saveMeta on a store opened away from the server. */
export class ReadOnlyStore extends Error {
  constructor() { super('This recording is read-only while the server can’t be reached.'); this.name = 'ReadOnlyStore'; }
}

const asBuffer = (u: Uint8Array) => u.buffer.slice(u.byteOffset, u.byteOffset + u.byteLength) as ArrayBuffer;

export interface RemoteOpenOptions {
  bookId: string;
  title: string;
  profile: SavedProfile;
  cache?: SegmentCache | null;
  /** Is this error "the server can't be reached"? (Then the cache is used.) */
  isOffline?: (e: unknown) => boolean;
}

export class RemoteSegmentStore implements SegmentStore {
  private dirty = false;

  private constructor(
    private remote: SegmentRemote,
    private cache: SegmentCache | null,
    private sizes: Map<string, number>,
    public meta: SavedMeta,
    /** Opened from the device cache: nothing can be saved. */
    readonly readOnly: boolean,
  ) {}

  static async open(remote: SegmentRemote, o: RemoteOpenOptions): Promise<RemoteSegmentStore> {
    const cache = o.cache ?? null;
    const base = newMeta(o.bookId, o.title, o.profile);
    try {
      const idx = await remote.index();
      const meta = { ...base, ...parseMeta(idx.meta), title: o.title, voice: base.voice, ks: base.ks, format: base.format };
      void cache?.writeIndex({ meta, sizes: idx.sizes }).catch(() => {});
      return new RemoteSegmentStore(remote, cache, new Map(Object.entries(idx.sizes)), meta, false);
    } catch (e) {
      if (!cache || !(o.isOffline?.(e) ?? false)) throw e;
      const idx = await cache.readIndex().catch(() => null);
      const have = new Set(await cache.keys().catch(() => [] as string[]));
      const sizes = new Map<string, number>();
      for (const [k, n] of Object.entries(idx?.sizes ?? {})) if (have.has(k)) sizes.set(k, n);
      const meta = { ...base, ...parseMeta(idx?.meta), title: o.title, voice: base.voice, ks: base.ks, format: base.format };
      return new RemoteSegmentStore(remote, cache, sizes, meta, true);
    }
  }

  get description() { return this.meta.description ? fromB64(this.meta.description) : undefined; }
  has(key: string) { return this.sizes.has(key); }
  count() { return this.sizes.size; }
  bytes() { let b = 0; for (const n of this.sizes.values()) b += n; return b; }

  async put(key: string, seg: StoredSegment, description?: Uint8Array): Promise<void> {
    if (this.readOnly) throw new ReadOnlyStore();
    const data = packSegment(seg);
    await this.remote.put(key, data);
    this.sizes.set(key, data.byteLength);
    void this.cache?.put(key, data).catch(() => {});
    this.meta.updatedAt = Date.now();
    this.dirty = true;
    if (description && !this.meta.description) { this.meta.description = toB64(description); await this.saveMeta(); }
  }

  async get(key: string): Promise<StoredSegment | null> {
    if (!this.sizes.has(key)) return null;
    try {
      const cached = await this.cache?.get(key).catch(() => null);
      if (cached) return unpackSegment(asBuffer(cached));
    } catch { /* damaged copy: fetch it again */ }
    if (this.readOnly) return null;
    let data: Uint8Array | null = null;
    try { data = await this.remote.get(key); } catch { return null; }
    if (!data) { this.sizes.delete(key); return null; } // gone from the server: it gets saved again
    try {
      const seg = unpackSegment(asBuffer(data));
      void this.cache?.put(key, data).catch(() => {});
      return seg;
    } catch {
      this.sizes.delete(key);
      return null;
    }
  }

  /** Save the details if anything changed. */
  async saveMeta(unloading = false): Promise<void> {
    if (this.readOnly || !this.dirty) return;
    this.dirty = false;
    try {
      await this.remote.saveMeta(this.meta, unloading);
    } catch (e) {
      this.dirty = true;
      throw e;
    }
    void this.cache?.writeIndex({ meta: this.meta, sizes: Object.fromEntries(this.sizes) }).catch(() => {});
  }

  /** Mark the details changed (counts, stats) so the next saveMeta writes them. */
  touch() { this.dirty = true; }

  /** Keys stored that `segments` no longer uses (the clean-up changed since). */
  unused(keys: Iterable<string>): string[] {
    const keep = new Set(keys);
    return [...this.sizes.keys()].filter((k) => !keep.has(k));
  }

  /** Forget keys removed on the server, here and in the device cache. */
  forget(keys: string[]) {
    for (const k of keys) this.sizes.delete(k);
    void this.cache?.remove(keys).catch(() => {});
  }
}

/* ------------------------------------------------------------ OPFS cache */
type DirEntries = { entries(): AsyncIterable<[string, FileSystemHandle]> };
const CACHE_ROOT = 'recordings-cache';

async function dirFor(id: string, create: boolean): Promise<FileSystemDirectoryHandle | null> {
  try {
    const root = await (await navigator.storage.getDirectory()).getDirectoryHandle(CACHE_ROOT, { create });
    return await root.getDirectoryHandle(id.replace(/[^\w.-]/g, '_'), { create });
  } catch (e) {
    if (!create && (e as DOMException)?.name === 'NotFoundError') return null;
    throw e;
  }
}

async function writeFile(dir: FileSystemDirectoryHandle, name: string, data: Uint8Array | string) {
  const w = await (await dir.getFileHandle(name, { create: true })).createWritable();
  try { await w.write(data as unknown as FileSystemWriteChunkType); await w.close(); } catch (e) { await w.abort().catch(() => {}); throw e; }
}

/** A recording's device cache in OPFS (recordings-cache/<recordingId>/). */
export class OpfsSegmentCache implements SegmentCache {
  private dir: Promise<FileSystemDirectoryHandle | null>;
  constructor(readonly id: string) { this.dir = dirFor(id, true).catch(() => null); }

  /** Can this browser keep a cache (OPFS with writable files)? */
  static supported(): boolean {
    return typeof navigator !== 'undefined' && !!navigator.storage?.getDirectory &&
      typeof FileSystemFileHandle !== 'undefined' && 'createWritable' in FileSystemFileHandle.prototype;
  }

  async get(key: string) {
    const d = await this.dir;
    if (!d) return null;
    try { return new Uint8Array(await (await (await d.getFileHandle(key + '.seg')).getFile()).arrayBuffer()); } catch { return null; }
  }
  async put(key: string, data: Uint8Array) {
    const d = await this.dir;
    if (d) await writeFile(d, key + '.seg', data);
  }
  async keys() {
    const d = await this.dir;
    const out: string[] = [];
    if (!d) return out;
    for await (const [name] of (d as unknown as DirEntries).entries()) if (name.endsWith('.seg')) out.push(name.slice(0, -4));
    return out;
  }
  async readIndex() {
    const d = await this.dir;
    if (!d) return null;
    try { return JSON.parse(await (await (await d.getFileHandle('index.json')).getFile()).text()); } catch { return null; }
  }
  async writeIndex(index: { meta: unknown; sizes: Record<string, number> }) {
    const d = await this.dir;
    if (d) await writeFile(d, 'index.json', JSON.stringify(index));
  }

  async remove(keys: string[]) {
    const d = await this.dir;
    if (d) for (const k of keys) await d.removeEntry(k + '.seg').catch(() => {});
  }

  /** Drop a recording's cache (it was deleted). */
  static async remove(id: string): Promise<void> {
    if (!OpfsSegmentCache.supported()) return;
    try {
      const root = await (await navigator.storage.getDirectory()).getDirectoryHandle(CACHE_ROOT);
      await root.removeEntry(id.replace(/[^\w.-]/g, '_'), { recursive: true });
    } catch { /* not cached */ }
  }

  /** Drop the caches of recordings not in `ids` (deleted, maybe on another device). */
  static async prune(ids: Iterable<string>): Promise<void> {
    if (!OpfsSegmentCache.supported()) return;
    const keep = new Set([...ids].map((id) => id.replace(/[^\w.-]/g, '_')));
    try {
      const root = await (await navigator.storage.getDirectory()).getDirectoryHandle(CACHE_ROOT);
      const gone: string[] = [];
      for await (const [name] of (root as unknown as DirEntries).entries()) if (!keep.has(name)) gone.push(name);
      for (const name of gone) await root.removeEntry(name, { recursive: true }).catch(() => {});
    } catch { /* nothing cached */ }
  }
}
