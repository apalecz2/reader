/* Synthesizers: where Kokoro audio comes from. The scheduler (KokoroVoice) doesn't
 * care whether a segment is made in a browser worker, by the self-hosted voice server
 * or read from a cache: each returns playable audio plus every word's start time. */

export interface SynthRequest {
  /** Words already in spoken form ('' = silent word: it starts with the next one). */
  words: string[];
  voice: string;
  /** Kokoro's own speaking speed (the browser's playback rate does the rest). */
  speed: number;
  /** Silence appended after the speech, in ms of audio. */
  gapMs: number;
}

export interface SynthAudio {
  /** Playable audio (object URL of a WAV). The scheduler revokes it when evicted. */
  url: string;
  /** Start of each requested word, in seconds of audio. */
  starts: number[];
  /** Where speech ends (the gap follows). */
  speechS: number;
  /** Total length including the gap. */
  audioS: number;
  synthMs: number;
  /** Starts come from the model's durations (not estimated). */
  exact: boolean;
  cached?: boolean;
  /** The audio was made at this Kokoro speed whatever was asked (saved speech): the
   *  scheduler reaches the set pace by stretching it rather than asking again. */
  fixedKs?: number;
  /** There is no audio for this passage (e.g. that part of the book isn't saved and no live
   *  voice can make it): a placeholder. Playback stops when it reaches it, with this reason. */
  unavailable?: string;
}

export type SynthStatus = 'idle' | 'loading' | 'ready' | 'offline' | 'error' | 'unavailable';

export interface SynthInfo {
  status: SynthStatus;
  voices: string[];
  defaultVoice: string;
  /** Where it runs, for the readout ("WebGPU · apple metal-3", "server · CoreML"…). */
  device: string;
  /** Measured synthesis speed, in seconds of audio per second (0 = not yet known). */
  rtf: number;
  /** Progress 0..1 of the current loading stage (browser engine). */
  progress?: number;
  /** What loading is doing now (browser engine, status 'loading'). */
  stage?: 'download' | 'cache' | 'compile' | 'warmup';
  /** Bytes of the model read so far and in all, during 'download' / 'cache'. */
  loadedBytes?: number;
  totalBytes?: number;
  /** The model is already stored on this device (loading needs no download). */
  cached?: boolean;
  /** The model was unloaded to free memory; it loads again on the next play. */
  unloaded?: boolean;
  /** Voice server: reachable, with its model unloaded until a request comes (status 'idle'). */
  asleep?: boolean;
  /** Phonemes match the Python prototype exactly (see phonemize.ts). */
  exactPhonemes?: boolean;
  error?: string;
}

export interface SynthOptions {
  signal: AbortSignal;
  /** 0 = needed now (the segment about to play), 1 = buffering ahead. */
  prio: number;
  /** Session and generation, so a server can drop work for a seek that moved on. */
  sid: string;
  gen: number;
}

/** Thrown when a request was superseded (seek, stop): not an error to report. */
export class StaleError extends Error {
  constructor() { super('stale'); this.name = 'StaleError'; }
}

/** The synthesizer can't be reached at all (the player should stop using it). */
export class OfflineError extends Error {
  readonly offline = true;
}

export interface Synthesizer {
  readonly id: string;
  readonly label: string;
  info(): SynthInfo;
  /** Subscribe to info changes; returns an unsubscribe function. */
  onInfo(fn: () => void): () => void;
  /** Start loading (model download, server check). Idempotent; resolves when usable or failed. */
  prepare(): Promise<void>;
  synth(req: SynthRequest, opts: SynthOptions): Promise<SynthAudio>;
  /** Free resources (worker, sessions). */
  dispose?(): void;
  /** Free the model's memory now; the next request loads it again (browser engines). */
  unload?(): void;
  /** The synthesizers behind this one, in order of preference (a chain); else absent. */
  parts?(): Synthesizer[];
}

/* ------------------------------------------------------------ helpers */
/** 16-bit PCM mono WAV. */
export function encodeWav(samples: Float32Array, sampleRate: number): ArrayBuffer {
  const n = samples.length;
  const buf = new ArrayBuffer(44 + n * 2);
  const v = new DataView(buf);
  const str = (o: number, s: string) => { for (let i = 0; i < s.length; i++) v.setUint8(o + i, s.charCodeAt(i)); };
  str(0, 'RIFF'); v.setUint32(4, 36 + n * 2, true); str(8, 'WAVE'); str(12, 'fmt ');
  v.setUint32(16, 16, true); v.setUint16(20, 1, true); v.setUint16(22, 1, true);
  v.setUint32(24, sampleRate, true); v.setUint32(28, sampleRate * 2, true); v.setUint16(32, 2, true);
  v.setUint16(34, 16, true); str(36, 'data'); v.setUint32(40, n * 2, true);
  for (let i = 0; i < n; i++) {
    const s = Math.max(-1, Math.min(1, samples[i]));
    v.setInt16(44 + i * 2, Math.round(s * 32767), true);
  }
  return buf;
}

/** Silent WAV of `sec` seconds (low rate: it only has to take time). */
export function silentWav(sec: number): Blob {
  return new Blob([encodeWav(new Float32Array(Math.max(1, Math.round(sec * 8000))), 8000)], { type: 'audio/wav' });
}

/** Tiny listener set used by synthesizers and engines. */
export class Listeners {
  private set = new Set<() => void>();
  add(fn: () => void): () => void { this.set.add(fn); return () => this.set.delete(fn); }
  emit(): void { for (const fn of this.set) { try { fn(); } catch (e) { console.error(e); } } }
}
