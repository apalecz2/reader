/* Messages between the page (WorkerSynth) and the Kokoro worker (serveKokoroWorker). */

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

export interface ProgressMsg { type: 'progress'; loaded: number; total: number; stage: 'download' | 'compile' }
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
  /** 24 kHz mono PCM (transferred). */
  audio: Float32Array;
  starts: number[];
  speechS: number;
  synthMs: number;
}
export interface ErrorMsg { type: 'error'; id: number; error: string; cancelled?: boolean }

export type FromWorker = ProgressMsg | ReadyMsg | FailedMsg | ResultMsg | ErrorMsg;
