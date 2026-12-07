/* A Synthesizer that plays pre-rendered audio (the plan's `kokoro-cached` engine).
 *
 * The player (this prototype's copy of KokoroVoice, ./kokoroVoice.ts) asks for each segment by its words; this looks
 * the segment up by the same content key, decodes it, adds the pause it asked for, and
 * hands back a WAV with the stored word timings. The audio says it was made at the
 * render's Kokoro speed (fixedKs), so the player reaches the set pace by stretching it.
 *
 * A segment that isn't stored yet: if the renderer is working, it is pulled forward and
 * this waits for it; else, if allowed, the live voice makes it (which loads the model);
 * else it fails, and the player passes over it. */
import { encodeWav, Listeners, silentWav, StaleError, type SynthInfo, type SynthOptions, type SynthRequest, type Synthesizer } from '@reader/voice';
import { decode } from './codec';
import type { FixedAudio } from './kokoroVoice';
import type { Renderer } from './renderer';
import type { Segment } from './book';
import { segmentKey, type RenderStore } from './store';

export interface StoredStats { hits: number; waits: number; live: number; misses: number; decodeMs: number }

export class StoredSynth implements Synthesizer {
  readonly id = 'kokoro-cached';
  readonly label = 'Pre-rendered audio';
  private listeners = new Listeners();
  stats: StoredStats = { hits: 0, waits: 0, live: 0, misses: 0, decodeMs: 0 };
  /** Make missing segments with the live voice (loads the model). */
  liveFallback = false;
  /** Segments answered with a placeholder silence because they weren't rendered. */
  readonly missing = new Set<string>();

  constructor(private store: RenderStore, private segments: Segment[], private renderer: () => Renderer | null, private live: Synthesizer) {}

  /** The stored segment a request reads from, and from which of its words. A request is a
   *  whole segment, or (after a seek into the middle of a sentence) the end of one. */
  private resolve(words: string[]): { key: string; from: number } {
    const key = segmentKey(words);
    if (this.store.has(key)) return { key, from: 0 };
    const n = words.length;
    for (const g of this.segments) {
      if (g.key === key) return { key, from: 0 };
      const L = g.words.length;
      if (L <= n || g.words[L - 1] !== words[n - 1] || g.words[L - n] !== words[0]) continue;
      if (segmentKey(g.words.slice(L - n)) === key) return { key: g.key, from: L - n };
    }
    return { key, from: 0 };
  }

  info(): SynthInfo {
    // rtf: decoding runs at hundreds × realtime; reporting it high keeps the player from
    // splitting the first segment (fast start), which would change its words and key.
    return { status: 'ready', voices: [this.store.meta.voice], defaultVoice: this.store.meta.voice, device: 'stored on this device', rtf: 100 };
  }
  onInfo(fn: () => void) { return this.listeners.add(fn); }
  async prepare() { /* nothing to load */ }

  async synth(req: SynthRequest, opts: SynthOptions): Promise<FixedAudio> {
    const t0 = performance.now();
    const ks = this.store.meta.ks;
    // the player asked for the pause in ms of audio at its requested speed; at ks it is:
    const gapS = (req.gapMs * req.speed) / ks / 1000;
    const { key, from } = this.resolve(req.words);
    if (!this.store.has(key)) {
      const r = this.renderer();
      if (r?.active()) {
        this.stats.waits++;
        await Promise.race([r.want(key), new Promise((_, rej) => opts.signal.addEventListener('abort', () => rej(new StaleError()), { once: true }))]);
      }
      if (this.store.has(key)) { /* rendered meanwhile */ } else if (this.liveFallback) {
        this.stats.live++;
        this.listeners.emit();
        const a = await this.live.synth({ ...req, speed: ks, gapMs: gapS * 1000 }, opts);
        return { ...a, fixedKs: ks };
      } else {
        // The end of what's rendered (not an engine failure). The player may only be buffering
        // ahead, so answer with a short silence; the page stops when playback reaches it.
        this.stats.misses++;
        this.missing.add(key);
        this.listeners.emit();
        return {
          url: URL.createObjectURL(silentWav(0.25)), starts: req.words.map(() => 0), speechS: 0, audioS: 0.25,
          synthMs: 0, exact: true, fixedKs: ks,
        };
      }
    }
    const seg = await this.store.get(key);
    if (!seg) throw new Error('stored segment unreadable');
    const out = await decode(seg.packets, seg.samples, this.store.meta.format, this.store.description);
    // from a word inside the segment: cut the audio there and shift the timings
    const cutS = from ? seg.starts[from] ?? 0 : 0;
    const cut = Math.round(cutS * out.rate);
    const speech = Math.max(0, out.pcm.length - cut);
    const pcm = new Float32Array(speech + Math.round(gapS * out.rate));
    pcm.set(out.pcm.subarray(cut));
    const url = URL.createObjectURL(new Blob([encodeWav(pcm, out.rate)], { type: 'audio/wav' }));
    const ms = performance.now() - t0;
    this.stats.hits++;
    this.stats.decodeMs += ms;
    this.listeners.emit();
    return {
      url, starts: seg.starts.slice(from).map((t) => Math.max(0, t - cutS)), speechS: Math.max(0, seg.speechS - cutS),
      audioS: pcm.length / out.rate, synthMs: ms, exact: true, cached: true, fixedKs: ks,
    };
  }
}
