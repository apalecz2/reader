/* The Kokoro worker: onnxruntime-web on WebGPU (or WASM), the phonemizer and
 * KokoroCore, off the main thread. The app's worker entry just calls
 * serveKokoroWorker(self). Phonemes come from espeak-ng in WASM, the same call the Python
 * prototype makes (see espeakBackend.ts).
 *
 * Memory. The model (325 MB, fp32) is the app's biggest cost, so it is handled with care:
 *   - the download streams straight into Cache Storage, then is read back once into a
 *     single buffer (never a second copy for the cache);
 *   - that buffer is dropped as soon as the session exists (ORT has its own copy);
 *   - one session per worker: a passage that fails on WebGPU is reported, and the page's
 *     ChainSynth (voice server) or the player's engine fallback takes over. A second
 *     WASM session here would add the model again to a WASM heap that never shrinks.
 * The page terminates the worker to free the memory (WorkerSynth.unload).
 *
 * Requests run one at a time; a cancelled request that hasn't started is dropped. */
import * as ort from 'onnxruntime-web/all';
import { KokoroCore, type ModelRunner, type StyleSource } from './core';
import { createEspeakBackend } from './espeakBackend';
import { KokoroPhonemizer } from './phonemize';
import { isPage, MODEL_MIN_BYTES, type FromWorker, type InitMsg, type LoadStage, type SynthMsg, type ToWorker } from './protocol';
import { encodeWav } from './synth';
import { DURATION_OUTPUT, isEnglishKokoroVoice, SAMPLE_RATE } from './timing';
import { KOKORO_VOCAB } from './vocab';

const CACHE = 'reader-voice-models-v1';
const PROGRESS_STEP = 4e6; // bytes between progress messages

interface Scope {
  postMessage(msg: FromWorker, transfer?: Transferable[]): void;
  addEventListener(type: 'message', fn: (e: MessageEvent<ToWorker>) => void): void;
}

/** espeak-ng's English data (see scripts/make-espeak-en.mjs); bundlers emit it as an asset. */
const ESPEAK_DATA = new URL('../../assets/espeak-en.bin', import.meta.url);

type OnBytes = (loaded: number, total: number) => void;

const openCache = (): Promise<Cache | null> =>
  typeof caches !== 'undefined' ? caches.open(CACHE).catch(() => null) : Promise.resolve(null);

const fileName = (url: string) => decodeURIComponent(url.split('?')[0].replace(/\/+$/, '').split('/').pop() || url);
/** How whoever runs the server installs the voice: for the console, never the page. */
const EXPORT_HINT = 'export them on the server with tools/voice-assets/export.py (README, “Natural voice”)';
export const NOT_INSTALLED = 'The natural voice isn’t installed on the server yet.';
const CANT_DOWNLOAD = 'Couldn’t download the natural voice. Check your internet connection, then try again.';
const CANT_START = 'The natural voice couldn’t start on this device.';

/** A failure worded for the person using the app: shown as it is. Any other error is logged and
 *  reported as CANT_START. */
class Told extends Error {}

/** Why a voice file (fetched, or kept in Cache Storage) can't be used, for the person; null if it can.
 * The technical reason goes to the console. A dev server or an app host answers a missing file with
 * its index.html (200, text/html): never take that for the model, or keep it as if downloaded. */
export function badAsset(r: Response, url: string, minBytes = 0): string | null {
  const name = fileName(url);
  const len = r.headers.get('Content-Length');
  const why = r.status === 404 ? `${name} not found`
    : !r.ok ? `${name}: HTTP ${r.status}`
    : isPage(r) ? `the server sent a web page instead of ${name}`
    : minBytes && len != null && +len < minBytes ? `${name} is only ${len} bytes` : null;
  if (!why) return null;
  console.warn(`Voice files: ${why}; ${EXPORT_HINT}`);
  return r.ok || r.status === 404 ? NOT_INSTALLED : CANT_DOWNLOAD;
}

async function fetchChecked(url: string, minBytes = 0): Promise<Response> {
  let r: Response;
  try {
    r = await fetch(url);
  } catch (e) {
    console.warn(`Voice files: couldn’t fetch ${fileName(url)}:`, e);
    throw new Told(CANT_DOWNLOAD);
  }
  const bad = badAsset(r, url, minBytes);
  if (bad) { void r.body?.cancel().catch(() => {}); throw new Told(bad); }
  return r;
}

/** Has the server a different file than this cached copy? (A new export of the models.) Compared by
 * ETag, else size; unreachable or unsure: no, use the cache. */
export async function stale(url: string, cached: Response): Promise<boolean> {
  try {
    const r = await fetch(url, { method: 'HEAD', cache: 'no-store' });
    if (!r.ok || isPage(r)) return false; // gone from the server, or not a voice file: keep what works
    const tag = r.headers.get('ETag'), mine = cached.headers.get('ETag');
    if (tag && mine) return tag !== mine;
    const len = r.headers.get('Content-Length'), myLen = cached.headers.get('Content-Length');
    return !!len && !!myLen && len !== myLen;
  } catch { return false; }
}

/** Read a response body into one buffer, sized from Content-Length when known. */
async function readBody(r: Response, onBytes?: OnBytes): Promise<ArrayBuffer> {
  const total = +(r.headers.get('Content-Length') || 0);
  if (!r.body) return r.arrayBuffer();
  const reader = r.body.getReader();
  let buf = new Uint8Array(total || 1 << 20);
  let n = 0, lastPost = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    if (n + value.length > buf.length) { // no or wrong Content-Length: grow
      const bigger = new Uint8Array(Math.max(buf.length * 2, n + value.length));
      bigger.set(buf.subarray(0, n));
      buf = bigger;
    }
    buf.set(value, n);
    n += value.length;
    if (onBytes && n - lastPost > PROGRESS_STEP) { lastPost = n; onBytes(n, total); }
  }
  onBytes?.(n, Math.max(total, n));
  return n === buf.length ? buf.buffer : buf.slice(0, n).buffer;
}

/** Can Cache Storage take `bytes` more? (Private windows allow far less than the model.) A
 * failed put loses the streamed download, so it's checked first rather than retried. */
async function roomFor(bytes: number): Promise<boolean> {
  try {
    const est = await (navigator as Navigator & { storage?: StorageManager }).storage?.estimate();
    if (!est?.quota) return true;
    return est.quota - (est.usage ?? 0) > bytes * 1.1;
  } catch { return true; }
}

/** The model, from this device's cache or downloaded into it, as exactly one buffer. */
async function loadModel(url: string, onStage: (stage: LoadStage, loaded: number, total: number) => void): Promise<ArrayBuffer> {
  const cache = await openCache();
  let hit = cache ? await cache.match(url) : undefined;
  // a page kept by mistake (an older dev server's fallback), or a newer export on the server
  if (hit && (badAsset(hit, url, MODEL_MIN_BYTES) || await stale(url, hit))) { await cache!.delete(url); hit = undefined; }
  if (!hit) {
    const r = await fetchChecked(url, MODEL_MIN_BYTES);
    const total = +(r.headers.get('Content-Length') || 0);
    if (cache && r.body && await roomFor(total)) {
      // stream the download to disk, counting bytes, then read it back once
      let loaded = 0, lastPost = 0;
      onStage('download', 0, total);
      const count = new TransformStream<Uint8Array, Uint8Array>({
        transform(chunk, ctl) {
          loaded += chunk.length;
          if (loaded - lastPost > PROGRESS_STEP) { lastPost = loaded; onStage('download', loaded, total); }
          ctl.enqueue(chunk);
        },
      });
      const headers: Record<string, string> = { 'Content-Type': r.headers.get('Content-Type') || 'application/octet-stream' };
      if (total) headers['Content-Length'] = String(total);
      const etag = r.headers.get('ETag');
      if (etag) headers.ETag = etag; // to notice a new export later (stale)
      try {
        await cache.put(url, new Response(r.body.pipeThrough(count), { headers }));
        hit = await cache.match(url);
      } catch (e) {
        console.warn('voice model not cached (storage full?); downloading it into memory instead:', e);
      }
      if (!hit) return readBody(await fetchChecked(url, MODEL_MIN_BYTES), (l, t) => onStage('download', l, t));
    } else {
      onStage('download', 0, total);
      return readBody(r, (l, t) => onStage('download', l, t));
    }
  }
  return readBody(hit, (l, t) => onStage('cache', l, t));
}

/** Small assets (espeak data, voice tables): cached the simple way. */
async function fetchSmall(url: string): Promise<ArrayBuffer> {
  const cache = await openCache();
  const hit = cache && await cache.match(url);
  if (hit && !badAsset(hit, url) && !(await stale(url, hit))) return hit.arrayBuffer();
  const r = await fetchChecked(url);
  if (cache) await cache.put(url, r.clone()).catch((e) => console.warn('not cached:', url, e));
  return r.arrayBuffer();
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

    const progress = (stage: LoadStage, loaded: number, total: number) => post({ type: 'progress', stage, loaded, total });
    // `model` is the only JS copy of the weights: released once the session has its own
    let [model, voiceList, espeak] = await Promise.all([
      loadModel(msg.modelUrl, progress) as Promise<ArrayBuffer | null>,
      fetchChecked(new URL('voices.json', base(msg.voicesUrl)).href).then(async (r) => {
        let list: { voices?: unknown; default?: string };
        const missing = (why: string) => { console.warn(`Voice files: ${why}; ${EXPORT_HINT}`); return new Told(NOT_INSTALLED); };
        try { list = await r.json(); } catch { throw missing('voices.json isn’t a voice list'); }
        if (!Array.isArray(list.voices) || !list.voices.length) throw missing('voices.json lists no voices');
        return list as { voices: string[]; default?: string };
      }),
      fetchSmall(ESPEAK_DATA.href).then(createEspeakBackend),
    ]);
    progress('compile', 0, 1);
    const create = (e: 'webgpu' | 'wasm') => ort.InferenceSession.create(new Uint8Array(model!), { executionProviders: [e], graphOptimizationLevel: 'all', logSeverityLevel: 3 });
    let session: ort.InferenceSession;
    try {
      try {
        session = await create(ep);
      } catch (e) {
        if (ep === 'wasm') throw e;
        console.warn('WebGPU session failed, using WASM:', (e as Error).message);
        ep = 'wasm';
        device = 'WASM (WebGPU failed)';
        session = await create('wasm');
      }
    } catch (e) {
      // a damaged file (an interrupted download): forget it, so the next try downloads it again
      if (!/protobuf|invalid model|model format/i.test(String((e as Error).message || e))) throw e;
      await (await openCache())?.delete(msg.modelUrl);
      throw new Told('The downloaded voice was damaged and has been deleted. It downloads again on the next try.');
    }
    model = null;
    const runner = new OrtRunner(session);

    const tables = new Map<string, Promise<Float32Array>>();
    const styles: StyleSource = {
      table(voice) {
        let t = tables.get(voice);
        if (!t) {
          t = fetchSmall(new URL(`${voice}.f32`, base(msg.voicesUrl)).href).then((b) => new Float32Array(b));
          t.catch(() => tables.delete(voice));
          tables.set(voice, t);
        }
        return t;
      },
    };
    const phonemizer = new KokoroPhonemizer(espeak, Object.keys(KOKORO_VOCAB));
    // Long passes on WebGPU make onnxruntime cache GPU buffers of 64-160 MB each; past ~190
    // tokens one run ballooned the GPU process to ~2 GB and stalled the whole Mac (8 GB).
    core = new KokoroCore(phonemizer, runner, styles, KOKORO_VOCAB, ep === 'webgpu' ? 160 : undefined);
    progress('warmup', 0, 1);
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
          // WAV here, off the page's main thread (and half the bytes of Float32 to transfer)
          const wav = encodeWav(r.audio, SAMPLE_RATE);
          post({ type: 'result', id: job.id, wav, audioS: r.audio.length / SAMPLE_RATE, starts: r.starts, speechS: r.speechS, synthMs: r.synthMs }, [wav]);
        } catch (e) {
          console.error('Voice: a passage failed:', e);
          post({ type: 'error', id: job.id, error: 'The natural voice couldn’t read this passage.' });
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
      init(msg).then(pump, (err) => {
        if (!(err instanceof Told)) console.error('Voice: loading failed:', err);
        post({ type: 'failed', error: err instanceof Told ? err.message : CANT_START });
      });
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
