/* Saved speech (recordings): the segment format and the store interface.
 *
 * A recording is one book read by one voice at one Kokoro speed, in one format. It holds its
 * details (SavedMeta: title, voice, speed, format, Opus description) and one segment per
 * stretch of speech: header + audio (packSegment). The app keeps recordings on the reader
 * server (remote.ts); tests use MemorySegmentStore.
 *
 * A segment's key is a hash of its own spoken words, so an edit to the reading plan (a
 * clean-up mark accepted) only orphans the segments it touches; the rest stay valid.
 * The pauses between segments aren't stored: they're added at playback, so changing
 * smart pauses or the pause scale keeps the recording valid too. */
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

/** Where one recording's segments live: the reader server in the app, memory in tests. */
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

export const toB64 = (u: Uint8Array) => btoa(String.fromCharCode(...u));
export const fromB64 = (s: string) => Uint8Array.from(atob(s), (c) => c.charCodeAt(0));

export function newMeta(bookId: string, title: string, profile: SavedProfile): SavedMeta {
  const now = Date.now();
  return { ...profile, ks: normalizeKs(profile.ks), bookId, title, words: 0, segments: 0, createdAt: now, updatedAt: now };
}

export function parseMeta(raw: unknown): SavedMeta | null {
  const m = raw as Partial<SavedMeta> | null;
  if (!m || typeof m !== 'object' || typeof m.voice !== 'string' || typeof m.ks !== 'number' || typeof m.format !== 'string' || typeof m.bookId !== 'string') return null;
  return { title: '', words: 0, segments: 0, createdAt: 0, updatedAt: 0, ...m } as SavedMeta;
}

/* ------------------------------------------------------------ in memory */
/** A recording held in memory (tests). */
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
