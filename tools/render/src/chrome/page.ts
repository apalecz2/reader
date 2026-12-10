/* Runs inside headless Chrome, with the app's own code, so what the renderer makes is what the
 * browser would make:
 *   - book → segments: loadFile, the clean-up's reading plan and the voice's segments and keys,
 *     as the reader builds them (Chrome's DOMParser and canvas, so PDFs split words the same way);
 *   - Opus: the app's encoder and decoder (WebCodecs).
 * Bundled by host.ts; pdf.js and the document file are served by the host's routes. */
import { buildPlan, configurePdf, loadFile, SkipMap, spokenAt, type SkipMapJSON } from '@reader/core';
import { voiceSegments } from '@reader/voice/src/kokoro/segments';
import { decode, encode, type SavedFormat } from '@reader/voice/src/saved/codec';
import { keySegments } from '@reader/voice/src/saved/savedSynth';

configurePdf(async () => {
  const url = '/pdfjs/pdf.min.mjs';
  const lib = await import(/* @vite-ignore */ url);
  lib.GlobalWorkerOptions.workerSrc = '/pdfjs/pdf.worker.min.mjs';
  return lib;
});

export interface PageSegment { s: number; e: number; words: string[]; key: string }
export interface PageBook {
  title: string;
  kind: string;
  /** Words in the parsed book (checked against what the library recorded). */
  words: number;
  /** Clean-up marks that no longer match the text, and how many there are. */
  lost: number;
  marks: number;
  /** Segments with something to say, in reading order. */
  segments: PageSegment[];
}

/** The document (served at /doc) as the reader opens it, cut into the voice's keyed segments. */
async function bookSegments(name: string, docId: string, cleanupMap: SkipMapJSON | null): Promise<PageBook> {
  const r = await fetch('/doc');
  if (!r.ok) throw new Error(`document: HTTP ${r.status}`);
  const blob = await r.blob();
  const book = await loadFile(new File([blob], name, { type: blob.type }));
  let lost = 0, marks = 0;
  let source: { words: string[]; flags: Uint8Array | number[]; spoken?: (k: number) => string } = { words: book.words, flags: book.flags };
  if (cleanupMap) {
    // apps/web/src/state/clean.ts: load() and recomputePlan(); recording always applies the plan
    const map = new SkipMap(book, docId);
    const res = map.load(cleanupMap);
    lost = res.lost; marks = res.total;
    const plan = buildPlan(book, map.spoken());
    if ((plan.skippedCount || plan.say.size) && plan.words === book.words) {
      source = { words: book.words, flags: plan.flags, spoken: (k) => spokenAt(plan, k) }; // player.ts voiceSource()
    }
  }
  const segments = keySegments(voiceSegments(source as never))
    .filter((s) => !s.silent)
    .map(({ s, e, words, key }) => ({ s, e, words, key }));
  return { title: book.title, kind: book.kind, words: book.words.length, lost, marks, segments };
}

const fromB64 = (s: string) => Uint8Array.from(atob(s), (c) => c.charCodeAt(0));
function toB64(u: Uint8Array): string {
  let s = '';
  for (let i = 0; i < u.length; i += 0x8000) s += String.fromCharCode(...u.subarray(i, i + 0x8000));
  return btoa(s);
}

/** 16-bit samples in (as the browser reads its worker's WAV: int16 / 32768), Opus packets out. */
async function encodeB64(int16: string, format: SavedFormat) {
  const b = fromB64(int16);
  const v = new Int16Array(b.buffer, b.byteOffset, b.byteLength >> 1);
  const pcm = new Float32Array(v.length);
  for (let i = 0; i < v.length; i++) pcm[i] = v[i] / 32768;
  const e = await encode(pcm, format);
  return { packets: e.packets.map(toB64), samples: e.samples, description: e.description ? toB64(e.description) : null };
}

/** For checks: decode packets the way the player does, back to float samples (base64). */
async function decodeB64(packets: string[], samples: number, format: SavedFormat, description: string | null) {
  const d = await decode(packets.map(fromB64), samples, format, description ? fromB64(description) : undefined);
  return { pcm: toB64(new Uint8Array(d.pcm.buffer, d.pcm.byteOffset, d.pcm.byteLength)), rate: d.rate };
}

(globalThis as unknown as { renderPage: unknown }).renderPage = { bookSegments, encode: encodeB64, decode: decodeB64 };
