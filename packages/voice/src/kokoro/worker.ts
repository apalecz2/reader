/* The Kokoro worker: onnxruntime-web on WebGPU (or WASM), the phonemizer and
 * KokoroCore, off the main thread. The app's worker entry just calls
 * serveKokoroWorker(self). Phonemes come from espeak-ng in WASM, the same call the Python
 * prototype makes (see espeakBackend.ts).
 *
 * The model (325 MB) is downloaded once into Cache Storage, with progress. Requests
 * run one at a time; a cancelled request that hasn't started is dropped. */
import * as ort from 'onnxruntime-web/all';
import { KokoroCore, type ModelRunner, type StyleSource } from './core';
import { createEspeakBackend } from './espeakBackend';
import { KokoroPhonemizer } from './phonemize';
import type { FromWorker, InitMsg, SynthMsg, ToWorker } from './protocol';
import { DURATION_OUTPUT, isEnglishKokoroVoice } from './timing';
import { KOKORO_VOCAB } from './vocab';

const CACHE = 'reader-voice-models-v1';

interface Scope {
  postMessage(msg: FromWorker, transfer?: Transferable[]): void;
  addEventListener(type: 'message', fn: (e: MessageEvent<ToWorker>) => void): void;
}

/** espeak-ng's English data (see scripts/make-espeak-en.mjs); bundlers emit it as an asset. */
const ESPEAK_DATA = new URL('../../assets/espeak-en.bin', import.meta.url);

async function fetchCached(url: string, onProgress?: (loaded: number, total: number) => void): Promise<ArrayBuffer> {
  const cache = typeof caches !== 'undefined' ? await caches.open(CACHE).catch(() => null) : null;
  const hit = cache && await cache.match(url);
  if (hit) return hit.arrayBuffer();
  const r = await fetch(url);
  if (!r.ok) throw new Error(`${url}: HTTP ${r.status}`);
  const total = +(r.headers.get('Content-Length') || 0);
  let buf: ArrayBuffer;
  if (r.body && onProgress) {
    const reader = r.body.getReader();
    const parts: Uint8Array[] = [];
    let loaded = 0, lastPost = 0;
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      parts.push(value);
      loaded += value.length;
      if (loaded - lastPost > 2e6) { lastPost = loaded; onProgress(loaded, total); }
    }
    const all = new Uint8Array(loaded);
    let o = 0;
    for (const p of parts) { all.set(p, o); o += p.length; }
    buf = all.buffer;
  } else buf = await r.arrayBuffer();
  if (cache) {
    await cache.put(url, new Response(buf.slice(0), { headers: { 'Content-Type': r.headers.get('Content-Type') || 'application/octet-stream' } }))
      .catch((e) => console.warn('voice model not cached:', e));
  }
  return buf;
}

class OrtRunner implements ModelRunner {
  private tokName: string;
  constructor(private session: ort.InferenceSession) {
    this.tokName = session.inputNames.includes('input_ids') ? 'input_ids' : 'tokens';
  }
  async run(tokens: number[], style: Float32Array, speed: number) {
    const ids = BigInt64Array.from([0, ...tokens, 0].map(BigInt));
    const feeds: Record<string, ort.Tensor> = {
      [this.tokName]: new ort.Tensor('int64', ids, [1, ids.length]),
      style: new ort.Tensor('float32', style.slice(), [1, 256]),
      speed: new ort.Tensor('float32', Float32Array.from([speed]), [1]),
    };
    const o = await this.session.run(feeds);
    const audio = o[this.session.outputNames[0]].data as Float32Array;
    const raw = o[DURATION_OUTPUT].data as ArrayLike<number | bigint>;
    return { audio: Float32Array.from(audio), dur: Array.from(raw, Number) };
  }
}

/** Runs on the preferred EP; if a run fails there, redoes it on WASM (as tts.py falls back to the CPU). */
class FallbackRunner implements ModelRunner {
  private cpu: Promise<OrtRunner> | null = null;
  failures = 0;
  constructor(private main: OrtRunner, private ep: string, private makeCpu: () => Promise<OrtRunner>) {}
  async run(tokens: number[], style: Float32Array, speed: number) {
    if (this.ep === 'wasm') return this.main.run(tokens, style, speed);
    if (this.failures < 3) {
      try { return await this.main.run(tokens, style, speed); } catch (e) {
        this.failures++;
        console.warn(`Kokoro ${this.ep} failed on a passage (${(e as Error).message}); redoing it on WASM`);
      }
    }
    this.cpu ??= this.makeCpu();
    return (await this.cpu).run(tokens, style, speed);
  }
}

export function serveKokoroWorker(scope: Scope): void {
  let core: KokoroCore | null = null;
  let initMsg: InitMsg | null = null;
  const queue: SynthMsg[] = [];
  const cancelled = new Set<number>();
  let busy = false;
  const post = (m: FromWorker, t?: Transferable[]) => scope.postMessage(m, t);

  async function init(msg: InitMsg) {
    initMsg = msg;
    ort.env.wasm.wasmPaths = msg.ortUrl.endsWith('/') ? msg.ortUrl : msg.ortUrl + '/';
    ort.env.wasm.numThreads = (globalThis as { crossOriginIsolated?: boolean }).crossOriginIsolated ? msg.threads : 1;
    ort.env.logLevel = 'error';

    let ep: 'webgpu' | 'wasm' = msg.prefer;
    let device = '';
    if (ep === 'webgpu') {
      const gpu = (navigator as Navigator & { gpu?: { requestAdapter(): Promise<{ info?: { vendor?: string; architecture?: string } } | null> } }).gpu;
      const adapter = gpu ? await gpu.requestAdapter().catch(() => null) : null;
      if (!adapter) ep = 'wasm';
      else device = ['WebGPU', adapter.info?.vendor, adapter.info?.architecture].filter(Boolean).join(' · ');
    }
    if (ep === 'wasm') device = `WASM · ${ort.env.wasm.numThreads} thread${ort.env.wasm.numThreads === 1 ? '' : 's'}`;

    const [model, voiceList, espeak] = await Promise.all([
      fetchCached(msg.modelUrl, (loaded, total) => post({ type: 'progress', loaded, total, stage: 'download' })),
      fetch(new URL('voices.json', base(msg.voicesUrl)).href).then((r) => {
        if (!r.ok) throw new Error(`voices.json: HTTP ${r.status}`);
        return r.json() as Promise<{ voices: string[]; default?: string }>;
      }),
      fetchCached(ESPEAK_DATA.href).then(createEspeakBackend),
    ]);
    post({ type: 'progress', loaded: 1, total: 1, stage: 'compile' });
    const create = (e: 'webgpu' | 'wasm') => ort.InferenceSession.create(model, { executionProviders: [e], graphOptimizationLevel: 'all', logSeverityLevel: 3 });
    let session: ort.InferenceSession;
    try {
      session = await create(ep);
    } catch (e) {
      if (ep === 'wasm') throw e;
      console.warn('WebGPU session failed, using WASM:', (e as Error).message);
      ep = 'wasm';
      device = 'WASM (WebGPU failed)';
      session = await create('wasm');
    }
    const main = new OrtRunner(session);
    const runner = new FallbackRunner(main, ep, async () => new OrtRunner(await create('wasm')));

    const tables = new Map<string, Promise<Float32Array>>();
    const styles: StyleSource = {
      table(voice) {
        let t = tables.get(voice);
        if (!t) {
          t = fetchCached(new URL(`${voice}.f32`, base(msg.voicesUrl)).href).then((b) => new Float32Array(b));
          t.catch(() => tables.delete(voice));
          tables.set(voice, t);
        }
        return t;
      },
    };
    const phonemizer = new KokoroPhonemizer(espeak, Object.keys(KOKORO_VOCAB));
    core = new KokoroCore(phonemizer, runner, styles, KOKORO_VOCAB);
    // Warm up: the first runs compile shaders and allocate; do it before the reader waits on it.
    const voices = voiceList.voices.filter(isEnglishKokoroVoice);
    const defaultVoice = voiceList.default && voices.includes(voiceList.default) ? voiceList.default : voices[0];
    await core.synth(['Ready.'], defaultVoice, 1, 0);
    await core.synth('The first sentence after loading should not have to wait.'.split(' '), defaultVoice, 1, 0);
    post({ type: 'ready', ep, device, voices, defaultVoice, exactPhonemes: phonemizer.exact });
  }

  async function pump() {
    if (busy || !core) return;
    busy = true;
    try {
      while (queue.length) {
        const job = queue.shift()!;
        if (cancelled.delete(job.id)) { post({ type: 'error', id: job.id, error: 'cancelled', cancelled: true }); continue; }
        try {
          const r = await core.synth(job.words, job.voice, job.speed, job.gapMs);
          post({ type: 'result', id: job.id, audio: r.audio, starts: r.starts, speechS: r.speechS, synthMs: r.synthMs }, [r.audio.buffer]);
        } catch (e) {
          post({ type: 'error', id: job.id, error: String((e as Error).message || e) });
        }
        cancelled.delete(job.id);
      }
    } finally {
      busy = false;
    }
  }

  scope.addEventListener('message', (e) => {
    const msg = e.data;
    if (msg.type === 'init') {
      if (initMsg) return;
      init(msg).then(pump, (err) => post({ type: 'failed', error: String((err as Error).message || err) }));
    } else if (msg.type === 'synth') {
      queue.push(msg);
      pump();
    } else if (msg.type === 'cancel') {
      const k = queue.findIndex((j) => j.id === msg.id);
      if (k >= 0) { queue.splice(k, 1); post({ type: 'error', id: msg.id, error: 'cancelled', cancelled: true }); } else cancelled.add(msg.id);
    }
  });
}

function base(url: string): string {
  const abs = new URL(url, (globalThis as { location?: { href: string } }).location?.href ?? 'http://localhost/');
  return abs.href.endsWith('/') ? abs.href : abs.href + '/';
}
