/* Saving a book's speech ahead of time: synthesize its segments one after another and store them.
 *
 * It renders forward from a starting word (the reading position), skipping segments already
 * stored, and wraps round to fill any gaps before it. Playback can pull it forward (`want`):
 * when the listener reaches a segment that isn't stored, the renderer jumps there. Pausing
 * keeps everything stored so far. When it stops, `onStopped` lets the app free the model.
 *
 * Only the speech is stored (pauses are added at playback), at one Kokoro speed: the player
 * stretches it to the set pace. Between segments it may rest (`pace`, see pacing.ts) so the
 * device stays usable; a segment playback is waiting for is made without resting.
 * Ported from prototypes/prerender (renderer.ts). */
import { Listeners, type Synthesizer } from '../kokoro/synth';
import { SAMPLE_RATE } from '../kokoro/timing';
import { encode, readWav, type Decoded } from './codec';
import type { SegmentStore } from './store';
import type { KeyedSegment } from './savedSynth';
import type { Pace } from './pacing';

export interface RenderProgress {
  /** Segments with something to say, and how many are stored. */
  total: number;
  done: number;
  /** Words in those segments, and in the stored ones. */
  wordsTotal: number;
  wordsDone: number;
}

export type RenderState = 'idle' | 'loading' | 'rendering' | 'paused' | 'done' | 'error';

export interface RendererDeps {
  /** Read a synthesizer's audio URL as samples (default: fetch + WAV). */
  readAudio?: (url: string) => Promise<Decoded>;
  /** Called whenever rendering stops (paused, done, failed, disposed). */
  onStopped?: () => void;
  /** Timer for elapsed time (default performance.now). */
  now?: () => number;
  /** How long to rest after a segment that took `workMs` to make `audioS` of speech (default: none). */
  pace?: (workMs: number, audioS: number) => Pace;
}

/** How much of a book a render holds (segments that share words share one file). */
export function renderProgress(segments: KeyedSegment[], store: Pick<SegmentStore, 'has'>): RenderProgress {
  let total = 0, done = 0, wordsTotal = 0, wordsDone = 0;
  for (const s of segments) {
    if (s.silent) continue;
    const n = s.e - s.s + 1;
    total++; wordsTotal += n;
    if (store.has(s.key)) { done++; wordsDone += n; }
  }
  return { total, done, wordsTotal, wordsDone };
}

async function fetchWav(url: string): Promise<Decoded> {
  try { return readWav(await (await fetch(url)).arrayBuffer()); } finally { URL.revokeObjectURL(url); }
}

/** Save metadata every this many segments (and whenever rendering stops). */
const SAVE_META_EVERY = 20;

export class Renderer {
  state: RenderState = 'idle';
  error = '';
  /** Index into segments of the one being rendered (-1 = none). */
  current = -1;
  /** Resting between segments (to leave the device to other work). */
  resting = false;
  /** How strained the device seemed after the last segment (0 = fine; see pacing.ts). */
  strain = 0;
  /** This run: when it started rendering (now()), and the words it has stored since. */
  runStart = 0;
  runWords = 0;
  private wake: (() => void) | null = null;
  private cursor = 0;
  private jumped = false;
  private gen = 0;
  private listeners = new Listeners();
  private waiters = new Map<string, (() => void)[]>();
  private sid = 'save-' + Math.random().toString(36).slice(2, 10);
  private sinceMeta = 0;
  private readAudio: (url: string) => Promise<Decoded>;
  private now: () => number;

  constructor(
    readonly segments: KeyedSegment[],
    readonly store: SegmentStore,
    readonly synth: Synthesizer,
    private deps: RendererDeps = {},
  ) {
    this.readAudio = deps.readAudio ?? fetchWav;
    this.now = deps.now ?? (() => performance.now());
    if (this.progress().total && this.complete()) this.state = 'done';
  }

  onChange(fn: () => void) { return this.listeners.add(fn); }
  private emit() { this.listeners.emit(); }

  /** How much of the book is stored. */
  progress(): RenderProgress { return renderProgress(this.segments, this.store); }

  private complete() { return this.nextIndex() < 0; }

  /** Is it working (so a missing segment will come)? */
  active() { return this.state === 'rendering' || this.state === 'loading'; }

  /** Render from the segment holding word `fromWord`; if already running, continue from there. */
  start(fromWord = 0): void {
    this.cursor = Math.max(0, this.segments.findIndex((s) => s.e >= fromWord));
    if (this.active()) { this.jumped = true; return; }
    void this.run();
  }

  pause(): void {
    if (!this.active()) return;
    this.gen++;
    this.state = 'paused';
    this.current = -1;
    this.wake?.();
    this.stopped();
    this.emit();
  }

  /** Playback needs this segment: render it next (if rendering) and resolve once stored or stopped. */
  want(key: string): Promise<void> {
    if (this.store.has(key) || !this.active()) return Promise.resolve();
    const i = this.segments.findIndex((s) => s.key === key);
    if (i >= 0 && i !== this.current) { this.cursor = i; this.jumped = true; }
    this.wake?.(); // someone is listening: no resting
    return new Promise((resolve) => {
      const list = this.waiters.get(key) ?? [];
      list.push(resolve);
      this.waiters.set(key, list);
    });
  }

  private nextIndex(): number {
    const segs = this.segments;
    for (let n = 0; n < segs.length; n++) {
      const i = (this.cursor + n) % segs.length;
      if (!segs[i].silent && !this.store.has(segs[i].key)) return i;
    }
    return -1;
  }

  private stopped() {
    // anyone waiting for a segment that won't come now gets an answer (it isn't stored)
    for (const list of this.waiters.values()) for (const w of list) w();
    this.waiters.clear();
    void this.store.saveMeta().catch((e) => console.warn('Could not save the render’s details:', e));
    this.deps.onStopped?.();
  }

  private async run() {
    const gen = ++this.gen;
    this.error = '';
    this.state = 'loading';
    this.emit();
    try {
      await this.synth.prepare();
      if (gen !== this.gen) return;
      const info = this.synth.info();
      if (info.status !== 'ready') throw new Error(info.error || `the voice is ${info.status}`);
      this.state = 'rendering';
      this.runStart = this.now();
      this.runWords = 0;
      this.emit();
      for (;;) {
        if (gen !== this.gen) return;
        const i = this.nextIndex();
        if (i < 0) break;
        this.current = i;
        this.jumped = false;
        this.emit();
        const work = await this.renderOne(i, gen);
        if (gen !== this.gen) return;
        if (!this.jumped) this.cursor = i + 1; // else playback pulled it elsewhere meanwhile
        const pace = this.deps.pace?.(work.ms, work.audioS);
        if (pace) this.strain = pace.strain;
        if (pace?.restMs && !this.waiters.size && this.nextIndex() >= 0) await this.rest(pace.restMs);
      }
      this.state = 'done';
      this.current = -1;
      this.stopped();
      this.emit();
    } catch (err) {
      if (gen !== this.gen) return;
      this.state = 'error';
      console.error('Recording stopped:', err);
      this.error = String((err as Error)?.message || err);
      this.current = -1;
      this.stopped();
      this.emit();
    }
  }

  /** Wait `ms`, or until playback needs a segment or rendering stops. */
  private rest(ms: number): Promise<void> {
    return new Promise((resolve) => {
      const done = () => {
        clearTimeout(timer);
        if (this.wake === done) {
          this.wake = null;
          this.resting = false;
          this.emit();
        }
        resolve();
      };
      const timer = setTimeout(done, ms);
      this.wake = done;
      this.resting = true;
      this.emit();
    });
  }

  private async renderOne(i: number, gen: number): Promise<{ ms: number; audioS: number }> {
    const seg = this.segments[i];
    const meta = this.store.meta;
    const t0 = this.now();
    const ctl = new AbortController();
    const audio = await this.synth.synth(
      { words: seg.words, voice: meta.voice, speed: meta.ks, gapMs: 0 },
      // prio 1: someone listening live from the same model goes first
      { signal: ctl.signal, prio: 1, sid: this.sid, gen: 1 },
    );
    const wav = await this.readAudio(audio.url);
    if (wav.rate !== SAMPLE_RATE) throw new Error(`the voice made audio at ${wav.rate} Hz, not ${SAMPLE_RATE} Hz`);
    // speech only: the stored audio stops where speech ends; pauses are added at playback
    const pcm = wav.pcm.subarray(0, Math.min(wav.pcm.length, Math.round(audio.speechS * SAMPLE_RATE)));
    const enc = await encode(pcm, meta.format);
    // a segment finished while pausing is still kept
    await this.store.put(seg.key, { words: seg.words.length, starts: audio.starts, speechS: audio.speechS, samples: pcm.length, packets: enc.packets }, enc.description);
    const ms = this.now() - t0;
    this.runWords += seg.e - seg.s + 1;
    const prev = meta.stats ?? { audioS: 0, renderMs: 0, words: 0 };
    meta.stats = { audioS: prev.audioS + audio.speechS, renderMs: prev.renderMs + ms, words: prev.words + (seg.e - seg.s + 1) };
    const p = this.progress();
    meta.words = p.wordsTotal;
    meta.segments = p.total;
    (this.store as SegmentStore & { touch?(): void }).touch?.();
    if (++this.sinceMeta >= SAVE_META_EVERY) { this.sinceMeta = 0; void this.store.saveMeta().catch(() => {}); }
    for (const w of this.waiters.get(seg.key) ?? []) w();
    this.waiters.delete(seg.key);
    if (gen === this.gen) this.emit();
    return { ms, audioS: audio.speechS };
  }

  /** Stop for good (the book or the render's voice changed). */
  dispose() {
    this.gen++;
    this.wake?.();
    if (this.active()) { this.state = 'paused'; this.current = -1; this.stopped(); }
    this.listeners = new Listeners();
  }
}
