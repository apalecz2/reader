/* Kokoro in the browser: the page side of the Kokoro worker. */
import { DEFAULT_KOKORO_VOICE } from '../clarity';
import type { FromWorker, InitMsg, ToWorker } from './protocol';
import { encodeWav, Listeners, StaleError, type SynthAudio, type SynthInfo, type SynthOptions, type SynthRequest, type Synthesizer } from './synth';
import { SAMPLE_RATE } from './timing';

export interface WorkerSynthOptions extends Omit<InitMsg, 'type'> {
  /** Creates the worker (the app owns the bundler-specific `new Worker(new URL(...))`). */
  createWorker: () => Worker;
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

  constructor(private opts: WorkerSynthOptions) {
    this.id = opts.prefer === 'webgpu' ? 'kokoro-web' : 'kokoro-wasm';
    this.label = opts.prefer === 'webgpu' ? 'Kokoro (this device, WebGPU)' : 'Kokoro (this device, CPU)';
  }

  info(): SynthInfo { return this.state; }
  onInfo(fn: () => void) { return this.listeners.add(fn); }

  private set(patch: Partial<SynthInfo>) {
    this.state = { ...this.state, ...patch };
    this.listeners.emit();
  }

  prepare(): Promise<void> {
    if (this.ready) return this.ready;
    this.ready = new Promise<void>((resolve) => {
      let w: Worker;
      try {
        w = this.opts.createWorker();
      } catch (e) {
        this.set({ status: 'unavailable', error: String((e as Error).message || e) });
        resolve();
        return;
      }
      this.worker = w;
      this.set({ status: 'loading', progress: 0, error: undefined });
      w.onmessage = (e: MessageEvent<FromWorker>) => {
        const m = e.data;
        switch (m.type) {
          case 'progress':
            this.set({ progress: m.stage === 'download' ? (m.total ? m.loaded / m.total : 0) : 1 });
            break;
          case 'ready':
            this.set({ status: 'ready', voices: m.voices, defaultVoice: m.defaultVoice, device: m.device, exactPhonemes: m.exactPhonemes, progress: 1 });
            resolve();
            break;
          case 'failed':
            this.set({ status: 'error', error: m.error });
            resolve();
            break;
          case 'result': {
            const p = this.pending.get(m.id);
            if (!p) break;
            this.pending.delete(m.id);
            const audioS = m.audio.length / SAMPLE_RATE;
            if (m.speechS > 1 && m.synthMs > 0) {
              const r = m.speechS / (m.synthMs / 1000);
              this.set({ rtf: this.state.rtf ? this.state.rtf + 0.2 * (r - this.state.rtf) : r });
            }
            const url = URL.createObjectURL(new Blob([encodeWav(m.audio, SAMPLE_RATE)], { type: 'audio/wav' }));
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
        this.set({ status: 'error', error: e.message || 'the voice worker crashed' });
        for (const p of this.pending.values()) p.reject(new Error(this.state.error));
        this.pending.clear();
        resolve();
      };
      const { createWorker: _c, ...init } = this.opts;
      this.post({ type: 'init', ...init });
    });
    return this.ready;
  }

  private post(m: ToWorker) { this.worker?.postMessage(m); }

  async synth(req: SynthRequest, opts: SynthOptions): Promise<SynthAudio> {
    await this.prepare();
    if (opts.signal.aborted) throw new StaleError();
    if (this.state.status !== 'ready') throw new Error(this.state.error || `the voice is ${this.state.status}`);
    const id = this.nextId++;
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
    this.worker?.terminate();
    this.worker = null;
    this.ready = null;
    for (const p of this.pending.values()) p.reject(new StaleError());
    this.pending.clear();
    this.set({ status: 'idle' });
  }
}
