/* Read aloud with the browser's own voices (Web Speech API).
 *
 * Ported from prototypes/focal_reader/js/app.js, unchanged in behaviour, behind the
 * VoiceEngine interface. Speech drives the display: each chunk (a sentence or two)
 * is spoken as one utterance and the engine's word-boundary events advance the word.
 *
 * Pace matching. Voices speak at a roughly steady rate of *sounds*, not words, so the
 * voice is measured in syllables and one slowly-averaged number is learned per voice:
 * syllables per minute at rate 1 (`k`). The rate for a set wpm comes from this book's
 * average units per word:
 *
 *     rate = wpm × unitsPerWord(book) / k
 *
 * Rate changes are slew-limited (±8% per utterance) with a small deadband. If the
 * voice stops getting faster as the rate rises, that's its ceiling and we stop pushing.
 *
 * Engines are flaky: an utterance can stall without firing `end`, error at high rates,
 * or be interrupted by the OS. Every utterance is guarded by a watchdog; on a stall we
 * reset, skip the word it choked on and carry on; after repeated failures the engine
 * reports failure so the player can fall back to silent reading.
 */
import { HAS_SPEAKABLE, SENTENCE_END, FLAG_PARA_END, FLAG_SKIP, spokenForm, unitsOf } from '@reader/core';
import type {
  CalibrationStore, PaceInfo, VoiceCapabilities, VoiceEngine, VoiceHost, VoiceOption, VoiceSettings, VoiceSource,
} from '../engine';

const VOICE_BASE_WPM = 180;   // typical speaking pace at rate = 1 (initial guess)
const RATE_MIN = 0.5, RATE_MAX = 10;
const K_TAU_MS = 40000;       // averaging time constant for the voice's speed
const SLEW = 0.08;            // max rate change per utterance (fraction)
const DEADBAND = 0.02;        // ignore rate differences smaller than this
const CANCEL_GAP_MS = 150;    // never speak() sooner than this after a cancel()
const RECOVERY_WINDOW_MS = 45000;
const MAX_RECOVERIES = 3;     // within the window → the engine is unhealthy

const clamp = (v: number, lo: number, hi: number) => Math.max(lo, Math.min(hi, v));

interface Probe { base: number }
interface LogEntry { t: number; type: string; [k: string]: unknown }

export class BrowserVoice implements VoiceEngine {
  readonly id = 'browser';
  readonly label = 'Browser voices';

  private synth: SpeechSynthesis | null;
  private source: VoiceSource | null = null;
  private settings: VoiceSettings = { wpm: 300, voice: '', autoPace: true };
  private log: LogEntry[] = [];

  // state (names follow the prototype's `tts` object)
  private token = 0;
  private restartTimer: ReturnType<typeof setTimeout> | undefined;
  private watch: ReturnType<typeof setTimeout> | undefined;
  private utter: SpeechSynthesisUtterance | null = null;
  private voiceKey: string | null = null;
  private k = 0;
  private upm = 0;
  private upmMs = 0;
  private kMs = 0;
  private lastRate = 0;
  private lastWpm = 0;
  private maxRate = 0;
  private stallCap = 0;
  private probe: Probe | null = null;
  private lastProbe = -Infinity;
  private probedOk = 0;
  private hist: { lr: number; lu: number }[] = [];
  private prevEnd = 0;
  private recoveries: number[] = [];
  private lastIssue: { t: number; reason: string } | null = null;
  private warm = false;
  private everStarted = false;
  private uttStart = 0;
  private uttStarted = false;
  private wordEvents = false;
  private cancelledAt = 0;

  constructor(private host: VoiceHost, private cal: CalibrationStore, synth?: SpeechSynthesis | null) {
    this.synth = synth !== undefined ? synth : (typeof speechSynthesis !== 'undefined' ? speechSynthesis : null);
  }

  /* ------------------------------------------------------------ VoiceEngine */
  capabilities(): VoiceCapabilities {
    return { wordTiming: 'events', available: !!this.synth };
  }

  voices(): VoiceOption[] {
    return this.voiceList().slice().sort((a, b) =>
      (Number(b.localService) - Number(a.localService)) || a.lang.localeCompare(b.lang) || a.name.localeCompare(b.name))
      .map((v) => ({ id: v.name, label: `${v.name} (${v.lang})${v.localService ? '' : ' · online, may not sync'}`, lang: v.lang, local: v.localService }));
  }

  onVoicesChanged(fn: () => void): () => void {
    const s = this.synth;
    if (!s) return () => {};
    s.addEventListener?.('voiceschanged', fn);
    return () => s.removeEventListener?.('voiceschanged', fn);
  }

  start(source: VoiceSource, settings: VoiceSettings): void {
    this.source = source;
    this.settings = { ...settings };
    this.resetMeasure(false);
    this.recoveries = [];
    this.warm = false;
    this.slog('play', { i: this.host.index() });
    this.speakFrom(this.host.index());
  }

  stop(): void {
    if (this.source) this.slog('pause', { i: this.host.index() });
    this.stopSpeech();
  }

  restart(delayMs: number): void {
    this.stopSpeech();
    this.resetMeasure(false);
    this.restartTimer = setTimeout(() => { if (this.host.playing()) this.speakFrom(this.host.index()); }, delayMs);
  }

  update(next: VoiceSettings): void {
    const prev = this.settings;
    this.settings = { ...next };
    const playing = this.host.playing() && !!this.source;
    if (next.wpm !== prev.wpm) {
      this.resetMeasure(true); // old reading was for the old set pace
      if (playing) this.restart(250);
    } else if (next.voice !== prev.voice) {
      this.upm = 0; // syncVoice() loads the new voice's calibration on the next sentence
      this.upmMs = 0;
      if (playing) this.restart(250); else this.host.onPace();
    } else if (next.autoPace !== prev.autoPace) {
      if (playing) this.restart(250); else this.host.onPace();
    }
  }

  pace(): PaceInfo {
    const issue = this.lastIssue && Date.now() - this.lastIssue.t < 4000 ? this.lastIssue.reason : null;
    return { actualWpm: this.actualWpm(), atCeiling: this.atCeiling(), issue, rate: this.currentRate() };
  }

  resetCalibration(): void {
    const v = this.pickVoice();
    this.cal.set(v ? v.name : '', undefined);
    this.voiceKey = null; // forces syncVoice to start from the default guess
    this.recoveries = [];
    this.lastIssue = null;
    this.stopSpeech(true);
    this.resetMeasure(true);
    this.slog('reset', {});
  }

  report(): string {
    const v = this.pickVoice();
    const nav = typeof navigator !== 'undefined' ? navigator : ({} as Navigator);
    const head = [
      'Reader speech log',
      `when: ${new Date().toISOString()}`,
      `browser: ${nav.userAgent}`,
      `device memory: ${(nav as any).deviceMemory ? (nav as any).deviceMemory + ' GB' : 'n/a'}`,
      `voice: ${v ? `${v.name} (${v.lang}, ${v.localService ? 'local' : 'online'})` : 'none'} · voices available: ${this.voiceList().length}`,
      `set ${this.settings.wpm} wpm · actual ≈${Math.round(this.actualWpm())} · rate ${this.currentRate().toFixed(2)} · voice k ${Math.round(this.k)} syl/min (from ${Math.round(this.kMs / 1000)} s) · book ${this.source ? this.source.unitsPerWord.toFixed(2) : '?'} syl/word · max rate ${this.maxRate ? this.maxRate.toFixed(2) : 'none'} · auto-match ${this.settings.autoPace ? 'on' : 'off'}`,
      `engine now: speaking=${this.synth?.speaking} pending=${this.synth?.pending} paused=${this.synth?.paused}`,
      '',
    ];
    const t0 = this.log.length ? this.log[0].t : Date.now();
    const lines = this.log.map((e) => {
      const { t, type, ...rest } = e;
      const extra = Object.entries(rest).map(([k, val]) => `${k}=${typeof val === 'string' ? JSON.stringify(val) : val}`).join(' ');
      return `+${((t - t0) / 1000).toFixed(2).padStart(8)}s ${type.padEnd(9)} ${extra}`;
    });
    return head.concat(lines).join('\n');
  }

  /* ------------------------------------------------------------ voices */
  private voiceList(): SpeechSynthesisVoice[] { return this.synth ? this.synth.getVoices() : []; }

  private pickVoice(): SpeechSynthesisVoice | null {
    const vs = this.voiceList();
    const nav = typeof navigator !== 'undefined' ? navigator.language : 'en';
    const pre = ((this.source && this.source.lang) || nav || 'en').slice(0, 2).toLowerCase();
    const langOk = (v: SpeechSynthesisVoice) => v.lang.toLowerCase().startsWith(pre);
    return vs.find((v) => v.name === this.settings.voice) ||
      vs.find((v) => v.localService && v.default && langOk(v)) ||
      vs.find((v) => v.localService && langOk(v)) ||
      vs.find(langOk) || vs[0] || null;
  }

  private upw(): number { return this.source ? this.source.unitsPerWord : 1.4; }

  private syncVoice() {
    const v = this.pickVoice();
    const key = v ? v.name : '';
    if (this.voiceKey === key) return;
    this.voiceKey = key;
    const saved = this.cal.get(key);
    this.k = (saved && saved.k) || VOICE_BASE_WPM * this.upw();
    this.kMs = (saved && saved.ms) || 0;
    this.maxRate = (saved && saved.maxRate) || 0;
    this.upm = 0;
    this.upmMs = 0;
    this.lastRate = 0;
    this.stallCap = 0;
    this.hist = [];
    this.probe = null;
    this.lastProbe = -Infinity;
    this.probedOk = 0;
    this.wordEvents = false;
  }

  /* ------------------------------------------------------------ pace model */
  private desiredRate(): number {
    if (!this.settings.autoPace || !this.k) return this.settings.wpm / VOICE_BASE_WPM;
    return (this.settings.wpm * this.upw()) / this.k;
  }

  private capRate(): number { return Math.min(this.maxRate || RATE_MAX, this.stallCap || RATE_MAX); }

  private nextRate(): number {
    let r = clamp(this.desiredRate(), RATE_MIN, this.capRate());
    const prev = this.lastRate;
    if (prev && this.lastWpm === this.settings.wpm) {
      if (Math.abs(r - prev) / prev < DEADBAND) r = prev;
      else r = clamp(r, prev * (1 - SLEW), prev * (1 + SLEW));
    }
    this.lastRate = r;
    this.lastWpm = this.settings.wpm;
    // Ceiling probe: at high rates with no known ceiling, speak one sentence at 80%.
    // A healthy voice slows ~20%; a capped one barely changes.
    this.probe = null;
    if (this.settings.autoPace && !this.maxRate && r > 2.5 && r > this.probedOk * 1.1 &&
        performance.now() - this.lastProbe > 60000 &&
        this.hist.filter((p) => Math.abs(p.lr - Math.log(r)) < 0.03).length >= 3) {
      this.probe = { base: r };
      this.lastProbe = performance.now();
      return r * 0.8;
    }
    return r;
  }

  private currentRate(): number {
    return this.lastRate || clamp(this.desiredRate(), RATE_MIN, this.capRate());
  }

  private learnPace(units: number, ms: number, rate: number, probe: Probe | null) {
    if (ms < 400 || units < 3) return;
    const upm = (units / ms) * 60000;
    const kObs = upm / rate;
    if (probe) {
      const near = this.hist.filter((p) => Math.abs(p.lr - Math.log(probe.base)) < 0.03);
      const baseUpm = near.length ? Math.exp(near.reduce((a, p) => a + p.lu, 0) / near.length) : 0;
      const ratio = baseUpm ? upm / baseUpm : 1;
      this.slog('probe', { rate: +rate.toFixed(2), base: +probe.base.toFixed(2), ratio: +ratio.toFixed(2) });
      if (baseUpm && ratio > 0.92) { // 20% less rate, (almost) no less speed: capped
        this.maxRate = rate * 1.02;
        this.k = kObs;
        this.hist = [];
        this.slog('ceiling', { maxRate: +this.maxRate.toFixed(2), topWpm: Math.round(baseUpm / this.upw()), via: 'probe' });
        this.saveCal();
        this.host.onPace();
        return;
      }
      if (baseUpm && ratio < 0.9) this.probedOk = probe.base;
    }
    const ema = (tau: number, seenMs: number) => Math.max(1 - Math.exp(-ms / tau), ms / (seenMs + ms));
    this.upm += ema(K_TAU_MS / 2, this.upmMs) * (upm - this.upm);
    this.upmMs += ms;
    // Ceiling check: rate varied ≥15% but measured speed barely followed (slope < 0.3).
    this.hist.push({ lr: Math.log(rate), lu: Math.log(upm) });
    if (this.hist.length > 10) this.hist.shift();
    if (!this.maxRate && this.hist.length >= 8) {
      const h = this.hist;
      const mx = h.reduce((a, p) => a + p.lr, 0) / h.length;
      const my = h.reduce((a, p) => a + p.lu, 0) / h.length;
      let sxx = 0, sxy = 0;
      for (const p of h) { sxx += (p.lr - mx) ** 2; sxy += (p.lr - mx) * (p.lu - my); }
      const spread = Math.max(...h.map((p) => p.lr)) - Math.min(...h.map((p) => p.lr));
      if (spread >= Math.log(1.15) && sxy / sxx < 0.3) {
        const top = Math.max(...h.map((p) => p.lu));
        const capLr = Math.min(...h.filter((p) => p.lu >= top - Math.log(1.03)).map((p) => p.lr));
        this.maxRate = Math.exp(capLr) * 1.02;
        this.k = Math.exp(top) / Math.exp(capLr);
        this.hist = [];
        this.slog('ceiling', { maxRate: +this.maxRate.toFixed(2), topWpm: Math.round(Math.exp(top) / this.upw()) });
        this.saveCal();
        return;
      }
    }
    if (this.maxRate && rate >= this.maxRate * 0.99) return;
    if (this.kMs >= K_TAU_MS && (kObs < this.k * 0.5 || kObs > this.k * 1.8)) return;
    this.k += ema(K_TAU_MS, this.kMs) * (kObs - this.k);
    this.kMs = Math.min(this.kMs + ms, 10 * K_TAU_MS);
    this.saveCal();
  }

  private saveCal() {
    this.cal.set(this.voiceKey || '', {
      k: Math.round(this.k), ms: Math.round(this.kMs), ...(this.maxRate ? { maxRate: +this.maxRate.toFixed(3) } : {}),
    });
  }

  private actualWpm(): number { return this.upm ? this.upm / this.upw() : 0; }

  private atCeiling(): boolean {
    return this.capRate() < RATE_MAX && this.desiredRate() > this.capRate() * 1.01;
  }

  private resetMeasure(clearReadout: boolean) {
    this.prevEnd = 0;
    if (clearReadout) { this.upm = 0; this.upmMs = 0; }
    this.host.onPace();
  }

  private slog(type: string, data: Record<string, unknown>) {
    this.log.push({ t: Date.now(), type, ...data });
    if (this.log.length > 500) this.log.shift();
  }

  /* ------------------------------------------------------------ speaking */
  private expectMs(count: number): number {
    const voiceWpm = this.k ? (this.k * this.currentRate()) / this.upw() : this.currentRate() * VOICE_BASE_WPM;
    const pace = Math.max(60, Math.min(this.settings.wpm, voiceWpm));
    return (count * 60000) / pace;
  }

  private armWatchdog(token: number, ms: number) {
    clearTimeout(this.watch);
    this.watch = setTimeout(() => {
      if (token === this.token && this.host.playing()) this.recover(`no response for ${(ms / 1000).toFixed(1)} s`);
    }, ms);
  }

  /** Only touches the engine when it's busy (or `force`): Chrome on macOS silently
   *  drops a speak() that follows soon after a cancel(). */
  private stopSpeech(force = false) {
    this.token++;
    clearTimeout(this.restartTimer);
    clearTimeout(this.watch);
    const s = this.synth;
    if (!s) return;
    const busy = !!(s.speaking || s.pending || s.paused);
    if (busy || force) {
      try { s.cancel(); if (s.paused) s.resume(); } catch { /* ignore */ }
      this.cancelledAt = performance.now();
      this.slog('cancel', { busy });
    }
  }

  private recover(reason: string) {
    const src = this.source!;
    const i = this.host.index();
    const word = src.words[i];
    console.warn('Read aloud: recovering from', reason, 'at word', i, JSON.stringify(word));
    this.slog('recover', { reason, i, word, rate: +this.currentRate().toFixed(2) });
    this.stopSpeech(true);
    const now = Date.now();
    this.recoveries = this.recoveries.filter((t) => now - t < RECOVERY_WINDOW_MS);
    this.recoveries.push(now);
    this.lastIssue = { t: now, reason };
    const rate = this.currentRate();
    const eased = rate > 3 && this.uttStarted && !/interrupted|canceled/.test(reason);
    if (eased) this.stallCap = Math.max(2, rate * 0.75); // this session only; not saved
    if (this.recoveries.length >= MAX_RECOVERIES) {
      this.recoveries = [];
      const neverWorked = !this.everStarted;
      this.slog('fallback', { i, neverStarted: neverWorked });
      this.host.onFailed(neverWorked
        ? 'The browser’s speech service isn’t responding, so read aloud was turned off. Fully quit the browser and reopen it — reloading the page isn’t enough.'
        : 'The browser’s voice engine keeps stalling, so read aloud was turned off. Reloading the page usually fixes it — then press V.');
      return;
    }
    if (eased) this.host.notify('Voice struggled at this speed — easing off', 2200);
    this.resetMeasure(true);
    const n = src.words.length;
    if (i >= n - 1) { this.host.onEnd(); return; }
    this.host.setIndex(i + 1); // skip the word it choked on
    this.restartTimer = setTimeout(() => { if (this.host.playing()) this.speakFrom(this.host.index()); }, 250);
  }

  private chunkDone(token: number, end: number) {
    if (token !== this.token || !this.host.playing()) return;
    clearTimeout(this.watch);
    const n = this.source!.words.length;
    if (end >= n - 1) { this.host.onEnd(); return; }
    this.host.setIndex(end + 1);
    this.speakFrom(end + 1, true);
  }

  private speakFrom(i: number, chained = false) {
    const synth = this.synth;
    if (!synth || !this.source) return;
    if (chained) { this.token++; clearTimeout(this.restartTimer); clearTimeout(this.watch); } else this.stopSpeech();
    const token = this.token;
    try {
      this.syncVoice();
      if (!chained) this.prevEnd = 0;
      const { words, flags } = this.source;
      const n = words.length;
      // chunk: a sentence end after ≥12 words, a paragraph end, or 60 words
      let end = i;
      while (end < n - 1 && end - i < 60 && !(flags[end] & FLAG_PARA_END) &&
             !(end - i >= 12 && SENTENCE_END.test(words[end]))) end++;
      let text = '';
      const offs: number[] = [];
      const cumUnits: number[] = [];
      let units = 0;
      for (let k = i; k <= end; k++) {
        offs.push(text.length);
        const s = this.source.spoken ? this.source.spoken(k) : spokenForm(words[k]);
        if (s) text += s + ' ';
        units += unitsOf(s);
        cumUnits.push(units);
      }

      // Nothing speakable (e.g. "* * *"): show it briefly and move on.
      if (!HAS_SPEAKABLE.test(text)) {
        let allSkipped = true;
        for (let k = i; k <= end && allSkipped; k++) if (!(flags[k] & FLAG_SKIP)) allSkipped = false;
        const ms = allSkipped ? 30 : Math.min(1500, ((end - i + 1) * 60000) / this.settings.wpm);
        this.restartTimer = setTimeout(() => this.chunkDone(token, end), ms);
        return;
      }

      const u = new SpeechSynthesisUtterance(text);
      const v = this.pickVoice();
      if (v) { u.voice = v; u.lang = v.lang; }
      u.rate = this.nextRate();
      const probe = this.probe;
      const perWord = 60000 / Math.max(60, Math.min(this.settings.wpm, u.rate * VOICE_BASE_WPM));
      const wordTimeout = Math.max(3000, perWord * 6);
      this.uttStarted = false;
      this.slog('speak', { i, end, rate: +u.rate.toFixed(2), chars: text.length, voice: v ? v.name : '', speaking: synth.speaking, pending: synth.pending, paused: synth.paused });
      const guard = <E>(fn: (e: E) => void) => (e: E) => {
        try { fn(e); } catch (err) {
          console.error(err);
          if (token === this.token && this.host.playing()) this.recover('error: ' + (err as Error).message);
        }
      };
      u.onstart = guard(() => {
        if (token !== this.token) return;
        this.warm = true;
        this.uttStarted = true;
        this.everStarted = true;
        this.uttStart = performance.now();
        this.slog('start', { i });
        this.armWatchdog(token, this.wordEvents ? wordTimeout : this.expectMs(end - i + 1) * 2.5 + 3000);
      });
      u.onboundary = guard((e: SpeechSynthesisEvent) => {
        if (token !== this.token || (e.name && e.name !== 'word')) return;
        let lo = 0, hi = offs.length - 1;
        while (lo < hi) {
          const mid = (lo + hi + 1) >> 1;
          if (offs[mid] <= e.charIndex) lo = mid; else hi = mid - 1;
        }
        this.wordEvents = true;
        this.slog('word', { i: i + lo, w: words[i + lo] });
        if (i + lo !== this.host.index()) this.host.setIndex(i + lo);
        // steady crawl (words arriving far slower than this voice manages): engine trouble
        const elapsed = performance.now() - (this.uttStart || performance.now());
        if (elapsed > 4000 && this.k) {
          const upmSoFar = ((lo ? cumUnits[lo - 1] : 0) / elapsed) * 60000;
          if (upmSoFar < 0.35 * this.k * u.rate) {
            this.recover(`crawling at ${Math.round(upmSoFar / this.upw())} wpm`);
            return;
          }
        }
        this.armWatchdog(token, wordTimeout);
      });
      u.onend = guard(() => {
        if (token !== this.token || !this.host.playing()) return;
        const now = performance.now();
        const from = this.prevEnd || this.uttStart || now;
        this.slog('end', { i: end, units, ms: Math.round(now - from) });
        this.learnPace(units, now - from, u.rate, probe);
        this.prevEnd = now;
        this.host.onPace();
        this.chunkDone(token, end);
      });
      u.onerror = guard((e: SpeechSynthesisErrorEvent) => {
        if (token !== this.token) return; // our own cancel
        this.slog('error', { error: e.error || 'unknown', i: this.host.index() });
        if (e.error === 'not-allowed') { this.host.onBlocked(); return; }
        this.recover(e.error || 'unknown error');
      });
      this.utter = u; // hold a reference (Chrome can drop events for GC'd utterances)
      const start = () => {
        if (token !== this.token) return;
        synth.speak(u);
        this.armWatchdog(token, this.warm ? 3500 : 7000);
      };
      const wait = this.cancelledAt + CANCEL_GAP_MS - performance.now();
      if (wait > 0) this.restartTimer = setTimeout(start, wait); else start();
    } catch (err) {
      console.error(err);
      this.recover('error: ' + (err as Error).message);
    }
  }
}
