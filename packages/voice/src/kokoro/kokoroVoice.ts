/* Natural voice: Kokoro speech driving the reader, from any Synthesizer (a browser
 * worker, the voice server, a chain of both). Ported from
 * prototypes/focal_voice/web/js/natural.js, unchanged in behaviour.
 *
 * The book is cut into segments of about a sentence. Segment boundaries are fixed per
 * book, so a segment heard once is cached and resuming after a pause, or going back
 * a little, plays instantly. Each segment is audio plus the start time of every word
 * in it, and the playing audio's clock moves the RSVP word and the page highlight.
 * Audio and text can't drift apart, because both come from the same clock.
 *
 * Exact timing:
 *   - the audio clock is read every frame. On a frame where the browser hasn't updated
 *     currentTime it is extrapolated by the playback rate, but only once the clock has
 *     been seen moving (it stands still for a frame or two after 'playing');
 *   - the shown word never steps backwards within a sentence, and a word shorter than
 *     a frame is still shown for one frame instead of being skipped;
 *   - the word is chosen for when the frame reaches the screen (about one refresh
 *     after it's drawn), plus half a frame so rounding errs equally early and late;
 *   - nothing from a new sentence is shown until its audio really starts ('playing');
 *   - the sync setting shifts words for output latency the browser doesn't know about.
 *
 * Speed. The set wpm is split between Kokoro's own speaking speed and pitch-preserving
 * playback speed-up: Kokoro stays at its natural ~1.3× while the browser stretches up
 * to ~2.4×, and Kokoro only speeds up beyond that (measured: see PB_COMFORT). Each
 * voice's real pace (syllables per minute) is learned from the length of each segment
 * so the book averages the set wpm. What actually reaches the listener is then measured
 * against the wall clock and the rate trimmed to match it (PaceTrim), so pauses, the hand-over
 * between clips and differences between rendering paths don't pull the pace off the set wpm.
 *
 * Keeping it smooth on any machine. From the synthesizer's measured speed (realtime
 * multiple) the engine sets how far ahead it buffers, whether to split the first
 * sentence after play/seek, and as a last resort takes more of the speed-up from
 * Kokoro (shorter audio is cheaper to make) when playback would otherwise stall.
 *
 * Saved speech. A synthesizer may answer with audio made at a fixed Kokoro speed
 * (SynthAudio.fixedKs); the set pace is then reached by stretching that audio, and it
 * is never asked for again at another speed. A placeholder for a passage that has no
 * audio (SynthAudio.unavailable) isn't kept, and playback stops when it reaches it.
 */
import { CLAUSE_END, FLAG_PARA_END, unitsOf } from '@reader/core';
import type {
  CalibrationStore, PaceInfo, VoiceCapabilities, VoiceEngine, VoiceHost, VoiceOption, VoiceSettings, VoiceSource,
} from '../engine';
import { DEFAULT_KOKORO_VOICE } from '../clarity';
import { silentWav, StaleError, type SynthAudio, type SynthInfo, type Synthesizer } from './synth';
import { fastStartEnd, gapAfter, kokoroVoiceLabel, segmentEndOf, segmentEnds, SEGMENTS_LONG, SEGMENTS_SHORT } from './timing';
import { voiceSegment } from './segments';
import { PaceTrim } from '../paceTrim';

const PB_MIN = 0.5, PB_MAX = 4;          // browser playback-rate range (pitch preserved)
const KS_MIN = 0.7, KS_NATURAL = 1.3, KS_MAX = 2.5; // Kokoro speed range
// Up to ~2.5x, the browser's time-stretch keeps speech more intelligible than Kokoro
// speaking faster (at 450 wpm Kokoro 1.8x tripled the recognition errors of 1.3x plus
// stretch). Past that stretching breaks down and handing the rest to Kokoro wins.
const PB_COMFORT = 2.4;
const BASE_WPM = 160;                    // Kokoro at speed 1, a starting guess
const K_TAU_S = 60;                      // averaging window for the voice's pace (audio seconds)
const MAX_CACHE = 48;                    // segments kept (object URLs)…
const MAX_CACHE_S = 180;                 // …and at most this much audio (s), ≈ 8.6 MB of WAV
const ERR_WINDOW_MS = 30000, MAX_ERRORS = 3;
const SILENT_URL = 'data:audio/wav;base64,UklGRiQAAABXQVZFZm10IBAAAAABAAEAQB8AAIA+AAACABAAZGF0YQAAAAA=';

const clamp = (v: number, lo: number, hi: number) => Math.max(lo, Math.min(hi, v));

interface Piece {
  s: number; e: number; key: string; voice: string; tag: string;
  words: string[]; units: number; gap: number;
  data: (SynthAudio & { ks: number }) | null;
  silent: boolean;
  /** Every word is skipped by the reading plan: pass over it almost instantly. */
  skipped?: boolean;
}

type AudioEl = HTMLAudioElement & { _key?: string; _unlocked?: boolean };

export interface KokoroVoiceDeps {
  createAudio?: () => HTMLAudioElement;
  raf?: (fn: (ts: number) => void) => void;
}

interface LogEntry { t: number; type: string; [k: string]: unknown }

/** One passage the voice made (or took from its cache). */
export interface KokoroSegmentStat {
  /** First and last word index. */
  s: number; e: number;
  /** Kokoro speed it was made at. */
  ks: number;
  /** Seconds of audio, and how long making it took (ms; ~0 when cached). */
  audioS: number; synthMs: number;
  cached: boolean;
  /** When it arrived (epoch ms). */
  at: number;
}

/** A snapshot of the natural voice for the Voice panel. */
export interface KokoroStats {
  /** Reading aloud now. */
  active: boolean;
  /** Kokoro speed and playback rate in use. */
  ks: number; pb: number;
  /** Seconds of listening buffered after the current passage, and how far ahead it aims to be. */
  aheadS: number; targetAheadS: number;
  /** Passages queued (including the current one). */
  queued: number;
  /** Passages kept for replay, and their audio (s). */
  cachedSegments: number; cachedAudioS: number;
  /** Most recent passages, oldest first. */
  recent: KokoroSegmentStat[];
}

export class KokoroVoice implements VoiceEngine {
  readonly id: string;
  readonly label: string;

  private source: VoiceSource | null = null;
  private settings: VoiceSettings = { wpm: 300, voice: '', autoPace: true, smart: true, syncMs: 0 };
  private sid = Math.random().toString(36).slice(2, 10);
  private els: AudioEl[];
  private raf: (fn: (ts: number) => void) => void;
  private log: LogEntry[] = [];

  // state (names follow natural.js's G object)
  private gen = 0;
  private active = false;
  private abort: AbortController | null = null;
  private ends: Int32Array | null = null;
  private bookRef: VoiceSource | null = null;
  private queue: Piece[] = [];
  private nextFrom = 0;
  private waiting = false;
  private seekTo: number | null = null;
  private cur: Piece | null = null;
  private el: AudioEl | null = null;
  private lastIdx = -1;
  private trackTok = 0;
  private started = false;
  private clockCt = -1;
  private clockWall = 0;
  private clockMoving = false;
  private frameMs = 16.7;
  private lastFrame = 0;
  private buffering = false;
  private wallStart = 0;
  private prevEnd = 0;
  private unitsFrom = 0;
  private seekTimer: ReturnType<typeof setTimeout> | 0 = 0;
  private pumping = false;
  private unlockPending = false;
  private playingAt = 0;
  private cache = new Map<string, Piece>();
  private errors: number[] = [];
  private disabled = false;
  private voiceKey: string | null = null;
  private k = 0;
  private kSeen = 0;
  private upm = 0;
  private upmSeen = 0;
  private lastKs = 0;
  private lastPb = 0;
  /** Wall-clock correction on top of the voice's learned pace (auto-match only). */
  private trim = new PaceTrim();
  /** Trim really applied to the playing passage (playback rates are clamped). */
  private curTrim = 1;
  /** Since the last passage ended, playback waited on synthesis or the rate changed: not a fair sample. */
  private unfair = false;
  private unsubInfo: () => void;

  constructor(private synth: Synthesizer, private host: VoiceHost, private cal: CalibrationStore, deps: KokoroVoiceDeps = {}) {
    this.id = synth.id;
    this.label = synth.label;
    const make = deps.createAudio ?? (() => new Audio());
    this.els = [make(), make()].map((el) => {
      const a = el as AudioEl;
      a.preload = 'auto';
      a.preservesPitch = true;
      a._key = '';
      return a;
    });
    this.els.forEach((el, n) => {
      for (const ev of ['playing', 'pause', 'ended', 'waiting', 'stalled', 'abort', 'emptied']) {
        el.addEventListener?.(ev, () => this.slog('audio', { el: n, ev, key: el._key, ct: +el.currentTime.toFixed(2), active: this.active }));
      }
    });
    this.raf = deps.raf ?? ((fn) => requestAnimationFrame(fn));
    this.unsubInfo = synth.onInfo(() => host.onPace());
  }

  /* ------------------------------------------------ VoiceEngine */
  capabilities(): VoiceCapabilities {
    const s = this.synth.info().status;
    const available = !this.disabled && s !== 'unavailable' && s !== 'error' && s !== 'offline';
    return { wordTiming: 'exact', available, reason: available ? undefined : this.synth.info().error || s };
  }

  voices(): VoiceOption[] {
    return this.synth.info().voices.map((id) => ({ id, label: kokoroVoiceLabel(id), lang: id.startsWith('b') ? 'en-GB' : 'en-US', local: true }));
  }

  onVoicesChanged(fn: () => void): () => void { return this.synth.onInfo(fn); }

  start(source: VoiceSource, settings: VoiceSettings): void {
    this.source = source;
    this.settings = { ...this.settings, ...settings };
    void this.synth.prepare();
    this.startAt(this.host.index());
  }

  stop(): void {
    this.halt();
    this.seekTimer = 0;
  }

  restart(delayMs: number): void {
    const i = this.host.index();
    if (!this.active && !this.seekTimer) { if (this.source) this.startAt(i); return; }
    const p = this.cur;
    if (this.active && p && p.data && !this.waiting && i >= p.s && i <= p.e && this.el) {
      // inside the playing segment: just move the playhead
      try { this.el.currentTime = p.data.starts[i - p.s] || 0; } catch { /* not seekable yet */ }
      this.clockCt = -1;
      this.clockMoving = false;
      this.unitsFrom = i; this.lastIdx = -1; this.prevEnd = 0; this.wallStart = performance.now();
      return;
    }
    this.halt(); // silence at once; restart after rapid key presses settle
    this.seekTimer = setTimeout(() => { this.seekTimer = 0; this.startAt(this.host.index()); }, delayMs);
  }

  update(next: VoiceSettings): void {
    const prev = this.settings;
    this.settings = { ...prev, ...next };
    const recut = !!next.longSegments !== !!prev.longSegments && this.id !== 'kokoro-saved';
    if (recut) this.bookRef = null; // cut the book again (and drop what was made with the old cuts)
    if (next.voice !== prev.voice) {
      this.voiceKey = null;
      this.upm = 0; this.upmSeen = 0;
      this.trim.reset();
      if (this.active) this.restart(0);
      return;
    }
    if (recut && this.active) { this.restart(0); return; }
    this.updateRate();
  }

  pace(): PaceInfo {
    const info = this.synth.info();
    const f = this.source ? this.factor() : 1;
    // while a passage plays, report the speed it really plays at (saved audio keeps its own)
    const playing = this.active && this.cur?.data && !this.cur.silent ? this.cur.data : null;
    const ks = playing ? playing.ks : this.source ? this.chooseKs() : 1;
    const pb = clamp(f / ks, PB_MIN, PB_MAX);
    let detail = `Natural voice (Kokoro, ${this.voice()}) on ${info.device || 'this device'}`;
    if (info.rtf) detail += `, synthesizing at ${info.rtf.toFixed(1)}× realtime`;
    detail += `. Speaking at Kokoro speed ×${ks.toFixed(2)} with playback ×${pb.toFixed(2)} (pitch kept).`;
    let status: PaceInfo['status'] = null;
    if (this.active && (this.buffering || this.waiting)) {
      status = info.status === 'loading' ? 'loading' : 'buffering';
      detail += info.status === 'loading'
        ? (info.progress != null && info.progress < 1 ? ` Downloading the voice model (${Math.round(info.progress * 100)}%).` : ' The voice model is loading.')
        : ' Waiting for the next sentence to be synthesized.';
    }
    if (info.rtf && pb > info.rtf * 0.8) detail += ' This device synthesizes barely faster than the voice is played, so it may pause to buffer: try a lower pace.';
    if (info.exactPhonemes === false) detail += ' Phonemes come from a stand-in espeak build, so pronunciation can differ slightly from the server voice.';
    return { actualWpm: this.actualWpm(), atCeiling: this.atCeiling(), issue: null, rate: pb, status, detail };
  }

  resetCalibration(): void {
    this.cal.set('kokoro:' + this.voice(), undefined);
    this.halt();
    for (const p of this.cache.values()) if (p.data) URL.revokeObjectURL(p.data.url);
    this.cache.clear();
    for (const el of this.els) el._key = '';
    this.voiceKey = null;
    this.trim.reset();
    this.errors = [];
    this.disabled = false;
  }

  report(): string {
    const info = this.synth.info();
    const lines = [
      `${this.label}: ${info.status} · ${info.device || '?'} · rtf ${info.rtf ? info.rtf.toFixed(1) : '?'}× · phonemes ${info.exactPhonemes === false ? 'approximate' : 'exact'}`,
      `  voice ${this.voice()} · k ${Math.round(this.k)} syl/min (from ${Math.round(this.kSeen)} s) · trim ×${this.trim.value.toFixed(3)} · ks ${this.lastKs} · pb ${this.lastPb.toFixed(2)} · cache ${this.cache.size} · frame ${this.frameMs.toFixed(1)} ms · sync ${this.settings.syncMs || 0} ms`,
      ...this.log.slice(-40).map((e) => `${new Date(e.t).toISOString().slice(11, 23)} ${e.type} ${JSON.stringify({ ...e, t: undefined, type: undefined })}`),
    ];
    return lines.join('\n');
  }

  /** What the voice is doing, for the Voice panel. */
  stats(): KokoroStats {
    const ready = !!this.source;
    let cachedAudioS = 0;
    for (const p of this.cache.values()) cachedAudioS += p.data?.audioS ?? 0;
    const recent: KokoroSegmentStat[] = [];
    for (const e of this.log) {
      if (e.type !== 'seg' || e.unavailable) continue;
      recent.push({ s: e.s as number, e: e.e as number, ks: e.ks as number, audioS: e.audio as number, synthMs: e.synthMs as number, cached: !!e.cached, at: e.t });
    }
    const playing = this.active && this.cur?.data && !this.cur.silent ? this.cur.data : null;
    const ks = playing ? playing.ks : ready ? this.chooseKs() : this.lastKs || KS_NATURAL;
    return {
      active: this.active,
      ks,
      pb: ready ? clamp(this.factor() / ks, PB_MIN, PB_MAX) : this.lastPb || 1,
      aheadS: this.active ? this.aheadSeconds() : 0,
      targetAheadS: ready ? this.targetAhead() : 0,
      queued: this.queue.length,
      cachedSegments: this.cache.size,
      cachedAudioS,
      recent: recent.slice(-30),
    };
  }

  /** The synthesizer's state (status, download progress, device, speed) for Settings. */
  status(): SynthInfo { return this.synth.info(); }

  /** Each source's state, preferred first (e.g. this device, then the voice server as backup). */
  sources(): { label: string; info: SynthInfo }[] {
    return (this.synth.parts?.() ?? [this.synth]).map((s) => ({ label: s.label, info: s.info() }));
  }

  /** Start loading now (model download / server check) instead of at first play. */
  prepare(): Promise<void> { return this.synth.prepare(); }

  /** Free the model's memory (browser engines); it loads again on the next play. */
  unload(): void {
    this.stop();
    this.synth.unload?.();
  }

  /** Is a model held in memory on this device for this engine? */
  holdsModel(): boolean {
    return (this.synth.parts?.() ?? [this.synth]).some((s) => (s as Synthesizer & { loaded?(): boolean }).loaded?.());
  }

  /** Drop the cached audio (keeps the voice's learned pace). */
  clearCache(): void {
    this.halt();
    for (const p of this.cache.values()) if (p.data) URL.revokeObjectURL(p.data.url);
    this.cache.clear();
    for (const el of this.els) { el._key = ''; try { el.removeAttribute('src'); el.load(); } catch { /* jsdom */ } }
  }

  /** Re-enable after the engine gave up (the user turned it back on). */
  enable(): void { this.disabled = false; this.errors = []; }

  dispose(): void { this.stop(); this.unsubInfo(); }

  /* ------------------------------------------------ voice and calibration */
  voice(): string {
    const info = this.synth.info();
    const want = this.settings.voice;
    if (want && info.voices.includes(want)) return want;
    return info.voices.includes(DEFAULT_KOKORO_VOICE) ? DEFAULT_KOKORO_VOICE : info.defaultVoice;
  }

  /** Cache tag: smart pauses and the reading plan (skips and rewordings change what is said). */
  private smartTag() {
    const ps = this.settings.pauseScale ?? 1;
    return (this.settings.smart === false ? 'p' : 's') + (ps !== 1 ? `x${ps}` : '') + (this.source?.planVersion ?? '');
  }

  private slog(type: string, data: Record<string, unknown>) {
    this.log.push({ t: Date.now(), type, ...data });
    if (this.log.length > 300) this.log.splice(0, this.log.length - 300);
  }

  private syncVoice() {
    const key = 'kokoro:' + this.voice();
    if (this.voiceKey === key) return;
    this.voiceKey = key;
    const saved = this.cal.get(key);
    this.k = (saved && saved.k) || BASE_WPM * (this.source?.unitsPerWord || 1.4);
    this.kSeen = saved ? (saved.ms || 0) / 1000 : 0;
    this.upm = 0; this.upmSeen = 0;
  }

  /** Total speed-up wanted over Kokoro at speed 1 and playback 1. */
  private factor(): number {
    return this.baseFactor() * (this.settings.autoPace ? this.trim.value : 1);
  }

  /** factor() from the voice model alone, before the wall-clock trim. */
  private baseFactor(): number {
    this.syncVoice();
    const s = this.settings;
    return s.autoPace ? (s.wpm * (this.source?.unitsPerWord || 1.4)) / this.k : s.wpm / BASE_WPM;
  }

  /** Kokoro's speed for the next segment (the browser's playback rate does the rest). */
  private chooseKs(): number {
    const f = this.factor();
    const s = this.settings;
    let ks = Math.min(f, s.kokoroCap ?? KS_NATURAL);
    ks = Math.max(ks, f / (s.stretchMax ?? PB_COMFORT));
    const rtf = this.synth.info().rtf || 0;
    if (rtf) ks = Math.max(ks, f / (0.9 * rtf));
    return clamp(Math.round(ks / 0.05) * 0.05, KS_MIN, KS_MAX);
  }

  private pbFor(p: Piece) { return clamp(this.factor() / (p.data ? p.data.ks : 1), PB_MIN, PB_MAX); }
  private suits(p: Piece) { return !p.data || p.silent || p.data.fixedKs != null || Math.abs(p.data.ks - this.chooseKs()) < 0.12; }
  private atCeiling() { return !!this.source && this.factor() > KS_MAX * PB_MAX * 1.01; }

  private learn(p: Piece) {
    const d = p.data!;
    if (p.units < 3 || d.speechS < 0.4) return;
    const kObs = (p.units / d.audioS) * 60 / d.ks;
    const sec = d.audioS * d.ks;
    const w = Math.max(1 - Math.exp(-sec / K_TAU_S), sec / (this.kSeen + sec));
    this.k += w * (kObs - this.k);
    this.kSeen = Math.min(this.kSeen + sec, 10 * K_TAU_S);
    this.cal.set(this.voiceKey!, { k: Math.round(this.k), ms: Math.round(this.kSeen * 1000) });
  }

  private learnActual(units: number, ms: number) {
    if (units < 3 || ms < 400) return;
    const obs = (units / ms) * 60000;
    const w = Math.max(1 - Math.exp(-ms / 20000), ms / (this.upmSeen + ms));
    this.upm += w * (obs - this.upm);
    this.upmSeen += ms;
  }

  private actualWpm() { return this.upm && this.source ? this.upm / this.source.unitsPerWord : 0; }

  /* ------------------------------------------------ segmentation (fixed per book) */
  private ensureBook(): VoiceSource {
    const book = this.source!;
    if (this.bookRef?.words === book.words) return book;
    this.bookRef = book;
    for (const p of this.cache.values()) if (p.data) URL.revokeObjectURL(p.data.url);
    this.cache.clear();
    // a recording is stored in the default cuts: playing one must cut the same way
    this.ends = segmentEnds(book.words, book.flags, this.settings.longSegments && this.id !== 'kokoro-saved' ? SEGMENTS_LONG : SEGMENTS_SHORT);
    return book;
  }

  private keyOf(s: number, e: number) { return `${this.voice()}|${this.smartTag()}|${s}:${e}`; }

  private cacheGet(key: string) {
    const p = this.cache.get(key);
    if (p) { this.cache.delete(key); this.cache.set(key, p); }
    return p;
  }

  private cachePut(p: Piece) {
    const prev = this.cache.get(p.key);
    if (prev && prev !== p && prev.data && !this.queue.includes(prev) &&
        !this.els.some((el) => el._key === p.key && el.src === prev.data!.url)) URL.revokeObjectURL(prev.data.url);
    this.cache.set(p.key, p);
    let audioS = 0;
    for (const c of this.cache.values()) audioS += c.data?.audioS ?? 0;
    while (this.cache.size > MAX_CACHE || (audioS > MAX_CACHE_S && this.cache.size > 1)) {
      const [k, old] = this.cache.entries().next().value as [string, Piece];
      if (this.queue.includes(old) || this.els.some((el) => el._key === k)) { this.cache.delete(k); this.cache.set(k, old); break; }
      this.cache.delete(k);
      audioS -= old.data?.audioS ?? 0;
      if (old.data) URL.revokeObjectURL(old.data.url);
    }
  }

  private findCachedContaining(i: number) {
    const v = this.voice(), tag = this.smartTag();
    for (const p of this.cache.values()) if (p.voice === v && p.tag === tag && p.s <= i && i <= p.e && p.data && this.suits(p)) return p;
    return null;
  }

  private newPiece(s: number, e: number): Piece {
    const book = this.source!;
    const { words, silent, skipped } = voiceSegment(book, s, e);
    let units = 0;
    for (const w of words) units += unitsOf(w);
    return {
      s, e, key: this.keyOf(s, e), voice: this.voice(), tag: this.smartTag(), words, units,
      gap: Math.round(gapAfter(book.words[e], book.flags[e] & FLAG_PARA_END, this.settings.smart !== false) * (this.settings.pauseScale ?? 1)),
      data: null, silent, skipped,
    };
  }

  /** Plan the next segment to play, starting at nextFrom. */
  private planNext(first: boolean): Piece {
    const from = this.nextFrom;
    let p: Piece | null | undefined = first ? this.findCachedContaining(from) : this.cacheGet(this.keyOf(from, segmentEndOf(this.ends!, from)));
    if (!p && !first) {
      for (const c of this.cache.values()) if (c.s === from && c.voice === this.voice() && c.tag === this.smartTag()) { p = c; break; }
    }
    if (p && !this.suits(p)) p = null;
    if (!p) {
      let e = segmentEndOf(this.ends!, from);
      if (first) e = fastStartEnd(this.source!.words, from, e, this.synth.info().rtf, CLAUSE_END);
      p = this.newPiece(from, e);
    }
    this.nextFrom = p.e + 1;
    this.queue.push(p);
    return p;
  }

  /* ------------------------------------------------ fetching */
  private async fetchPiece(p: Piece, gen: number) {
    if (p.data) return;
    if (p.silent) {
      const wall = p.skipped ? 0.05 : Math.min(1.5, ((p.e - p.s + 1) * 60) / this.settings.wpm);
      const audioS = wall * clamp(this.factor(), PB_MIN, PB_MAX);
      p.data = {
        url: URL.createObjectURL(silentWav(audioS)), starts: p.words.map((_, k) => (k * audioS) / p.words.length),
        speechS: 0, audioS, synthMs: 0, exact: true, ks: 1,
      };
      this.cachePut(p);
      return;
    }
    const ks = this.chooseKs();
    if (gen !== this.gen) throw new StaleError();
    const audio = await this.synth.synth(
      { words: p.words, voice: p.voice, speed: ks, gapMs: p.gap / ks },
      { signal: this.abort!.signal, prio: p === this.queue[0] ? 0 : 1, sid: this.sid, gen },
    );
    if (gen !== this.gen) { URL.revokeObjectURL(audio.url); throw new StaleError(); }
    p.data = { ...audio, ks: audio.fixedKs ?? ks };
    this.slog('seg', { s: p.s, e: p.e, ks: p.data.ks, audio: +audio.audioS.toFixed(2), synthMs: Math.round(audio.synthMs), cached: !!audio.cached, unavailable: audio.unavailable });
    if (audio.unavailable) return; // a placeholder: never cached, so a later play asks again
    this.learn(p);
    this.cachePut(p);
  }

  /** Seconds of listening (wall time) buffered after the current segment. */
  private aheadSeconds() {
    let sec = 0;
    for (const p of this.queue.slice(1)) sec += p.data ? p.data.audioS / this.pbFor(p) : ((p.e - p.s + 1) * 60) / this.settings.wpm;
    return sec;
  }

  private targetAhead() {
    const rtf = this.synth.info().rtf || 3;
    const margin = rtf / clamp(this.factor() / this.chooseKs(), 1, PB_MAX);
    return margin > 6 ? 8 : margin > 3 ? 15 : 30;
  }

  private async pump() {
    if (this.pumping) return;
    this.pumping = true;
    const gen = this.gen;
    try {
      while (gen === this.gen && this.active) {
        const need = this.queue.find((p) => !p.data);
        if (need) {
          try {
            await this.fetchPiece(need, gen);
          } catch (err) {
            if (err instanceof StaleError || gen !== this.gen) return;
            if (!this.pieceFailed(need, err as Error)) return;
          }
          if (gen !== this.gen) return;
          if (need === this.queue[0]) this.tryPlay(); else if (need === this.queue[1]) this.preloadNext();
          continue;
        }
        const n = this.source!.words.length;
        if (this.nextFrom >= n || this.queue.length >= 16 || (this.queue.length >= 3 && this.aheadSeconds() >= this.targetAhead())) return;
        this.planNext(false);
      }
    } finally {
      this.pumping = false;
      // a restart while this pump awaited a synthesis found it busy and left the new queue unfed
      if (gen !== this.gen && this.active) void this.pump();
    }
  }

  /** A segment failed. Returns true if reading can carry on (silently through it). */
  private pieceFailed(p: Piece, err: Error & { offline?: boolean }) {
    const now = Date.now();
    this.errors = this.errors.filter((t) => now - t < ERR_WINDOW_MS);
    this.errors.push(now);
    this.slog('error', { s: p.s, e: p.e, msg: String(err.message || err) });
    if (err.offline || this.errors.length >= MAX_ERRORS) {
      this.halt();
      if (!err.offline) this.disabled = true;
      this.host.onFailed(err.offline ? err.message || 'The voice server stopped responding.' : 'The natural voice keeps failing on this book, so it stopped.');
      return false;
    }
    this.host.notify('The natural voice skipped a passage it couldn’t read.', 3000);
    p.silent = true;
    return true;
  }

  /* ------------------------------------------------ playback */
  private unlock() {
    // Safari only lets an element play if it was first played during a user gesture.
    // Real audio waits until these silent plays settle: when one was still pending as the
    // first passage arrived (fast WebGPU synthesis, busy main thread), Chrome paused the
    // passage the moment the silent clip ended.
    const waits: Promise<unknown>[] = [];
    for (const el of this.els) {
      if (el._unlocked) continue;
      el._unlocked = true;
      el.src = SILENT_URL;
      el._key = '';
      try {
        const pr = el.play();
        if (pr) waits.push(pr.then(() => { if (el.src === SILENT_URL) el.pause(); }).catch(() => {}));
      } catch { /* not supported here */ }
    }
    if (!waits.length) return;
    this.unlockPending = true;
    const done = () => {
      if (!this.unlockPending) return;
      this.unlockPending = false;
      this.tryPlay();
      this.preloadNext();
    };
    void Promise.all(waits).then(done);
    setTimeout(done, 600); // never let a stuck silent clip hold up reading
  }

  private setBuffering(on: boolean) {
    if (on) this.unfair = true;
    if (this.buffering === on) return;
    this.buffering = on;
    this.host.onPace();
  }

  private applyRate(el: AudioEl, p: Piece) {
    const pb = this.pbFor(p);
    this.curTrim = (pb * p.data!.ks) / this.baseFactor();
    this.lastPb = pb;
    this.lastKs = p.data!.ks;
    el.defaultPlaybackRate = pb;
    el.playbackRate = pb;
    el.preservesPitch = true;
  }

  private elementFor(p: Piece) {
    return this.els.find((el) => el._key === p.key) || this.els.find((el) => el !== this.el) || this.els[0];
  }

  private preloadNext() {
    if (this.unlockPending) return;
    const next = this.queue[1];
    if (!next || !next.data) return;
    const el = this.els.find((x) => x !== this.el)!;
    if (el._key === next.key) return;
    el.src = next.data.url;
    el._key = next.key;
    el.load();
  }

  private tryPlay() {
    if (!this.active || !this.waiting || this.unlockPending) return;
    const p = this.queue[0];
    if (!p || !p.data) { this.setBuffering(true); return; }
    if (p.data.unavailable) {
      // the end of the audio there is: stop at its first word (the player may carry on another way)
      const reason = p.data.unavailable;
      const at = this.seekTo ?? p.s;
      this.slog('unavailable', { s: p.s, e: p.e });
      this.halt();
      this.host.setIndex(at);
      this.host.onFailed(reason);
      return;
    }
    this.waiting = false;
    this.setBuffering(false);
    this.playPiece(p, this.seekTo == null ? p.s : this.seekTo);
    this.seekTo = null;
    this.host.onPace();
  }

  private playPiece(p: Piece, at: number) {
    const gen = this.gen;
    const el = this.elementFor(p);
    if (this.el && this.el !== el) { this.el.onpause = null; this.el.pause(); }
    if (el._key !== p.key) { el.src = p.data!.url; el._key = p.key; }
    this.el = el;
    this.cur = p;
    this.wallStart = performance.now();
    this.unitsFrom = at;
    this.lastIdx = at - 1;
    this.started = false;
    this.clockCt = -1;
    this.applyRate(el, p);
    this.clockMoving = false;
    el.onplaying = () => { if (gen === this.gen) { this.started = true; this.clockCt = -1; this.clockMoving = false; this.playingAt = performance.now(); } };
    // Chrome sometimes pauses a passage a few ms after it starts, when the other element's
    // silent unlock clip ends. A pause we didn't make, that soon after starting, is undone at
    // once. Later pauses are left alone (e.g. the OS pausing audio when headphones unplug).
    el.onpause = () => {
      if (gen !== this.gen || this.el !== el || el.ended || !this.active || this.waiting) return;
      if (performance.now() - this.playingAt > 500) return;
      this.slog('resume', { key: p.key, ct: +el.currentTime.toFixed(2) });
      el.play()?.catch(() => {});
    };
    const t = at > p.s ? p.data!.starts[at - p.s] || 0 : 0;
    const seek = () => { try { el.currentTime = t; } catch { /* not seekable yet */ } };
    if (el.readyState >= 1) seek(); else el.addEventListener('loadedmetadata', seek, { once: true });
    el.onended = () => { if (gen === this.gen) this.pieceEnded(p); };
    el.onerror = () => {
      if (gen !== this.gen || !el.error) return;
      if (this.pieceFailed(p, new Error('audio could not be played'))) this.pieceEnded(p);
    };
    let pr: Promise<void> | undefined;
    try { pr = el.play(); } catch (err) { pr = Promise.reject(err); }
    if (pr) pr.then(() => this.applyRate(el, p)).catch((err: Error) => {
      if (gen !== this.gen || err.name === 'AbortError') return;
      this.halt();
      if (err.name === 'NotAllowedError') this.host.onBlocked();
      else { console.error('Voice: audio playback failed:', err); this.host.onFailed('The sound couldn’t play. Check your speakers or headphones, then press play.'); }
    });
    this.startTracking();
    this.preloadNext();
    void this.pump();
  }

  private pieceEnded(p: Piece) {
    const now = performance.now();
    let units = 0;
    for (let k = Math.max(this.unitsFrom, p.s); k <= p.e; k++) units += unitsOf(p.words[k - p.s]);
    this.learnActual(units, now - (this.prevEnd || this.wallStart));
    // a fair sample runs end to end with no wait for synthesis: a seek's start-up or a stall
    // would read as the voice being slow, and speeding up can't fix either
    if (this.prevEnd && !this.unfair && !p.silent && this.settings.autoPace && this.source) {
      this.trim.observe(units, now - this.prevEnd, this.settings.wpm * this.source.unitsPerWord, this.curTrim);
    }
    this.unfair = false;
    this.prevEnd = now;
    this.queue.shift();
    if (p.e >= this.source!.words.length - 1) { this.halt(); this.host.onEnd(); return; }
    this.waiting = true;
    this.tryPlay();
    void this.pump();
    this.host.onPace();
  }

  private startTracking() {
    const tok = ++this.trackTok;
    const step = (ts?: number) => {
      if (tok !== this.trackTok || !this.active) return;
      const now = performance.now();
      if (ts && this.lastFrame) {
        const dt = ts - this.lastFrame;
        if (dt > 4 && dt < 50) this.frameMs += 0.1 * (dt - this.frameMs);
      }
      this.lastFrame = ts || 0;
      const el = this.el, p = this.cur;
      const hidden = typeof document !== 'undefined' && document.hidden;
      if (el && p && p.data && this.started && !el.paused && !this.waiting) {
        const pb = el.playbackRate || 1;
        const ct = el.currentTime;
        let t = ct;
        if (ct !== this.clockCt) {
          if (this.clockCt >= 0) this.clockMoving = true;
          this.clockCt = ct; this.clockWall = now;
        } else if (this.clockMoving) {
          t = ct + (Math.min(1.5 * this.frameMs, now - this.clockWall) / 1000) * pb;
        }
        const leadMs = (hidden ? 0 : 1.5 * this.frameMs) + (this.settings.syncMs || 0);
        t += (leadMs / 1000) * pb;
        const st = p.data.starts;
        let lo = 0, hi = st.length - 1;
        while (lo < hi) { const mid = (lo + hi + 1) >> 1; if (st[mid] <= t) lo = mid; else hi = mid - 1; }
        let idx = Math.max(p.s + lo, this.unitsFrom);
        if (this.lastIdx >= p.s - 1) {
          if (idx < this.lastIdx) idx = this.lastIdx;
          else if (idx - this.lastIdx <= 3 && !hidden) idx = Math.min(idx, this.lastIdx + 1);
        }
        if (idx !== this.lastIdx) { this.lastIdx = idx; this.host.setIndex(idx); }
      }
      // rAF stops in background tabs; a timer keeps position (and saving) up to date
      if (hidden) setTimeout(step, 250); else this.raf(step);
    };
    step();
  }

  /** Stop audio and pending work, keeping the cache. */
  private halt() {
    this.gen++;
    this.active = false;
    this.waiting = false;
    if (this.seekTimer) clearTimeout(this.seekTimer);
    this.abort?.abort();
    this.abort = null;
    for (const el of this.els) { el.onended = null; el.onerror = null; el.onpause = null; try { el.pause(); } catch { /* jsdom */ } }
    this.queue = [];
    this.cur = null;
    this.setBuffering(false);
  }

  private startAt(i: number) {
    this.halt();
    this.unlock();
    this.ensureBook();
    this.syncVoice();
    this.gen++;
    this.active = true;
    this.abort = new AbortController();
    this.prevEnd = 0;
    this.nextFrom = i;
    this.waiting = true;
    this.seekTo = i;
    this.planNext(true);
    this.slog('start', { i, voice: this.voice(), rtf: this.synth.info().rtf });
    this.tryPlay();
    void this.pump();
  }

  private updateRate() {
    this.unfair = true;
    if (this.active && this.el && this.cur && this.cur.data) this.applyRate(this.el, this.cur);
    this.upm = 0; this.upmSeen = 0;
    if (!this.active) return;
    // Sentences buffered for a very different pace would play over- or under-stretched
    // until the buffer drained: drop them and make them again.
    const k = this.queue.findIndex((q, j) => j > 0 && q.data && !this.suits(q));
    if (k > 0) {
      this.slog('rebuffer', { from: this.queue[k].s, ks: this.chooseKs() });
      this.nextFrom = this.queue[k].s;
      this.queue.length = k;
      const next = this.els.find((el) => el !== this.el);
      if (next) next._key = '';
      void this.pump();
    }
  }
}
