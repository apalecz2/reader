/* A Synthesizer that plays saved speech (the roadmap's `kokoro-cached` engine).
 *
 * The scheduler (KokoroVoice) asks for each segment by its words; this looks the segment up
 * by the same content key, decodes it, adds the pause it asked for, and hands back a WAV with
 * the stored word timings. The audio says which Kokoro speed it was made at (fixedKs), so the
 * scheduler reaches the set pace by stretching it.
 *
 * A segment that isn't saved: if the book is being saved, it is pulled forward and this waits
 * for it; else the live voice makes it (at the saved speed, so it plays the same way); with no
 * live voice, a placeholder that stops playback there (SynthAudio.unavailable).
 *
 * Ported from prototypes/prerender (storedSynth.ts). */
import { DEFAULT_KOKORO_VOICE } from '../clarity';
import { encodeWav, Listeners, silentWav, StaleError, type SynthAudio, type SynthInfo, type SynthOptions, type SynthRequest, type Synthesizer } from '../kokoro/synth';
import type { VoiceSegment } from '../kokoro/segments';
import { decode } from './codec';
import type { Renderer } from './renderer';
import { segmentKey, type SegmentStore } from './store';

/** A segment with its storage key. */
export interface KeyedSegment extends VoiceSegment { key: string }

export const keySegments = (segments: VoiceSegment[]): KeyedSegment[] => segments.map((s) => ({ ...s, key: segmentKey(s.words) }));

/** What the saved voice plays from now: one book's render, its segments, and the renderer saving it (if any). */
export interface SavedBinding {
  store: SegmentStore;
  segments: KeyedSegment[];
  renderer?: () => Renderer | null;
}

export interface SavedStats { hits: number; waits: number; live: number; missing: number; decodeMs: number }

export interface SavedSynthOptions {
  /** The live voice for parts not saved (null = none: playback stops there). */
  live: () => Synthesizer | null;
  /** Voices offered (the Kokoro voices; saved speech exists per voice). */
  voices: string[];
  /** Reason given when playback reaches a part that isn't saved and nothing can make it. */
  missingMessage?: string;
}

export class SavedSynth implements Synthesizer {
  readonly id = 'kokoro-saved';
  readonly label = 'Natural voice · saved on this device';
  private listeners = new Listeners();
  private binding: SavedBinding | null = null;
  stats: SavedStats = { hits: 0, waits: 0, live: 0, missing: 0, decodeMs: 0 };

  constructor(private opts: SavedSynthOptions) {}

  /** Play from this render from now on (null = none). */
  attach(binding: SavedBinding | null) {
    this.binding = binding;
    this.listeners.emit();
  }

  bound(): SavedBinding | null { return this.binding; }

  /** The stored segment a request reads from, and from which of its words. A request is a whole
   *  segment, or (after a seek into the middle of a sentence) the end of one. */
  resolve(words: string[]): { key: string; from: number } {
    const key = segmentKey(words);
    const b = this.binding;
    if (!b || b.store.has(key)) return { key, from: 0 };
    const n = words.length;
    for (const g of b.segments) {
      if (g.key === key) return { key, from: 0 };
      const L = g.words.length;
      if (L <= n || g.words[L - 1] !== words[n - 1] || g.words[L - n] !== words[0]) continue;
      if (segmentKey(g.words.slice(L - n)) === key) return { key: g.key, from: L - n };
    }
    return { key, from: 0 };
  }

  info(): SynthInfo {
    const b = this.binding;
    const voice = b?.store.meta.voice ?? DEFAULT_KOKORO_VOICE;
    // rtf: decoding runs at hundreds × realtime. Reporting it high also keeps the scheduler from
    // splitting the first sentence after play (fast start), which would change its words and key.
    return b
      ? { status: 'ready', voices: this.opts.voices.includes(voice) ? this.opts.voices : [...this.opts.voices, voice], defaultVoice: voice, device: 'saved on this device', rtf: 100 }
      : { status: 'unavailable', voices: this.opts.voices, defaultVoice: voice, device: '', rtf: 0, error: 'Nothing is saved for this book.' };
  }

  onInfo(fn: () => void) { return this.listeners.add(fn); }
  async prepare() { /* nothing to load */ }

  async synth(req: SynthRequest, opts: SynthOptions): Promise<SynthAudio> {
    const t0 = performance.now();
    const b = this.binding;
    if (!b) throw new Error('Nothing is saved for this book.');
    const { store } = b;
    const ks = store.meta.ks;
    // the scheduler asked for the pause in ms of audio at its requested speed; at ks it is:
    const gapS = (req.gapMs * req.speed) / ks / 1000;
    const sameVoice = req.voice === store.meta.voice;
    const { key, from } = sameVoice ? this.resolve(req.words) : { key: '', from: 0 };

    if (!sameVoice || !store.has(key)) {
      const r = sameVoice ? b.renderer?.() : null;
      if (r?.active()) {
        this.stats.waits++;
        await abortable(r.want(key), opts.signal);
      }
      if (!sameVoice || !store.has(key)) return this.fallback(req, opts, ks, gapS);
    }

    const seg = await store.get(key);
    if (!seg) return this.fallback(req, opts, ks, gapS); // removed or damaged meanwhile
    if (opts.signal.aborted) throw new StaleError();
    const out = await decode(seg.packets, seg.samples, store.meta.format, store.description);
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
    return {
      url, starts: seg.starts.slice(from).map((t) => Math.max(0, t - cutS)), speechS: Math.max(0, seg.speechS - cutS),
      audioS: pcm.length / out.rate, synthMs: ms, exact: true, cached: true, fixedKs: ks,
    };
  }

  /** Not saved: the live voice at the saved speed, or a placeholder that stops playback there. */
  private async fallback(req: SynthRequest, opts: SynthOptions, ks: number, gapS: number): Promise<SynthAudio> {
    const live = this.opts.live();
    if (live) {
      this.stats.live++;
      const a = await live.synth({ ...req, speed: ks, gapMs: gapS * 1000 }, opts);
      return { ...a, fixedKs: ks };
    }
    // The end of what's saved, not an engine failure: the scheduler may only be buffering ahead.
    this.stats.missing++;
    return {
      url: URL.createObjectURL(silentWav(0.25)), starts: req.words.map(() => 0), speechS: 0, audioS: 0.25,
      synthMs: 0, exact: true, fixedKs: ks,
      unavailable: this.opts.missingMessage ?? 'This part of the book isn’t saved yet.',
    };
  }
}

function abortable<T>(p: Promise<T>, signal: AbortSignal): Promise<T> {
  if (signal.aborted) return Promise.reject(new StaleError());
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => reject(new StaleError());
    signal.addEventListener('abort', onAbort, { once: true });
    p.then((v) => { signal.removeEventListener('abort', onAbort); resolve(v); },
      (e) => { signal.removeEventListener('abort', onAbort); reject(e); });
  });
}
