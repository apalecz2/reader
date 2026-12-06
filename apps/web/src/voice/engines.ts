/* The app's voice engines and how "Automatic" picks one.
 *
 * Per the voice spike (tools/voice-spike/results/summary.md): Kokoro in the browser on
 * WebGPU matches the Python prototype (≈4× realtime, exact timings), so it's the default
 * where WebGPU is available. Without WebGPU the self-hosted voice server is used; Kokoro
 * on the CPU (WASM, ≈1.7× realtime) only at low speeds; otherwise browser voices. */
import {
  BrowserVoice, ChainSynth, KokoroVoice, ServerSynth, WorkerSynth,
  type CalibrationStore, type VoiceEngine, type VoiceHost,
} from '@reader/voice';
import { getSettings, useSettings } from '../state/settings';

/** Where the browser engine downloads the model and voices (tools/voice-assets/export.py). */
const MODELS_URL = (import.meta.env.VITE_VOICE_MODELS_URL as string | undefined) || '/models/';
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
  serverSynth: ServerSynth;
  all: VoiceEngine[];
}

/** The synthesizers (model workers, the voice server) are shared by every engine set:
 * the player's and the Voice Lab's, so the model loads once.
 *
 * Memory: a loaded model worker holds about 2 GB (docs/performance.md). So at most one is
 * loaded at a time (loading one unloads the other), each unloads after the idle time set
 * in Settings, and switching to an engine that doesn't use it unloads it at once. */
let shared: { serverSynth: ServerSynth; webSynth: WorkerSynth; wasmSynth: WorkerSynth } | null = null;

const idleMs = () => getSettings().voice.unloadAfterMin * 60000;

function sharedSynths() {
  if (shared) return shared;
  const worker = (prefer: 'webgpu' | 'wasm', other: () => WorkerSynth) => new WorkerSynth({
    prefer,
    createWorker: () => new Worker(new URL('./kokoro.worker.ts', import.meta.url), { type: 'module', name: `kokoro-${prefer}` }),
    modelUrl: MODELS_URL + 'kokoro-timed-fp32.onnx',
    voicesUrl: MODELS_URL + 'voices/',
    ortUrl: '/ort/',
    threads: Math.min(4, navigator.hardwareConcurrency || 4),
    idleUnloadMs: idleMs(),
    beforeLoad: () => other().unload(),
  });
  const webSynth: WorkerSynth = worker('webgpu', () => wasmSynth);
  const wasmSynth: WorkerSynth = worker('wasm', () => webSynth);
  shared = { serverSynth: new ServerSynth(getSettings().voice.serverUrl), webSynth, wasmSynth };
  useSettings.subscribe((st, prev) => {
    if (st.settings.voice.unloadAfterMin === prev.settings.voice.unloadAfterMin) return;
    webSynth.setIdleUnload(idleMs());
    wasmSynth.setIdleUnload(idleMs());
  });
  return shared;
}

/** The model workers on this device (for the memory readout). */
export const modelSynths = (): WorkerSynth[] => { const s = sharedSynths(); return [s.webSynth, s.wasmSynth]; };

/** Unload any model `keep` doesn't use (called when the reader switches engines). */
export function releaseUnusedModels(keep: VoiceEngine): void {
  const s = sharedSynths();
  const uses = (w: WorkerSynth) => (keep.id === 'kokoro-web' && w === s.webSynth) || (keep.id === 'kokoro-wasm' && w === s.wasmSynth);
  for (const w of [s.webSynth, s.wasmSynth]) if (!uses(w) && !w.busy()) w.unload(); // busy: the Voice Lab is playing from it
}

export function createEngines(host: VoiceHost, cal: CalibrationStore): Engines {
  const { serverSynth, webSynth, wasmSynth } = sharedSynths();
  const browser = new BrowserVoice(host, cal);
  // A passage that fails on WebGPU is made by the server, if there is one.
  const web = new KokoroVoice(new ChainSynth('kokoro-web', 'Natural voice · this device (WebGPU)', [webSynth, serverSynth]), host, cal);
  const server = new KokoroVoice(new ChainSynth('kokoro-server', 'Natural voice · voice server', [serverSynth]), host, cal);
  const wasm = new KokoroVoice(new ChainSynth('kokoro-wasm', 'Natural voice · this device (CPU, slower)', [wasmSynth]), host, cal);
  return { browser, web, server, wasm, serverSynth, all: [web, server, wasm, browser] };
}

/** The engine "Automatic" resolves to now. `skip` holds engines that failed this session. */
export function autoEngine(e: Engines, skip: Set<string>): VoiceEngine {
  const s = getSettings();
  const usable = (v: VoiceEngine) => !skip.has(v.id) && v.capabilities().available;
  const bigEnough = profile.memoryGB == null || profile.memoryGB >= 4;
  if (profile.webgpu && bigEnough && usable(e.web)) return e.web;
  const st = e.serverSynth.info().status;
  if ((st === 'ready' || st === 'loading') && usable(e.server)) return e.server;
  if (s.reader.wpm <= WASM_AUTO_MAX_WPM && bigEnough && usable(e.wasm)) return e.wasm;
  return e.browser;
}

/** Why Automatic chose what it did (for Settings). */
export function autoReason(e: Engines, chosen: VoiceEngine): string {
  if (chosen === e.web) return `WebGPU available${profile.adapter ? ` (${profile.adapter})` : ''}`;
  if (chosen === e.server) return 'no WebGPU here; the voice server is reachable';
  if (chosen === e.wasm) return `no WebGPU or voice server; pace ≤ ${WASM_AUTO_MAX_WPM} wpm`;
  if (profile.webgpu === null) return 'checking this device…';
  return 'no natural voice available at this pace on this device';
}
