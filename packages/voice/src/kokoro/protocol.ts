/* Messages between the page (WorkerSynth) and the Kokoro worker (serveKokoroWorker). */

/** The model is 325 MB: a file smaller than this (or a web page) is an error page, not the model.
 *  The worker refuses to download it, the page refuses to count it as stored. */
export const MODEL_MIN_BYTES = 1e6;
/** A web page where a voice file should be (an app host's index.html fallback). */
export const isPage = (r: Response): boolean => /text\/html/i.test(r.headers?.get?.('Content-Type') || '');

export interface InitMsg {
  type: 'init';
  /** URL of the timed Kokoro model (fp32: the smaller variants break word timing). */
  modelUrl: string;
  /** Folder holding voices.json and <voice>.f32 style tables. */
  voicesUrl: string;
  /** Folder serving onnxruntime-web's .wasm/.mjs files. */
  ortUrl: string;
  /** Preferred execution provider; falls back to wasm if WebGPU is missing or fails. */
  prefer: 'webgpu' | 'wasm';
  threads: number;
}

export interface SynthMsg {
  type: 'synth';
  id: number;
  words: string[];
  voice: string;
  speed: number;
  gapMs: number;
}

export interface CancelMsg { type: 'cancel'; id: number }

export type ToWorker = InitMsg | SynthMsg | CancelMsg;

/** Steps of loading the voice, in order: fetch the model (from the network, or from this
 * device's cache), create the session (WebGPU shaders / WASM), then a warm-up run. */
export type LoadStage = 'download' | 'cache' | 'compile' | 'warmup';
export interface ProgressMsg { type: 'progress'; stage: LoadStage; loaded: number; total: number }
export interface ReadyMsg {
  type: 'ready';
  ep: 'webgpu' | 'wasm';
  device: string;
  voices: string[];
  defaultVoice: string;
  exactPhonemes: boolean;
}
export interface FailedMsg { type: 'failed'; error: string }
export interface ResultMsg {
  type: 'result';
  id: number;
  /** 16-bit 24 kHz mono WAV, ready to play (transferred). */
  wav: ArrayBuffer;
  /** Length of the audio, seconds. */
  audioS: number;
  starts: number[];
  speechS: number;
  synthMs: number;
}
export interface ErrorMsg { type: 'error'; id: number; error: string; cancelled?: boolean }

export type FromWorker = ProgressMsg | ReadyMsg | FailedMsg | ResultMsg | ErrorMsg;
