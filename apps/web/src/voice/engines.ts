/* The app's voice engines and how "Automatic" picks one.
 *
 * Per the voice spike (tools/voice-spike/results/summary.md): Kokoro in the browser on
 * WebGPU matches the Python prototype (≈4× realtime, exact timings), so it's the default
 * where WebGPU is available. Without WebGPU the self-hosted voice server is used; Kokoro
 * on the CPU (WASM, ≈1.7× realtime) only at low speeds; otherwise browser voices.
 *
 * A recording (a book's natural voice rendered ahead and kept on the reader server) is one more
 * engine, `saved`. It isn't chosen by name: the player uses it whenever a recording is loaded
 * (see player.pickEngine). Recordings are made on this device only, never by the voice server,
 * which is a light fallback on a shared machine. */
import {
  BrowserVoice, ChainSynth, CLARITY, isEnglishKokoroVoice, KokoroVoice, SavedSynth, ServerSynth, WorkerSynth,
  type CalibrationStore, type Synthesizer, type VoiceEngine, type VoiceHost,
} from '@reader/voice';
import { getSettings, useSettings } from '../state/settings';

/** Where the browser engine downloads the model and voices (tools/voice-assets/export.py). */
const MODELS_URL = (import.meta.env.VITE_VOICE_MODELS_URL as string | undefined) || '/models/';
/** The voice server's address ('off': none, as in the cloud build). */
const VOICE_SERVER = (import.meta.env.VITE_VOICE_SERVER as string | undefined) || '/voice-api';
const noVoiceServer: typeof fetch = async () => new Response(JSON.stringify({ status: 'off', error: 'there is no voice server in this version of Reader' }), { status: 502 });
/** Fastest pace the WASM engine is picked for automatically. */
export const WASM_AUTO_MAX_WPM = 250;

export interface DeviceProfile {
  webgpu: boolean | null;     // null = not probed yet
  adapter: string;
  memoryGB: number | null;
  cores: number;
}

const profile: DeviceProfile = {
  webgpu: null, adapter: '',
  memoryGB: (navigator as Navigator & { deviceMemory?: number }).deviceMemory ?? null,
  cores: navigator.hardwareConcurrency || 4,
};
let probing: Promise<DeviceProfile> | null = null;

/** Is WebGPU usable here? (probed once; requestAdapter can take a moment) */
export function probeDevice(): Promise<DeviceProfile> {
  probing ??= (async () => {
    const gpu = (navigator as Navigator & { gpu?: { requestAdapter(): Promise<{ info?: { vendor?: string; architecture?: string } } | null> } }).gpu;
    try {
      const a = gpu ? await gpu.requestAdapter() : null;
      profile.webgpu = !!a;
      profile.adapter = a?.info ? [a.info.vendor, a.info.architecture].filter(Boolean).join(' ') : '';
    } catch {
      profile.webgpu = false;
    }
    return profile;
  })();
  return probing;
}
export const deviceProfile = (): DeviceProfile => profile;

export interface Engines {
  browser: BrowserVoice;
  web: KokoroVoice;
  server: KokoroVoice;
  wasm: KokoroVoice;
  /** Plays the loaded recording (falls back to a live natural voice). */
  saved: KokoroVoice;
  savedSynth: SavedSynth;
  serverSynth: ServerSynth;
  /** Where each natural-voice engine's audio comes from. */
  chains: { web: ChainSynth; server: ChainSynth; wasm: ChainSynth };
  /** WebGPU without the voice-server fallback: what records on this device. */
  recordWeb: ChainSynth;
  /** The engines that can be chosen by name (a loaded recording is used automatically). */
  all: VoiceEngine[];
}

/** The synthesizers (model workers, the voice server) are shared by every engine set:
 * the player's and the Voice Lab's, so the model loads once.
 *
 * Memory: a loaded model worker holds about 2 GB (docs/performance.md). So at most one is
 * loaded at a time (loading one unloads the other), each unloads after the idle time set
 * in the Voice view, and switching to an engine that doesn't use it unloads it at once. */
let shared: { serverSynth: ServerSynth; webSynth: WorkerSynth; wasmSynth: WorkerSynth } | null = null;

const idleMs = () => getSettings().voice.unloadAfterMin * 60000;

/** Automatic CPU threads: leave two cores to the rest of the device (at most 4: more barely helps). */
export const autoThreads = (cores = navigator.hardwareConcurrency || 4): number => Math.max(1, Math.min(4, cores - 2));
/** CPU threads the model may use (the Voice view). */
const cpuThreads = () => getSettings().voice.cpuThreads || autoThreads();

function sharedSynths() {
  if (shared) return shared;
  const worker = (prefer: 'webgpu' | 'wasm', other: () => WorkerSynth) => new WorkerSynth({
    prefer,
    createWorker: () => new Worker(new URL('./kokoro.worker.ts', import.meta.url), { type: 'module', name: `kokoro-${prefer}` }),
    modelUrl: MODELS_URL + 'kokoro-timed-fp32.onnx',
    voicesUrl: MODELS_URL + 'voices/',
    ortUrl: '/ort/',
    threads: cpuThreads(),
    idleUnloadMs: idleMs(),
    beforeLoad: () => other().unload(),
    checkServer: true, // no model on the server: 'unavailable' up front, not a download that fails
  });
  const webSynth: WorkerSynth = worker('webgpu', () => wasmSynth);
  const wasmSynth: WorkerSynth = worker('wasm', () => webSynth);
  // the voice server is proxied on the app's own origin (the reader server, or Vite in development);
  // the cloud build has none (VITE_VOICE_SERVER=off) and reads as a server with no voice server set up
  shared = { serverSynth: VOICE_SERVER === 'off' ? new ServerSynth('/voice-api', noVoiceServer) : new ServerSynth(VOICE_SERVER), webSynth, wasmSynth };
  useSettings.subscribe((st, prev) => {
    const now = st.settings.voice, before = prev.settings.voice;
    if (now.unloadAfterMin !== before.unloadAfterMin) {
      webSynth.setIdleUnload(idleMs());
      wasmSynth.setIdleUnload(idleMs());
    }
    if (now.cpuThreads !== before.cpuThreads) {
      // a loaded model keeps its threads: reload an idle one so the change applies now
      for (const w of [webSynth, wasmSynth]) { w.setThreads(cpuThreads()); if (w.loaded() && !w.busy() && !pinned.has(w)) w.unload(); }
    }
  });
  return shared;
}

/** The model workers on this device (for the memory readout). */
export const modelSynths = (): WorkerSynth[] => { const s = sharedSynths(); return [s.webSynth, s.wasmSynth]; };

/** The voice server's synthesizer (for its status). */
export const serverSynth = (): ServerSynth => sharedSynths().serverSynth;

/** Look again at every voice source (the server's model files, the voice server), clearing earlier
 *  failures: after starting the voice server or exporting the model, without reloading the page. */
export async function recheckVoiceSources(): Promise<void> {
  const s = sharedSynths();
  await Promise.all([s.webSynth.recheck(), s.wasmSynth.recheck(), s.serverSynth.refresh()]);
}

/** Delete the downloaded model from this device (both workers share the file); it downloads again (325 MB) when next needed.
 *  Refused while a model is in use (reading aloud or recording). */
export async function deleteDownloadedModel(): Promise<'deleted' | 'in-use' | 'not-stored'> {
  const s = sharedSynths();
  if ([s.webSynth, s.wasmSynth].some((w) => w.busy() || pinned.has(w))) return 'in-use';
  const gone = await s.webSynth.deleteStored();
  s.wasmSynth.unload();
  await s.wasmSynth.checkCached();
  return gone ? 'deleted' : 'not-stored';
}

/** Models kept loaded whatever the reader plays: one is saving a book's speech. */
const pinned = new Set<Synthesizer>();
const workersOf = (s: Synthesizer): Synthesizer[] => s.parts?.() ?? [s];

/** Keep the models behind `synth` loaded (while saving speech with it), or let them go. */
export function pinModels(synth: Synthesizer, on: boolean): void {
  for (const w of workersOf(synth)) { if (on) pinned.add(w); else pinned.delete(w); }
}

/** Unload any model `keep` doesn't use (called when the reader switches engines). */
export function releaseUnusedModels(keep: VoiceEngine): void {
  const s = sharedSynths();
  const uses = (w: WorkerSynth) => (keep.id === 'kokoro-web' && w === s.webSynth) || (keep.id === 'kokoro-wasm' && w === s.wasmSynth);
  // busy: the Voice Lab is playing from it; pinned: saving speech with it
  for (const w of [s.webSynth, s.wasmSynth]) if (!uses(w) && !w.busy() && !pinned.has(w)) w.unload();
}

/** Free the models behind `synth` now, unless something else is using them. */
export function releaseModels(synth: Synthesizer): void {
  for (const w of workersOf(synth)) if (w instanceof WorkerSynth && !w.busy() && !pinned.has(w)) w.unload();
}

/** The Kokoro voices a recording can be made in (English, as the clarity tests cover). */
const KOKORO_VOICES = Object.keys(CLARITY).filter(isEnglishKokoroVoice).sort();

export function createEngines(host: VoiceHost, cal: CalibrationStore, opts: { savedLive?: () => Synthesizer | null } = {}): Engines {
  const { serverSynth, webSynth, wasmSynth } = sharedSynths();
  const browser = new BrowserVoice(host, cal);
  // A passage that fails on WebGPU is made by the server, if there is one.
  const chains = {
    web: new ChainSynth('kokoro-web', 'Natural voice · this device', [webSynth, serverSynth]),
    server: new ChainSynth('kokoro-server', 'Natural voice · your voice server', [serverSynth]),
    wasm: new ChainSynth('kokoro-wasm', 'Natural voice · this device (slower)', [wasmSynth]),
  };
  const web = new KokoroVoice(chains.web, host, cal);
  const server = new KokoroVoice(chains.server, host, cal);
  const wasm = new KokoroVoice(chains.wasm, host, cal);
  const recordWeb = new ChainSynth('kokoro-web', 'Natural voice · this device', [webSynth]);
  const savedSynth = new SavedSynth({
    live: opts.savedLive ?? (() => null), voices: KOKORO_VOICES,
    missingMessage: 'This part of the book isn’t saved yet, and no natural voice is available here to read it.',
  });
  const saved = new KokoroVoice(savedSynth, host, cal);
  return { browser, web, server, wasm, saved, savedSynth, serverSynth, chains, recordWeb, all: [web, server, wasm, browser] };
}

/** The natural voice's audio source behind an engine (null for browser voices). */
export function chainOf(e: Engines, engine: VoiceEngine): ChainSynth | null {
  return engine === e.web ? e.chains.web : engine === e.server ? e.chains.server : engine === e.wasm ? e.chains.wasm : null;
}

/** What records a book here: this device's natural voice (WebGPU, else the CPU: recording has
 * no deadline). Never the voice server: it shares a small machine with other services. */
export function renderSynth(e: Engines): ChainSynth | null {
  const want = getSettings().voice.engine;
  const bigEnough = profile.memoryGB == null || profile.memoryGB >= 4;
  if (want !== 'kokoro-wasm' && profile.webgpu && bigEnough && e.web.capabilities().available) return e.recordWeb;
  if (bigEnough && e.wasm.capabilities().available) return e.chains.wasm;
  return null;
}

/** Is the voice server there (ready, loading, or asleep until asked)? */
const serverUsable = (e: Engines) => { const i = e.serverSynth.info(); return i.status === 'ready' || i.status === 'loading' || !!i.asleep; };

/** The engine "Automatic" resolves to now. `skip` holds engines that failed this session. */
export function autoEngine(e: Engines, skip: Set<string>): VoiceEngine {
  const s = getSettings();
  const usable = (v: VoiceEngine) => !skip.has(v.id) && v.capabilities().available;
  const bigEnough = profile.memoryGB == null || profile.memoryGB >= 4;
  if (profile.webgpu && bigEnough && usable(e.web)) return e.web;
  if (serverUsable(e) && usable(e.server)) return e.server;
  if (s.reader.wpm <= WASM_AUTO_MAX_WPM && bigEnough && usable(e.wasm)) return e.wasm;
  return e.browser;
}

/** Why Automatic chose what it did (for Settings). */
export function autoReason(e: Engines, chosen: VoiceEngine): string {
  if (chosen === e.saved) return 'a recording of this book is loaded';
  if (chosen === e.web) return 'this device can run it on its graphics card';
  if (chosen === e.server) return 'your voice server is available';
  if (chosen === e.wasm) return `it runs on this device at paces up to ${WASM_AUTO_MAX_WPM} wpm`;
  if (profile.webgpu === null) return 'checking this device…';
  return 'no natural voice available at this pace on this device';
}
