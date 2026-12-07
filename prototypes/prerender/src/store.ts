/* Pre-rendered audio on this device, in the origin private file system (OPFS):
 *
 *   prerender/<bookId>/<voice>_<ks>_<format>/
 *     render.json        what this render is (book title, voice, speed, format, Opus description)
 *     <key>.seg          one segment: header + audio
 *
 * A segment's key is a hash of its own spoken words, so an edit to the reading plan (a
 * clean-up mark accepted) only orphans the segments it touches; the rest stay valid.
 * The pauses between segments aren't stored: they're added at playback, so changing
 * smart pauses or the pause scale keeps the render valid too. */
import type { Format } from './codec';

export interface RenderProfile { voice: string; ks: number; format: Format }

export interface RenderMeta extends RenderProfile {
  bookId: string;
  title: string;
  words: number;
  segments: number;
  createdAt: number;
  /** Opus decoder description (base64), set with the first segment. */
  description?: string;
  /** Rendering stats so far, for the extrapolation readout. */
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

const MAGIC = 0x31475352; // 'RSG1'

export const profileDir = (p: RenderProfile) => `${p.voice}_${p.ks.toFixed(2)}_${p.format}`;

/** cyrb53: a fast 53-bit string hash (keys only need to tell segments apart). */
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

export function opfsSupported(): boolean {
  return typeof navigator !== 'undefined' && !!navigator.storage?.getDirectory &&
    typeof (globalThis as { FileSystemFileHandle?: { prototype: object } }).FileSystemFileHandle?.prototype === 'object' &&
    'createWritable' in FileSystemFileHandle.prototype;
}

async function root(): Promise<FileSystemDirectoryHandle> {
  return (await navigator.storage.getDirectory()).getDirectoryHandle('prerender', { create: true });
}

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
  if (v.getUint32(0, true) !== MAGIC) throw new Error('not a stored segment');
  const hl = v.getUint32(4, true);
  const h = JSON.parse(new TextDecoder().decode(new Uint8Array(buf, 8, hl))) as { w: number; st: number[]; sp: number; n: number; p: number[] };
  const packets: Uint8Array[] = [];
  let o = 8 + hl;
  for (const len of h.p) { packets.push(new Uint8Array(buf, o, len)); o += len; }
  return { words: h.w, starts: h.st.map((t) => t / 1000), speechS: h.sp / 1000, samples: h.n, packets };
}

const toB64 = (u: Uint8Array) => btoa(String.fromCharCode(...u));
const fromB64 = (s: string) => Uint8Array.from(atob(s), (c) => c.charCodeAt(0));

/** One render of one book: the segments stored so far. */
export class RenderStore {
  /** Stored segment keys → file size. */
  readonly sizes = new Map<string, number>();
  private constructor(private dir: FileSystemDirectoryHandle, public meta: RenderMeta) {}

  static async open(bookId: string, title: string, profile: RenderProfile, words: number, segments: number): Promise<RenderStore> {
    const book = await (await root()).getDirectoryHandle(bookId, { create: true });
    const dir = await book.getDirectoryHandle(profileDir(profile), { create: true });
    let meta: RenderMeta | null = null;
    try { meta = JSON.parse(await (await (await dir.getFileHandle('render.json')).getFile()).text()); } catch { /* new */ }
    meta = { createdAt: Date.now(), ...meta, ...profile, bookId, title, words, segments };
    const s = new RenderStore(dir, meta);
    for await (const [name, h] of (dir as unknown as { entries(): AsyncIterable<[string, FileSystemHandle]> }).entries()) {
      if (!name.endsWith('.seg') || h.kind !== 'file') continue;
      s.sizes.set(name.slice(0, -4), (await (h as FileSystemFileHandle).getFile()).size);
    }
    await s.saveMeta();
    return s;
  }

  get description(): Uint8Array | undefined { return this.meta.description ? fromB64(this.meta.description) : undefined; }

  has(key: string) { return this.sizes.has(key); }
  bytes() { let b = 0; for (const n of this.sizes.values()) b += n; return b; }

  async put(key: string, seg: StoredSegment, description?: Uint8Array): Promise<void> {
    const data = packSegment(seg);
    const fh = await this.dir.getFileHandle(key + '.seg', { create: true });
    const w = await fh.createWritable();
    await w.write(data as unknown as ArrayBuffer);
    await w.close();
    this.sizes.set(key, data.byteLength);
    if (description && !this.meta.description) { this.meta.description = toB64(description); await this.saveMeta(); }
  }

  async get(key: string): Promise<StoredSegment | null> {
    if (!this.sizes.has(key)) return null;
    try {
      return unpackSegment(await (await (await this.dir.getFileHandle(key + '.seg')).getFile()).arrayBuffer());
    } catch {
      this.sizes.delete(key);
      return null;
    }
  }

  async saveMeta(): Promise<void> {
    const w = await (await this.dir.getFileHandle('render.json', { create: true })).createWritable();
    await w.write(JSON.stringify(this.meta));
    await w.close();
  }
}

/** Every render on this device, for the list (size from the files). */
export async function listRenders(): Promise<(RenderMeta & { bytes: number; stored: number })[]> {
  const out: (RenderMeta & { bytes: number; stored: number })[] = [];
  if (!opfsSupported()) return out;
  const r = await root();
  for await (const [bookId, b] of (r as unknown as { entries(): AsyncIterable<[string, FileSystemHandle]> }).entries()) {
    if (b.kind !== 'directory') continue;
    for await (const [, d] of (b as unknown as { entries(): AsyncIterable<[string, FileSystemHandle]> }).entries()) {
      if (d.kind !== 'directory') continue;
      let meta: RenderMeta | null = null;
      let bytes = 0, stored = 0;
      for await (const [name, h] of (d as unknown as { entries(): AsyncIterable<[string, FileSystemHandle]> }).entries()) {
        if (h.kind !== 'file') continue;
        const f = await (h as FileSystemFileHandle).getFile();
        if (name === 'render.json') { try { meta = JSON.parse(await f.text()); } catch { /* skip */ } continue; }
        bytes += f.size; stored++;
      }
      if (meta) out.push({ ...meta, bookId, bytes, stored });
    }
  }
  return out.sort((a, b) => b.createdAt - a.createdAt);
}

export async function deleteRender(bookId: string, profile: RenderProfile): Promise<void> {
  const r = await root();
  const book = await r.getDirectoryHandle(bookId);
  await book.removeEntry(profileDir(profile), { recursive: true });
  let empty = true;
  for await (const _ of (book as unknown as { keys(): AsyncIterable<string> }).keys()) { void _; empty = false; break; }
  if (empty) await r.removeEntry(bookId, { recursive: true });
}
