/* Render ahead: synthesize a book's segments one after another and store them.
 *
 * It renders forward from a starting segment (the reading position), skipping segments
 * already stored, and wraps round to fill any gaps before it. The listener can pull it
 * forward (`want`): when playback reaches a segment that isn't stored, the renderer jumps
 * there. Pause and resume keep everything stored so far. When it stops, the model is
 * unloaded at once (about 2 GB back), unless asked not to.
 *
 * Stats are kept separately for time with the tab visible and hidden, to see whether
 * Chrome slows WebGPU work in background tabs. */
import { Listeners, type Synthesizer } from '@reader/voice';
import { encode, wavToFloat, type Format } from './codec';
import type { LoadedBook } from './book';
import type { RenderStore } from './store';

export interface RenderStats {
  /** Segments to render (not silent) and stored. */
  total: number;
  done: number;
  /** Words in the stored segments. */
  wordsDone: number;
  wordsTotal: number;
  /** In this session: audio made, time spent rendering, bytes written. */
  audioS: number;
  renderMs: number;
  bytes: number;
  /** Visible / hidden split of this session's audio and time. */
  visible: { audioS: number; ms: number };
  hidden: { audioS: number; ms: number };
  /** Of renderMs: time in synthesis, and in encoding + writing. */
  synthMs: number;
  encodeMs: number;
  segmentsThisRun: number;
}

export type RenderState = 'idle' | 'loading' | 'rendering' | 'paused' | 'done' | 'error';

export class Renderer {
  state: RenderState = 'idle';
  error = '';
  stats: RenderStats;
  /** Index into book.segments of the segment being rendered (-1 = none). */
  current = -1;
  private cursor = 0;
  private jumped = false;
  private gen = 0;
  private listeners = new Listeners();
  private waiters = new Map<string, (() => void)[]>();
  private sid = Math.random().toString(36).slice(2, 10);
  unloadWhenStopped = true;
  /** What the segment being rendered is waiting on (diagnostics). */
  phase = '';

  constructor(readonly book: LoadedBook, readonly store: RenderStore, readonly synth: Synthesizer, readonly format: Format) {
    let total = 0, done = 0, wordsDone = 0, wordsTotal = 0;
    for (const s of book.segments) {
      if (s.silent) continue;
      total++;
      const n = s.e - s.s + 1;
      wordsTotal += n;
      if (store.has(s.key)) { done++; wordsDone += n; }
    }
    this.stats = {
      total, done, wordsDone, wordsTotal, audioS: 0, renderMs: 0, bytes: 0,
      visible: { audioS: 0, ms: 0 }, hidden: { audioS: 0, ms: 0 }, synthMs: 0, encodeMs: 0, segmentsThisRun: 0,
    };
    if (total && done >= total) this.state = 'done';
  }

  onChange(fn: () => void) { return this.listeners.add(fn); }
  private emit() { this.listeners.emit(); }

  /** Render from the segment holding word `fromWord`. */
  start(fromWord = 0): void {
    this.cursor = Math.max(0, this.book.segments.findIndex((s) => s.e >= fromWord));
    if (this.state === 'rendering' || this.state === 'loading') return;
    void this.run();
  }

  pause(): void {
    if (this.state !== 'rendering' && this.state !== 'loading') return;
    this.gen++;
    this.state = 'paused';
    this.current = -1;
    this.stopped();
    this.emit();
  }

  /** Playback needs this segment: render it next (if rendering) and resolve once stored. */
  want(key: string): Promise<void> {
    if (this.store.has(key)) return Promise.resolve();
    const i = this.book.segments.findIndex((s) => s.key === key);
    if (i >= 0 && i !== this.current) { this.cursor = i; this.jumped = true; }
    return new Promise((resolve) => {
      const list = this.waiters.get(key) ?? [];
      list.push(resolve);
      this.waiters.set(key, list);
    });
  }

  /** Is it working (so a missing segment will come)? */
  active() { return this.state === 'rendering' || this.state === 'loading'; }

  private nextIndex(): number {
    const segs = this.book.segments;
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
    void this.store.saveMeta();
    if (this.unloadWhenStopped) this.synth.unload?.();
  }

  private async run() {
    const gen = ++this.gen;
    this.error = '';
    this.stats.segmentsThisRun = 0;
    this.state = 'loading';
    this.emit();
    try {
      await this.synth.prepare();
      if (gen !== this.gen) return;
      const st = this.synth.info().status;
      if (st !== 'ready') throw new Error(this.synth.info().error || `the voice is ${st}`);
      this.state = 'rendering';
      this.emit();
      for (;;) {
        if (gen !== this.gen) return;
        const i = this.nextIndex();
        if (i < 0) break;
        this.current = i;
        this.emit();
        this.jumped = false;
        await this.renderOne(i, gen);
        if (!this.jumped) this.cursor = i + 1; // playback pulled it elsewhere meanwhile
      }
      this.state = 'done';
      this.current = -1;
      // segments with the same words share one file, so count by the book
      this.stats.done = this.stats.total;
      this.stats.wordsDone = this.stats.wordsTotal;
      this.stopped();
      this.emit();
    } catch (err) {
      if (gen !== this.gen) return;
      this.state = 'error';
      this.error = String((err as Error)?.message || err);
      this.current = -1;
      this.stopped();
      this.emit();
    }
  }

  private async renderOne(i: number, _gen: number) {
    void _gen;
    const seg = this.book.segments[i];
    const t0 = performance.now();
    const hiddenAtStart = document.hidden;
    const ctl = new AbortController();
    this.phase = 'synth';
    const audio = await this.synth.synth(
      { words: seg.words, voice: this.store.meta.voice, speed: this.store.meta.ks, gapMs: 0 },
      { signal: ctl.signal, prio: 0, sid: this.sid, gen: 1 },
    );
    const t1 = performance.now();
    this.phase = 'read';
    let wav: ArrayBuffer;
    try { wav = await (await fetch(audio.url)).arrayBuffer(); } finally { URL.revokeObjectURL(audio.url); }
    const rate = new DataView(wav).getUint32(24, true);
    if (rate !== 24000) throw new Error(`unexpected sample rate ${rate}`);
    // speech only: the stored audio stops where speech ends; pauses are added at playback
    const pcm = wavToFloat(wav).subarray(0, Math.round(audio.speechS * 24000));
    this.phase = 'encode';
    const enc = await encode(pcm, this.format);
    this.phase = 'write';
    // a segment finished while pausing is still kept
    await this.store.put(seg.key, { words: seg.words.length, starts: audio.starts, speechS: audio.speechS, samples: pcm.length, packets: enc.packets }, enc.description);
    this.phase = '';
    const t2 = performance.now();
    const st = this.stats;
    const ms = t2 - t0;
    st.done++;
    st.wordsDone += seg.e - seg.s + 1;
    st.audioS += audio.speechS;
    st.renderMs += ms;
    st.synthMs += t1 - t0;
    st.encodeMs += t2 - t1;
    st.bytes += this.store.sizes.get(seg.key) ?? 0;
    st.segmentsThisRun++;
    const part = hiddenAtStart || document.hidden ? st.hidden : st.visible;
    part.audioS += audio.speechS;
    part.ms += ms;
    const m = this.store.meta;
    const prev = m.stats ?? { audioS: 0, renderMs: 0, words: 0 };
    m.stats = { audioS: prev.audioS + audio.speechS, renderMs: prev.renderMs + ms, words: prev.words + (seg.e - seg.s + 1) };
    if (st.segmentsThisRun % 20 === 0) void this.store.saveMeta();
    for (const w of this.waiters.get(seg.key) ?? []) w();
    this.waiters.delete(seg.key);
    this.emit();
  }

  dispose() {
    this.gen++;
    if (this.state === 'rendering' || this.state === 'loading') { this.state = 'paused'; this.stopped(); }
    void this.store.saveMeta();
    this.listeners = new Listeners();
  }
}
