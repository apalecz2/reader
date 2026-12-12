/* The voice engine contract. Every way of reading aloud (browser voices now; Kokoro
 * in the browser, on the server or from a pre-rendered cache later) implements it, so
 * the player, the workspace and the settings never depend on where audio comes from.
 *
 * Speech drives the display: the engine reports which word is being spoken through
 * host.setIndex(), and the player shows it. */

/** What an engine reads: the book's stream plus what it needs for pacing. */
export interface VoiceSource {
  words: string[];
  flags: Uint8Array;
  lang?: string;
  /** Average syllable units per word for this book (core.unitsPerWord). */
  unitsPerWord: number;
  /** What to say for word i under the reading plan (core.spokenAt): '' = silent.
   *  Absent: the printed word's spoken form. Skipped words carry FLAG_SKIP in `flags`. */
  spoken?: (i: number) => string;
  /** Changes when skips or rewordings change (keys audio caches). */
  planVersion?: string;
}

/** Callbacks into the player that owns the engine. */
export interface VoiceHost {
  /** Current word index. */
  index(): number;
  /** The voice reached word i: show it. */
  setIndex(i: number): void;
  /** Whether the player is still playing (engines stop when it isn't). */
  playing(): boolean;
  /** Reached the end of the book. */
  onEnd(): void;
  /** The engine gave up (e.g. repeated stalls); the player should turn read aloud off. */
  onFailed(message: string): void;
  /** The browser refused audio until a user gesture. */
  onBlocked(): void;
  /** A short status message for the user. */
  notify(message: string, ms?: number): void;
  /** Pace readout data changed (actual wpm, ceiling, issues). */
  onPace(): void;
}

export interface VoiceSettings {
  wpm: number;
  /** Engine-specific voice id ('' = automatic). */
  voice: string;
  /** Learn the voice's real speed so the book averages the set wpm. */
  autoPace: boolean;
  /** Longer pauses at sentence and paragraph ends (the reader's smart pauses). */
  smart?: boolean;
  /** Shift words earlier (+) or later (−) in ms, for output latency the browser doesn't know. */
  syncMs?: number;
  /** Natural voice: Kokoro speaks at up to this speed before the browser stretches (default 1.3). */
  kokoroCap?: number;
  /** Natural voice: the browser stretches up to this before Kokoro speeds up further (default 2.4). */
  stretchMax?: number;
  /** Natural voice: scale of the pauses between sentences and paragraphs (default 1). */
  pauseScale?: number;
  /** Natural voice: make several sentences per pass instead of about one (fewer seams; for faster devices). */
  longSegments?: boolean;
}

export interface PaceInfo {
  /** Measured pace, in average-length words per minute for this book (0 = measuring). */
  actualWpm: number;
  /** The voice can't go as fast as the set pace. */
  atCeiling: boolean;
  /** A stall/recovery happened recently: the reason. */
  issue: string | null;
  /** Engine rate multiplier now in use, for tooltips. */
  rate: number;
  /** Waiting on the engine: the model is loading, or the next passage isn't ready. */
  status?: 'loading' | 'buffering' | null;
  /** Engine-specific explanation for the readout's tooltip. */
  detail?: string;
}

export interface VoiceOption { id: string; label: string; lang: string; local: boolean }

export interface VoiceCapabilities {
  /** How word positions are known: exact model timings, engine events, or estimates. */
  wordTiming: 'exact' | 'events' | 'estimate';
  /** Can it run at all in this environment? */
  available: boolean;
  /** Why it can't (when not available). */
  reason?: string;
}

export interface VoiceEngine {
  readonly id: string;
  readonly label: string;
  capabilities(): VoiceCapabilities;
  voices(): VoiceOption[];
  /** Subscribe to voice-list changes; returns an unsubscribe function. */
  onVoicesChanged(fn: () => void): () => void;
  /** Start speaking from the host's current index. */
  start(source: VoiceSource, settings: VoiceSettings): void;
  /** Stop speaking now. */
  stop(): void;
  /** Restart from the host's current index after `delayMs` (debounced: rapid calls coalesce). */
  restart(delayMs: number): void;
  /** Settings changed mid-play (wpm, voice, auto-pace). */
  update(settings: VoiceSettings): void;
  /** Pace readout. */
  pace(): PaceInfo;
  /** Forget learned calibration for the current voice. */
  resetCalibration(): void;
  /** Diagnostic log as text (copyable from Settings). */
  report(): string;
}

/** Persistent per-voice calibration (localStorage in the app, memory in tests). */
export interface CalibrationStore {
  get(voiceKey: string): VoiceCalibration | undefined;
  set(voiceKey: string, cal: VoiceCalibration | undefined): void;
}

export interface VoiceCalibration {
  /** Learned syllables per minute at rate 1. */
  k: number;
  /** Speech time (ms) behind that average. */
  ms: number;
  /** Detected rate ceiling. */
  maxRate?: number;
}
