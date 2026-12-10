/* Rendering a recording's missing segments as fast as the GPU allows.
 *
 * `jobs` segments are synthesized at once (one model pass each; the GPU is far from busy with
 * one), in reading order. Encoding (Chrome) and the upload run behind synthesis, so the model
 * never waits on the network; at most MAX_BEHIND finished segments wait to be stored.
 *
 * Each segment is made as the app's Renderer makes it (packages/voice/src/saved/renderer.ts,
 * renderOne): speed = the recording's Kokoro speed, no gap; the audio as 16-bit samples, cut
 * where speech ends; the same stats and totals in the recording's details. */
import type { KokoroCore } from '@reader/voice/src/kokoro/core';
import { SAMPLE_RATE } from '@reader/voice/src/kokoro/timing';
import type { RemoteSegmentStore } from '@reader/voice/src/saved/remote';
import { toInt16, type ChromeHost } from './chrome/host';
import type { PageSegment } from './chrome/page';

const SAVE_META_EVERY = 20;
const MAX_BEHIND = 8;
const TRIES = 2;

export interface Progress {
  /** Segments and words rendered this run, of those to do. */
  done: number; todo: number;
  wordsDone: number; wordsTodo: number;
  /** Speech made this run (s) and time spent (ms). */
  audioS: number; elapsedMs: number;
  failed: number;
}

export interface PipelineOptions {
  core: KokoroCore;
  host: ChromeHost;
  store: RemoteSegmentStore;
  /** Every segment of the book with something to say (for the recording's totals). */
  all: PageSegment[];
  jobs: number;
  /** Start at the segment holding this word, wrapping round to the start. */
  fromWord?: number;
  /** Render at most this many segments. */
  limit?: number;
  signal?: AbortSignal;
  onProgress?: (p: Progress) => void;
  onError?: (seg: PageSegment, e: Error) => void;
}

/** Segments still to render: not stored, each key once, from `fromWord` on, then the rest. */
export function todoList(all: PageSegment[], has: (key: string) => boolean, fromWord = 0): PageSegment[] {
  const start = Math.max(0, all.findIndex((s) => s.e >= fromWord));
  const seen = new Set<string>();
  const out: PageSegment[] = [];
  for (const s of [...all.slice(start), ...all.slice(0, start)]) {
    if (has(s.key) || seen.has(s.key)) continue;
    seen.add(s.key);
    out.push(s);
  }
  return out;
}

export async function renderRecording(o: PipelineOptions): Promise<Progress> {
  const { core, host, store, signal } = o;
  const meta = store.meta;
  const todo = todoList(o.all, (k) => store.has(k), o.fromWord).slice(0, o.limit ?? Infinity);
  const p: Progress = { done: 0, todo: todo.length, wordsDone: 0, wordsTodo: todo.reduce((n, s) => n + s.e - s.s + 1, 0), audioS: 0, elapsedMs: 0, failed: 0 };
  const t0 = performance.now();
  const totals = () => {
    // renderProgress(): every segment with something to say, shared keys counted each time
    meta.words = o.all.reduce((n, s) => n + s.e - s.s + 1, 0);
    meta.segments = o.all.length;
  };
  totals();
  store.touch();
  await store.saveMeta();

  let next = 0;
  let sinceMeta = 0;
  const behind = new Set<Promise<void>>();
  let storeError: Error | null = null;

  async function finish(seg: PageSegment, r: { audio: Float32Array; starts: number[]; speechS: number }, startedAt: number) {
    // renderer.ts: speech only, the stored audio stops where speech ends
    const pcm = r.audio.subarray(0, Math.min(r.audio.length, Math.round(r.speechS * SAMPLE_RATE)));
    const enc = await host.encode(toInt16(pcm), meta.format);
    await store.put(seg.key, { words: seg.words.length, starts: r.starts, speechS: r.speechS, samples: pcm.length, packets: enc.packets }, enc.description);
    const n = seg.e - seg.s + 1;
    const prev = meta.stats ?? { audioS: 0, renderMs: 0, words: 0 };
    meta.stats = { audioS: prev.audioS + r.speechS, renderMs: prev.renderMs + (performance.now() - startedAt), words: prev.words + n };
    totals();
    store.touch();
    if (++sinceMeta >= SAVE_META_EVERY) { sinceMeta = 0; await store.saveMeta(); }
    p.done++; p.wordsDone += n; p.audioS += r.speechS;
    p.elapsedMs = performance.now() - t0;
    o.onProgress?.({ ...p });
  }

  async function worker() {
    while (!signal?.aborted && !storeError) {
      const i = next++;
      if (i >= todo.length) return;
      const seg = todo[i];
      const startedAt = performance.now();
      let result: Awaited<ReturnType<KokoroCore['synth']>> | null = null;
      for (let t = 1; t <= TRIES && !result; t++) {
        try { result = await core.synth(seg.words, meta.voice, meta.ks, 0); } catch (e) {
          if (t === TRIES) { p.failed++; o.onError?.(seg, e as Error); }
        }
      }
      if (!result) continue;
      while (behind.size >= MAX_BEHIND) await Promise.race(behind);
      const job: Promise<void> = finish(seg, result, startedAt)
        .catch((e: Error) => {
          // a failed upload means the server is gone or refusing: stop rather than render for nothing
          storeError ??= e;
        })
        .finally(() => behind.delete(job));
      behind.add(job);
    }
  }

  try {
    await Promise.all(Array.from({ length: Math.max(1, o.jobs) }, worker));
    await Promise.all(behind);
  } finally {
    p.elapsedMs = performance.now() - t0;
    await store.saveMeta().catch(() => {});
  }
  if (storeError) throw storeError;
  return p;
}
