/* Saved speech on this device, in the origin private file system (OPFS):
 *
 *   saved-speech/<bookId>/<voice>_<ks>_<format>/
 *     render.json        what this render is (book title, voice, speed, format, Opus description)
 *     <key>.seg          one segment: header + audio
 *
 * A segment's key is a hash of its own spoken words, so an edit to the reading plan (a
 * clean-up mark accepted) only orphans the segments it touches; the rest stay valid.
 * The pauses between segments aren't stored: they're added at playback, so changing
 * smart pauses or the pause scale keeps the render valid too.
 *
 * Nothing is created on disk until the first segment is saved (opening a book that has no
 * saved speech writes nothing). */
import type { SavedFormat } from './codec';

export interface SavedProfile { voice: string; ks: number; format: SavedFormat }

export interface SavedMeta extends SavedProfile {
  bookId: string;
  title: string;
  /** Words and segments in the book when last saved to (for coverage in lists). */
  words: number;
  segments: number;
  createdAt: number;
  updatedAt: number;
  /** Opus decoder description (base64), set with the first segment. */
  description?: string;
  /** Rendering totals, for speed and time-left estimates. */
  stats?: { audioS: number; renderMs: number; words: number };
}

/** One stored segment. */
export interface StoredSegment {
  words: number;
  /** Start of each word (s, in the speech). */
  starts: number[];
  speechS: number;
  /** Source samples (24 kHz). */
  samples: number;
  packets: Uint8Array[];
}

/** Where one render's segments live: OPFS in the app, memory in tests. */
export interface SegmentStore {
  readonly meta: SavedMeta;
  readonly description: Uint8Array | undefined;
  has(key: string): boolean;
  /** Segments stored. */
  count(): number;
  /** Bytes stored. */
  bytes(): number;
  put(key: string, seg: StoredSegment, description?: Uint8Array): Promise<void>;
  get(key: string): Promise<StoredSegment | null>;
  saveMeta(): Promise<void>;
}

const MAGIC = 0x31475352; // 'RSG1'
const ROOT = 'saved-speech';

/** Kokoro speeds are kept to 0.05 steps, as the scheduler picks them. */
export const normalizeKs = (ks: number) => Math.round(Math.max(0.7, Math.min(2.5, ks)) / 0.05) * 0.05;

const safe = (s: string) => s.replace(/[^\w.-]/g, '_');
export const profileDir = (p: SavedProfile) => `${safe(p.voice)}_${normalizeKs(p.ks).toFixed(2)}_${p.format}`;

/** cyrb53: a fast 53-bit string hash (keys only need to tell a book's segments apart). */
export function hashKey(str: string): string {
  let h1 = 0xdeadbeef, h2 = 0x41c6ce57;
  for (let i = 0; i < str.length; i++) {
    const ch = str.charCodeAt(i);
    h1 = Math.imul(h1 ^ ch, 2654435761);
    h2 = Math.imul(h2 ^ ch, 1597334677);
  }
  h1 = Math.imul(h1 ^ (h1 >>> 16), 2246822507) ^ Math.imul(h2 ^ (h2 >>> 13), 3266489909);
  h2 = Math.imul(h2 ^ (h2 >>> 16), 2246822507) ^ Math.imul(h1 ^ (h1 >>> 13), 3266489909);
  return (4294967296 * (2097151 & h2) + (h1 >>> 0)).toString(36);
}

/** A segment's key: its spoken words ('' = silent word, kept so word counts match). */
export const segmentKey = (words: string[]) => hashKey(words.join('\u0001')) + '-' + words.length;

export function packSegment(seg: StoredSegment): Uint8Array {
  const header = new TextEncoder().encode(JSON.stringify({
    w: seg.words, st: seg.starts.map((t) => Math.round(t * 1000)), sp: Math.round(seg.speechS * 1000), n: seg.samples,
    p: seg.packets.map((p) => p.byteLength),
  }));
  const body = seg.packets.reduce((a, p) => a + p.byteLength, 0);
  const out = new Uint8Array(8 + header.byteLength + body);
  const v = new DataView(out.buffer);
  v.setUint32(0, MAGIC, true);
  v.setUint32(4, header.byteLength, true);
  out.set(header, 8);
  let o = 8 + header.byteLength;
  for (const p of seg.packets) { out.set(p, o); o += p.byteLength; }
  return out;
}

export function unpackSegment(buf: ArrayBuffer): StoredSegment {
  const v = new DataView(buf);
  if (buf.byteLength < 8 || v.getUint32(0, true) !== MAGIC) throw new Error('not a saved speech segment');
  const hl = v.getUint32(4, true);
  const h = JSON.parse(new TextDecoder().decode(new Uint8Array(buf, 8, hl))) as { w: number; st: number[]; sp: number; n: number; p: number[] };
  const packets: Uint8Array[] = [];
  let o = 8 + hl;
  for (const len of h.p) {
    if (o + len > buf.byteLength) throw new Error('truncated saved speech segment');
    packets.push(new Uint8Array(buf, o, len));
    o += len;
  }
  return { words: h.w, starts: h.st.map((t) => t / 1000), speechS: h.sp / 1000, samples: h.n, packets };
}

const toB64 = (u: Uint8Array) => btoa(String.fromCharCode(...u));
const fromB64 = (s: string) => Uint8Array.from(atob(s), (c) => c.charCodeAt(0));

function newMeta(bookId: string, title: string, profile: SavedProfile): SavedMeta {
  const now = Date.now();
  return { ...profile, ks: normalizeKs(profile.ks), bookId, title, words: 0, segments: 0, createdAt: now, updatedAt: now };
}

function parseMeta(raw: unknown): SavedMeta | null {
  const m = raw as Partial<SavedMeta> | null;
  if (!m || typeof m !== 'object' || typeof m.voice !== 'string' || typeof m.ks !== 'number' || typeof m.format !== 'string' || typeof m.bookId !== 'string') return null;
  return { title: '', words: 0, segments: 0, createdAt: 0, updatedAt: 0, ...m } as SavedMeta;
}

/* ------------------------------------------------------------ in memory */
/** A render held in memory (tests, or where OPFS isn't available). */
export class MemorySegmentStore implements SegmentStore {
  readonly meta: SavedMeta;
  private segs = new Map<string, Uint8Array>();
  constructor(bookId: string, title: string, profile: SavedProfile) { this.meta = newMeta(bookId, title, profile); }
  get description() { return this.meta.description ? fromB64(this.meta.description) : undefined; }
  has(key: string) { return this.segs.has(key); }
  count() { return this.segs.size; }
  bytes() { let b = 0; for (const s of this.segs.values()) b += s.byteLength; return b; }
  async put(key: string, seg: StoredSegment, description?: Uint8Array) {
    this.segs.set(key, packSegment(seg));
    if (description && !this.meta.description) this.meta.description = toB64(description);
    this.meta.updatedAt = Date.now();
  }
  async get(key: string) {
    const b = this.segs.get(key);
    return b ? unpackSegment(b.buffer.slice(b.byteOffset, b.byteOffset + b.byteLength) as ArrayBuffer) : null;
  }
  async saveMeta() { /* nothing to write */ }
}

/* ------------------------------------------------------------ OPFS */
type DirEntries = { entries(): AsyncIterable<[string, FileSystemHandle]> };
const entries = (d: FileSystemDirectoryHandle) => (d as unknown as DirEntries).entries();

/** Can this browser keep saved speech (OPFS with writable files)? Safari can't write from the page. */
export function savedStorageSupported(): boolean {
  return typeof navigator !== 'undefined' && !!navigator.storage?.getDirectory &&
    typeof FileSystemFileHandle !== 'undefined' && 'createWritable' in FileSystemFileHandle.prototype;
}

async function root(create: boolean): Promise<FileSystemDirectoryHandle | null> {
  try {
    return await (await navigator.storage.getDirectory()).getDirectoryHandle(ROOT, { create });
  } catch (e) {
    if (!create && (e as DOMException)?.name === 'NotFoundError') return null;
    throw e;
  }
}

async function child(dir: FileSystemDirectoryHandle, name: string, create: boolean): Promise<FileSystemDirectoryHandle | null> {
  try {
    return await dir.getDirectoryHandle(name, { create });
  } catch (e) {
    if (!create && (e as DOMException)?.name === 'NotFoundError') return null;
    throw e;
  }
}

async function writeFile(dir: FileSystemDirectoryHandle, name: string, data: Uint8Array | string): Promise<void> {
  const w = await (await dir.getFileHandle(name, { create: true })).createWritable();
  try {
    await w.write(data as unknown as FileSystemWriteChunkType);
    await w.close(); // the file is replaced atomically on close
  } catch (e) {
    await w.abort().catch(() => {});
    throw e;
  }
}

/** One render of one book in OPFS. */
export class OpfsSegmentStore implements SegmentStore {
  /** Stored segment keys → file size. */
  private sizes = new Map<string, number>();
  private dir: FileSystemDirectoryHandle | null;
  private dirty = false;

  private constructor(private bookId: string, private profile: SavedProfile, dir: FileSystemDirectoryHandle | null, public meta: SavedMeta) {
    this.dir = dir;
  }

  /** Open a book's render for a profile. Nothing is written until the first segment is saved. */
  static async open(bookId: string, title: string, profile: SavedProfile): Promise<OpfsSegmentStore> {
    const r = await root(false);
    const book = r && await child(r, safe(bookId), false);
    const dir = book && await child(book, profileDir(profile), false);
    let meta: SavedMeta | null = null;
    if (dir) {
      try { meta = parseMeta(JSON.parse(await (await (await dir.getFileHandle('render.json')).getFile()).text())); } catch { /* new or unreadable */ }
    }
    const s = new OpfsSegmentStore(bookId, profile, dir, { ...newMeta(bookId, title, profile), ...meta, title });
    if (dir) {
      for await (const [name, h] of entries(dir)) {
        if (!name.endsWith('.seg') || h.kind !== 'file') continue;
        s.sizes.set(name.slice(0, -4), (await (h as FileSystemFileHandle).getFile()).size);
      }
    }
    return s;
  }

  get description() { return this.meta.description ? fromB64(this.meta.description) : undefined; }
  has(key: string) { return this.sizes.has(key); }
  count() { return this.sizes.size; }
  bytes() { let b = 0; for (const n of this.sizes.values()) b += n; return b; }

  private async ensureDir(): Promise<FileSystemDirectoryHandle> {
    if (this.dir) return this.dir;
    const book = (await child((await root(true))!, safe(this.bookId), true))!;
    this.dir = (await child(book, profileDir(this.profile), true))!;
    this.dirty = true;
    return this.dir;
  }

  async put(key: string, seg: StoredSegment, description?: Uint8Array): Promise<void> {
    const dir = await this.ensureDir();
    const data = packSegment(seg);
    await writeFile(dir, key + '.seg', data);
    this.sizes.set(key, data.byteLength);
    this.meta.updatedAt = Date.now();
    this.dirty = true;
    if (description && !this.meta.description) { this.meta.description = toB64(description); await this.saveMeta(); }
  }

  async get(key: string): Promise<StoredSegment | null> {
    if (!this.dir || !this.sizes.has(key)) return null;
    try {
      return unpackSegment(await (await (await this.dir.getFileHandle(key + '.seg')).getFile()).arrayBuffer());
    } catch {
      this.sizes.delete(key); // removed meanwhile, or damaged: it gets rendered again
      return null;
    }
  }

  /** Write render.json if anything changed (no-op for a render with nothing saved). */
  async saveMeta(): Promise<void> {
    if (!this.dir || !this.dirty) return;
    this.dirty = false;
    await writeFile(this.dir, 'render.json', JSON.stringify(this.meta));
  }

  /** Mark the metadata changed (counts, stats) so the next saveMeta writes it. */
  touch() { this.dirty = true; }
}

/** A render on this device, for lists. */
export interface SavedRender extends SavedMeta { bytes: number; stored: number }

/** Every render on this device, newest first (sizes from the files). */
export async function listSavedRenders(): Promise<SavedRender[]> {
  const out: SavedRender[] = [];
  if (!savedStorageSupported()) return out;
  const r = await root(false);
  if (!r) return out;
  for await (const [, b] of entries(r)) {
    if (b.kind !== 'directory') continue;
    for await (const [, d] of entries(b as FileSystemDirectoryHandle)) {
      if (d.kind !== 'directory') continue;
      let meta: SavedMeta | null = null;
      let bytes = 0, stored = 0;
      for await (const [name, h] of entries(d as FileSystemDirectoryHandle)) {
        if (h.kind !== 'file') continue;
        const f = await (h as FileSystemFileHandle).getFile();
        if (name === 'render.json') { try { meta = parseMeta(JSON.parse(await f.text())); } catch { /* skip */ } continue; }
        bytes += f.size; stored++;
      }
      if (meta) out.push({ ...meta, bytes, stored });
    }
  }
  return out.sort((a, b) => b.updatedAt - a.updatedAt);
}

/** Delete one render of a book. */
export async function deleteSavedRender(bookId: string, profile: SavedProfile): Promise<void> {
  const r = await root(false);
  const book = r && await child(r, safe(bookId), false);
  if (!r || !book) return;
  await book.removeEntry(profileDir(profile), { recursive: true }).catch((e: DOMException) => { if (e?.name !== 'NotFoundError') throw e; });
  for await (const _ of entries(book)) { void _; return; } // others remain
  await r.removeEntry(safe(bookId), { recursive: true });
}

/** Delete every render of a book (the book was removed from the library). */
export async function deleteSavedBook(bookId: string): Promise<void> {
  if (!savedStorageSupported()) return;
  const r = await root(false);
  await r?.removeEntry(safe(bookId), { recursive: true }).catch((e: DOMException) => { if (e?.name !== 'NotFoundError') throw e; });
}
