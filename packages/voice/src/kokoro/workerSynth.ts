/* Kokoro in the browser: the page side of the Kokoro worker.
 *
 * A loaded worker holds about 2 GB (the model in ORT's WASM heap, which never shrinks,
 * plus GPU buffers), and terminating it is the only way to get that back. So the worker
 * is unloaded after `idleUnloadMs` without requests, and loads again (from Cache
 * Storage, a few seconds) on the next request. */
import { DEFAULT_KOKORO_VOICE } from '../clarity';
import { isPage, MODEL_MIN_BYTES, type FromWorker, type InitMsg, type ToWorker } from './protocol';
import { Listeners, OfflineError, StaleError, type SynthAudio, type SynthInfo, type SynthOptions, type SynthRequest, type Synthesizer } from './synth';

const MODEL_CACHE = 'reader-voice-models-v1';
/** After a failed load, requests fail at once for this long instead of loading again. */
const RETRY_AFTER_MS = 20000;

/** Not the model: an error page, or a file far too small. */
const notModel = (r: Response) => { const len = r.headers?.get?.('Content-Length'); return isPage(r) || (len != null && +len < MODEL_MIN_BYTES); };

export interface WorkerSynthOptions extends Omit<InitMsg, 'type'> {
  /** Creates the worker (the app owns the bundler-specific `new Worker(new URL(...))`). */
  createWorker: () => Worker;
  /** Unload after this long without a request (ms; 0 = never). Changeable with setIdleUnload. */
  idleUnloadMs?: number;
  /** Called just before the worker starts loading (e.g. to unload another model first). */
  beforeLoad?: () => void;
  /** Ask the server whether it has the model (when this device hasn't): without it the voice is
   *  'unavailable' up front, rather than offering a download that fails. */
  checkServer?: boolean;
}

interface Pending {
  resolve: (a: SynthAudio) => void;
  reject: (e: Error) => void;
  t0: number;
}

export class WorkerSynth implements Synthesizer {
  readonly id: string;
  readonly label: string;
  private worker: Worker | null = null;
  private state: SynthInfo = { status: 'idle', voices: [], defaultVoice: DEFAULT_KOKORO_VOICE, device: '', rtf: 0 };
  private listeners = new Listeners();
  private ready: Promise<void> | null = null;
  private pending = new Map<number, Pending>();
  private nextId = 1;
  private idleMs: number;
  private idleTimer: ReturnType<typeof setTimeout> | undefined;
  /** Settles the load in progress (so an unload mid-load doesn't leave callers waiting). */
  private settleLoad: (() => void) | null = null;
  /** When the last load failed (0 = it didn't). */
  private failedAt = 0;
  /** Loads that failed so far (a recheck that overlaps one leaves its error alone). */
  private failures = 0;

  constructor(private opts: WorkerSynthOptions) {
    this.id = opts.prefer === 'webgpu' ? 'kokoro-web' : 'kokoro-wasm';
    this.label = opts.prefer === 'webgpu' ? 'Natural voice (this device’s graphics)' : 'Natural voice (this device’s processor)';
    this.idleMs = opts.idleUnloadMs ?? 0;
    void this.recheck();
  }

  private modelHref() {
    return new URL(this.opts.modelUrl, (globalThis as { location?: { href: string } }).location?.href ?? 'http://localhost/').href;
  }

  /** Is the model already in Cache Storage? (lets the UI say "loads in a few seconds", not "downloads 325 MB")
   *  An entry that isn't the model (a web page kept by mistake) is deleted. */
  async checkCached(): Promise<boolean> {
    try {
      if (typeof caches === 'undefined') return false;
      const cache = await caches.open(MODEL_CACHE);
      const r = await cache.match(this.modelHref());
      const junk = !!r && notModel(r);
      if (junk) await cache.delete(this.modelHref());
      const hit = !!r && !junk;
      if (hit !== !!this.state.cached) this.set({ cached: hit });
      return hit;
    } catch { return false; }
  }

  /** Does the server have the model for this device to download? null = couldn't tell (offline). */
  private async serverHasModel(): Promise<{ ok: boolean; error?: string } | null> {
    try {
      const ctl = new AbortController();
      const t = setTimeout(() => ctl.abort(), 5000);
      const r = await fetch(this.modelHref(), { method: 'HEAD', cache: 'no-store', signal: ctl.signal }).finally(() => clearTimeout(t));
      if (r.status === 404 || (r.ok && notModel(r))) {
        console.warn('Voice files: the server has no voice model to download (tools/voice-assets/export.py exports it; README, “Natural voice”)');
        return { ok: false, error: 'The natural voice isn’t installed on the server yet.' };
      }
      return r.ok ? { ok: true } : null;
    } catch { return null; }
  }

  /** Look again at whether the voice can load (stored here, or on the server to download), clearing
   *  an earlier failure so the next request tries again. Does nothing while loading or loaded. */
  async recheck(): Promise<void> {
    const failures = this.failures;
    const cached = await this.checkCached();
    if (this.worker || this.ready) return;
    const server = cached || !this.opts.checkServer ? null : await this.serverHasModel();
    if (this.worker || this.ready || this.failures !== failures) return; // a load began, or failed, meanwhile: that's newer news
    if (server && !server.ok) this.set({ status: 'unavailable', error: server.error });
    else if (this.state.status === 'error' || this.state.status === 'unavailable') { this.failedAt = 0; this.set({ status: 'idle', error: undefined }); }
  }

  /** Delete the model stored on this device (unloading it first): the next load downloads it again. */
  async deleteStored(): Promise<boolean> {
    this.unload();
    try {
      if (typeof caches === 'undefined') return false;
      return await (await caches.open(MODEL_CACHE)).delete(this.modelHref());
    } finally {
      await this.checkCached();
    }
  }

  /** Change how long the model stays loaded without requests (0 = always). */
  setIdleUnload(ms: number) {
    this.idleMs = Math.max(0, ms);
    this.touch();
  }

  /** CPU threads for the next load (the loaded model keeps the count it started with). */
  setThreads(n: number) {
    this.opts = { ...this.opts, threads: Math.max(1, Math.round(n)) };
  }

  /** Is the model loaded (or loading) in a worker now? */
  loaded(): boolean { return !!this.worker; }

  /** Requests are in flight (something is playing from it). */
  busy(): boolean { return this.pending.size > 0; }

  /** Restart the idle countdown (on every request; nothing runs while requests are pending). */
  private touch() {
    clearTimeout(this.idleTimer);
    if (!this.idleMs || !this.worker) return;
    this.idleTimer = setTimeout(() => {
      if (this.pending.size || this.state.status !== 'ready') { this.touch(); return; } // busy or still loading
      if (!this.state.cached) return; // not stored on this device (private window?): reloading = a 325 MB download
      this.unload();
    }, this.idleMs);
  }

  /** Free the model's memory now (terminates the worker); the next request loads it again. */
  unload(): void {
    if (!this.worker && !this.ready) return;
    const wasReady = this.state.status === 'ready';
    clearTimeout(this.idleTimer);
    this.worker?.terminate();
    this.worker = null;
    this.ready = null;
    for (const p of this.pending.values()) p.reject(new StaleError());
    this.pending.clear();
    const settle = this.settleLoad;
    this.settleLoad = null;
    this.set({ status: 'idle', stage: undefined, progress: undefined, loadedBytes: undefined, totalBytes: undefined, unloaded: wasReady || this.state.unloaded });
    settle?.();
    void this.checkCached();
  }

  info(): SynthInfo { return this.state; }
  onInfo(fn: () => void) { return this.listeners.add(fn); }

  private set(patch: Partial<SynthInfo>) {
    this.state = { ...this.state, ...patch };
    this.listeners.emit();
  }

  prepare(): Promise<void> {
    if (this.ready) return this.ready;
    this.opts.beforeLoad?.();
    this.ready = new Promise<void>((done) => {
      const resolve = () => { this.settleLoad = null; done(); };
      this.settleLoad = resolve;
      let w: Worker;
      try {
        w = this.opts.createWorker();
      } catch (e) {
        console.error('Voice: couldn’t start its worker:', e);
        this.set({ status: 'unavailable', error: 'The natural voice can’t run in this browser.' });
        resolve();
        return;
      }
      this.worker = w;
      this.set({ status: 'loading', stage: this.state.cached ? 'cache' : 'download', progress: 0, loadedBytes: 0, totalBytes: undefined, error: undefined });
      w.onmessage = (e: MessageEvent<FromWorker>) => {
        const m = e.data;
        switch (m.type) {
          case 'progress': {
            const bytes = m.stage === 'download' || m.stage === 'cache';
            this.set({
              stage: m.stage, progress: m.total ? Math.min(1, m.loaded / m.total) : 0,
              loadedBytes: bytes ? m.loaded : undefined, totalBytes: bytes ? m.total || undefined : undefined,
              cached: m.stage === 'cache' ? true : this.state.cached,
            });
            break;
          }
          case 'ready':
            this.set({
              status: 'ready', voices: m.voices, defaultVoice: m.defaultVoice, device: m.device, exactPhonemes: m.exactPhonemes,
              progress: 1, stage: undefined, loadedBytes: undefined, totalBytes: undefined, unloaded: false,
            });
            void this.checkCached();
            this.touch();
            resolve();
            break;
          case 'failed':
            this.loadFailed(w, m.error);
            resolve();
            break;
          case 'result': {
            const p = this.pending.get(m.id);
            if (!p) break;
            this.pending.delete(m.id);
            const audioS = m.audioS;
            if (m.speechS > 1 && m.synthMs > 0) {
              const r = m.speechS / (m.synthMs / 1000);
              this.set({ rtf: this.state.rtf ? this.state.rtf + 0.2 * (r - this.state.rtf) : r });
            }
            const url = URL.createObjectURL(new Blob([m.wav], { type: 'audio/wav' }));
            p.resolve({ url, starts: m.starts, speechS: m.speechS, audioS, synthMs: m.synthMs, exact: true });
            break;
          }
          case 'error': {
            const p = this.pending.get(m.id);
            if (!p) break;
            this.pending.delete(m.id);
            p.reject(m.cancelled ? new StaleError() : new Error(m.error));
            break;
          }
        }
      };
      w.onerror = (e) => {
        console.error('Voice: the worker crashed:', e.message);
        this.loadFailed(w, 'The natural voice stopped unexpectedly. It tries again the next time you press play.');
        for (const p of this.pending.values()) p.reject(new Error(this.state.error));
        this.pending.clear();
        resolve();
      };
      const { createWorker: _c, idleUnloadMs: _i, beforeLoad: _b, ...init } = this.opts; // functions can't be posted
      this.post({ type: 'init', ...init });
    });
    return this.ready;
  }

  /** Loading failed (or the worker crashed): free it, and let a later request or recheck try again. */
  private loadFailed(w: Worker, error: string) {
    w.terminate(); // free whatever it allocated before failing
    if (this.worker !== w) return; // an old worker, already replaced
    this.worker = null;
    this.ready = null;
    this.failedAt = Date.now();
    this.failures++;
    clearTimeout(this.idleTimer);
    this.set({ status: 'error', error, stage: undefined, progress: undefined, loadedBytes: undefined, totalBytes: undefined });
    void this.checkCached();
  }

  private post(m: ToWorker) { this.worker?.postMessage(m); }

  async synth(req: SynthRequest, opts: SynthOptions): Promise<SynthAudio> {
    // failed a moment ago (or the server has no model): say so now rather than loading again per passage
    const blocked = this.state.status === 'unavailable' || (this.state.status === 'error' && Date.now() - this.failedAt < RETRY_AFTER_MS);
    if (blocked && !this.ready) throw new OfflineError(this.state.error || 'The natural voice couldn’t load on this device.');
    await this.prepare();
    if (opts.signal.aborted) throw new StaleError();
    if (this.state.status === 'idle') { // unloaded while it was loading: load again
      await this.prepare();
      if (opts.signal.aborted) throw new StaleError();
    }
    if (this.state.status !== 'ready') throw new OfflineError(this.state.error || `The natural voice is ${this.state.status}.`);
    const id = this.nextId++;
    this.touch();
    return new Promise<SynthAudio>((resolve, reject) => {
      this.pending.set(id, { resolve, reject, t0: performance.now() });
      const onAbort = () => {
        if (!this.pending.has(id)) return;
        this.post({ type: 'cancel', id });
      };
      opts.signal.addEventListener('abort', onAbort, { once: true });
      this.post({ type: 'synth', id, words: req.words, voice: req.voice, speed: req.speed, gapMs: req.gapMs });
    });
  }

  dispose(): void {
    this.unload();
  }
}
