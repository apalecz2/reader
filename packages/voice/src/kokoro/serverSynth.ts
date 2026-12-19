/* Kokoro on the self-hosted voice server (workers/voice, the focal_voice API):
 *   GET  {base}/api/status → { status, voices, default, device, rtf, timings, … }
 *   POST {base}/api/synth  ← { words, voice, speed, gap, sid, gen, prio }
 *        → WAV, with X-Starts / X-Speech-S / X-Audio-S / X-Synth-Ms / X-Rtf / X-Timing headers
 * The server loads its model on the first request and unloads it when idle ('idle' status:
 * asleep, still usable). 503 while the model loads or the server is busy; 409 when a newer
 * request from the same session replaced it.
 *
 * The voice server sits behind the app's origin (the reader server's or Vite's proxy), which
 * answers 502 (or 500/504) when the voice server isn't running and 502 {status: 'off'} when none is
 * set up. Those, and a 503 whose model failed to load, are "offline": the player moves on rather
 * than waiting on a 503 forever or skipping passage after passage. */
import { DEFAULT_KOKORO_VOICE } from '../clarity';
import { isEnglishKokoroVoice } from './timing';
import { Listeners, OfflineError, StaleError, type SynthAudio, type SynthInfo, type SynthOptions, type SynthRequest, type Synthesizer } from './synth';

const OFFLINE = 'The voice server isn’t responding.';
const NOT_SET_UP = 'No voice server is set up.';
const NOT_A_VOICE_SERVER = 'The voice server can’t be reached. Its address may be wrong.';
/** Longest a request waits through 503s (model loading, queue full) before giving up. */
const MAX_WAIT_MS = 120000;

interface ServerReply { status?: string; error?: string; detail?: string }

async function readReply(r: Response): Promise<ServerReply> {
  try { return await r.json() as ServerReply; } catch { return {}; }
}

/** What an error response from {base} means: a reason the voice server can't be used, or null
 *  (loading or busy: try again shortly). */
function offlineReason(status: number, j: ServerReply): string | null {
  if (j.status === 'off') { console.warn('Voice server:', j.error || 'none set up (READER_VOICE_URL)'); return NOT_SET_UP; }
  if (status === 503) {
    // the voice server's own 503: loading, busy, or its model failed to load
    if (j.status === 'error') { console.warn('Voice server: its model failed to load:', j.detail || j.error); return 'The voice server couldn’t start its voice.'; }
    return null;
  }
  // a gateway answer: the voice server isn't running behind the proxy
  if (status === 502 || status === 504) {
    // the proxy's own words when it gives them ("the voice server at http://… isn’t running (ECONNREFUSED)"): for the console
    if (j.error) console.warn('Voice server:', j.error);
    return 'The voice server isn’t running.';
  }
  return null;
}

export class ServerSynth implements Synthesizer {
  readonly id = 'kokoro-server';
  readonly label = 'Natural voice (voice server)';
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
        if (!r.ok) throw new Error(offlineReason(r.status, await readReply(r)) || OFFLINE);
        let j: { status: string; voices?: string[]; default?: string; device?: string; rtf?: number; error?: string };
        const stranger = () => { console.warn('Voice server: something other than a voice server answers at', this.url('/api/status')); return new Error(NOT_A_VOICE_SERVER); };
        try { j = await r.json(); } catch { throw stranger(); }
        if (!j || typeof j.status !== 'string') throw stranger();
        const voices = (j.voices || []).filter(isEnglishKokoroVoice);
        const asleep = j.status === 'idle';
        this.set({
          status: j.status === 'ready' ? 'ready' : j.status === 'loading' ? 'loading' : asleep ? 'idle' : 'error', asleep,
          voices, defaultVoice: j.default && voices.includes(j.default) ? j.default : voices[0] || DEFAULT_KOKORO_VOICE,
          device: j.device ? `server · ${j.device}` : 'server', rtf: j.rtf || this.state.rtf, error: j.error ? 'The voice server has a problem with its voice.' : undefined,
        });
      } catch (e) {
        const msg = (e as Error).name === 'AbortError' || e instanceof TypeError ? OFFLINE : (e as Error).message || OFFLINE;
        this.set({ status: 'offline', asleep: false, error: msg });
      } finally {
        clearTimeout(t);
        this.checking = null;
      }
      const s = this.state.status;
      // While unreachable, check less and less often (15 s doubling to 5 min): most
      // deployments have no voice server, and each failed check logs a console error.
      this.offlineChecks = s === 'offline' ? this.offlineChecks + 1 : 0;
      const offlineMs = Math.min(300000, 15000 * 2 ** Math.max(0, this.offlineChecks - 1));
      this.schedule(s === 'loading' ? 1000 : s === 'ready' || s === 'idle' ? 30000 : offlineMs);
    })();
    return this.checking;
  }

  private schedule(ms: number) {
    clearTimeout(this.poll);
    this.poll = setTimeout(() => void this.refresh(), ms);
  }

  prepare(): Promise<void> {
    return this.state.status === 'ready' || this.state.asleep ? Promise.resolve() : this.refresh();
  }

  async synth(req: SynthRequest, opts: SynthOptions): Promise<SynthAudio> {
    const body = JSON.stringify({ words: req.words, voice: req.voice, speed: req.speed, gap: req.gapMs, sid: opts.sid, gen: opts.gen, prio: opts.prio });
    const t0 = Date.now();
    for (;;) {
      if (opts.signal.aborted) throw new StaleError();
      let r: Response;
      try {
        // text/plain keeps this a "simple" request: no CORS preflight
        r = await this.fetchImpl(this.url('/api/synth'), { method: 'POST', body, headers: { 'Content-Type': 'text/plain' }, signal: opts.signal });
      } catch (err) {
        if ((err as Error).name === 'AbortError' || opts.signal.aborted) throw new StaleError();
        this.set({ status: 'offline', error: OFFLINE });
        throw new OfflineError(OFFLINE);
      }
      if (r.status === 409) throw new StaleError();
      if (!r.ok) {
        const j = await readReply(r);
        const gone = offlineReason(r.status, j);
        if (gone) {
          this.set({ status: r.status === 503 ? 'error' : 'offline', asleep: false, error: gone });
          this.schedule(15000); // see when it's back
          throw new OfflineError(gone);
        }
        if (r.status === 503) {
          if (Date.now() - t0 > MAX_WAIT_MS) throw new OfflineError('The voice server stayed busy for over two minutes.');
          if (j.status !== 'busy' && this.state.status !== 'loading') this.set({ status: 'loading', asleep: false });
          await new Promise((res) => setTimeout(res, 800));
          continue;
        }
        console.warn('Voice server: a passage failed:', j.error || `HTTP ${r.status}`);
        throw new Error('The voice server couldn’t read this passage.');
      }
      if (/text\/html|json/i.test(r.headers.get('Content-Type') || '')) {
        console.warn('Voice server: something other than a voice server answers at', this.url('/api/synth'));
        throw new OfflineError(NOT_A_VOICE_SERVER);
      }
      let starts: number[];
      try { starts = JSON.parse(r.headers.get('X-Starts') || '[]') as number[]; } catch { throw new Error('The voice server couldn’t read this passage.'); }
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
