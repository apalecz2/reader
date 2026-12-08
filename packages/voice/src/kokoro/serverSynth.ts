/* Kokoro on the self-hosted voice server (workers/voice, the focal_voice API):
 *   GET  {base}/api/status → { status, voices, default, device, rtf, timings, … }
 *   POST {base}/api/synth  ← { words, voice, speed, gap, sid, gen, prio }
 *        → WAV, with X-Starts / X-Speech-S / X-Audio-S / X-Synth-Ms / X-Rtf / X-Timing headers
 * The server loads its model on the first request and unloads it when idle ('idle' status:
 * asleep, still usable). 503 while the model loads or the server is busy; 409 when a newer
 * request from the same session replaced it. */
import { DEFAULT_KOKORO_VOICE } from '../clarity';
import { isEnglishKokoroVoice } from './timing';
import { Listeners, OfflineError, StaleError, type SynthAudio, type SynthInfo, type SynthOptions, type SynthRequest, type Synthesizer } from './synth';

export class ServerSynth implements Synthesizer {
  readonly id = 'kokoro-server';
  readonly label = 'Kokoro (voice server)';
  private state: SynthInfo = { status: 'idle', voices: [], defaultVoice: DEFAULT_KOKORO_VOICE, device: '', rtf: 0 };
  private listeners = new Listeners();
  private poll: ReturnType<typeof setTimeout> | undefined;
  private checking: Promise<void> | null = null;
  private offlineChecks = 0;

  constructor(private base: string, private fetchImpl: typeof fetch = (...a) => fetch(...a)) {}

  /** Change the server address (Settings). */
  setBase(base: string) {
    if (base === this.base) return;
    this.base = base;
    this.set({ status: 'idle', voices: [], device: '', rtf: 0 });
    void this.refresh();
  }

  info(): SynthInfo { return this.state; }
  onInfo(fn: () => void) { return this.listeners.add(fn); }

  private set(patch: Partial<SynthInfo>) {
    this.state = { ...this.state, ...patch };
    this.listeners.emit();
  }

  private url(path: string) { return this.base.replace(/\/+$/, '') + path; }

  /** Check the server now; keeps polling (closely while it loads, rarely when ready). */
  refresh(): Promise<void> {
    if (this.checking) return this.checking;
    clearTimeout(this.poll);
    this.checking = (async () => {
      const ctl = new AbortController();
      const t = setTimeout(() => ctl.abort(), 2500);
      try {
        const r = await this.fetchImpl(this.url('/api/status'), { signal: ctl.signal, cache: 'no-store' });
        if (!r.ok) throw new Error('HTTP ' + r.status);
        const j = await r.json() as { status: string; voices?: string[]; default?: string; device?: string; rtf?: number; error?: string };
        const voices = (j.voices || []).filter(isEnglishKokoroVoice);
        const asleep = j.status === 'idle';
        this.set({
          status: j.status === 'ready' ? 'ready' : j.status === 'loading' ? 'loading' : asleep ? 'idle' : 'error', asleep,
          voices, defaultVoice: j.default && voices.includes(j.default) ? j.default : voices[0] || DEFAULT_KOKORO_VOICE,
          device: j.device ? `server · ${j.device}` : 'server', rtf: j.rtf || this.state.rtf, error: j.error || undefined,
        });
      } catch {
        this.set({ status: 'offline', asleep: false, error: 'The voice server isn’t responding.' });
      } finally {
        clearTimeout(t);
        this.checking = null;
      }
      const s = this.state.status;
      // While unreachable, check less and less often (15 s doubling to 5 min): most
      // deployments have no voice server, and each failed check logs a console error.
      this.offlineChecks = s === 'offline' ? this.offlineChecks + 1 : 0;
      const offlineMs = Math.min(300000, 15000 * 2 ** Math.max(0, this.offlineChecks - 1));
      this.poll = setTimeout(() => void this.refresh(), s === 'loading' ? 1000 : s === 'ready' || s === 'idle' ? 30000 : offlineMs);
    })();
    return this.checking;
  }

  prepare(): Promise<void> {
    return this.state.status === 'ready' || this.state.asleep ? Promise.resolve() : this.refresh();
  }

  async synth(req: SynthRequest, opts: SynthOptions): Promise<SynthAudio> {
    const body = JSON.stringify({ words: req.words, voice: req.voice, speed: req.speed, gap: req.gapMs, sid: opts.sid, gen: opts.gen, prio: opts.prio });
    for (;;) {
      if (opts.signal.aborted) throw new StaleError();
      let r: Response;
      try {
        // text/plain keeps this a "simple" request: no CORS preflight
        r = await this.fetchImpl(this.url('/api/synth'), { method: 'POST', body, headers: { 'Content-Type': 'text/plain' }, signal: opts.signal });
      } catch (err) {
        if ((err as Error).name === 'AbortError' || opts.signal.aborted) throw new StaleError();
        this.set({ status: 'offline' });
        throw new OfflineError('The voice server isn’t responding.');
      }
      if (r.status === 409) throw new StaleError();
      if (r.status === 503) {
        this.set({ status: 'loading', asleep: false });
        await new Promise((res) => setTimeout(res, 800));
        continue;
      }
      if (!r.ok) {
        let msg = 'HTTP ' + r.status;
        try { msg = (await r.json()).error || msg; } catch { /* not JSON */ }
        throw new Error(msg);
      }
      const starts = JSON.parse(r.headers.get('X-Starts') || '[]') as number[];
      const blob = await r.blob();
      if (opts.signal.aborted) throw new StaleError();
      const rtf = +(r.headers.get('X-Rtf') || 0);
      if (this.state.status !== 'ready' || (rtf && rtf !== this.state.rtf)) this.set({ status: 'ready', asleep: false, ...(rtf ? { rtf } : {}) });
      return {
        url: URL.createObjectURL(blob), starts,
        speechS: +(r.headers.get('X-Speech-S') || 0), audioS: +(r.headers.get('X-Audio-S') || 0),
        synthMs: +(r.headers.get('X-Synth-Ms') || 0), cached: r.headers.get('X-Cached') === '1',
        exact: r.headers.get('X-Timing') === 'exact',
      };
    }
  }

  dispose(): void { clearTimeout(this.poll); }
}
