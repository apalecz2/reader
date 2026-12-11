/* What the natural voice is doing, in words: one description used by the top-bar chip,
 * the loading panel over the reader, the pace readout and Settings, so a wait after
 * pressing Play always says why ("Downloading the voice model · 137 of 325 MB") and how far
 * along it is. */
import { useEffect, useReducer } from 'react';
import { KokoroVoice, type SynthInfo, type VoiceEngine } from '@reader/voice';
import * as player from '../player/player';
import { useReader } from '../state/reader';
import { useSettings } from '../state/settings';

export type VoicePhase = 'none' | 'idle' | 'loading' | 'ready' | 'offline' | 'error';

export interface VoiceStatus {
  phase: VoicePhase;
  /** On this device (a model in a worker), the voice server, or a recording. */
  where: 'device' | 'server' | 'saved' | null;
  /** Short label for the chip ("Voice 42%", "Voice ready"). */
  short: string;
  /** One line for the loading panel and Settings. */
  line: string;
  /** Longer explanation (tooltips). */
  detail: string;
  /** Overall loading progress 0..1 (null = not loading, or no measure). */
  progress: number | null;
  engine: KokoroVoice | null;
}

const MB = (b: number) => Math.round(b / 1e6); // decimal MB, as the model's "325 MB"

const NOT_STORED = ' This browser has no room to store the model (a private window?), so it stays loaded rather than download it again; Settings → Read aloud can unload it.';

/** Rough share of the whole load each stage ends at, so one bar runs 0 → 100% across all steps. */
function overall(info: SynthInfo): number | null {
  const p = info.progress ?? 0;
  switch (info.stage) {
    case 'download': return 0.9 * p;
    case 'cache': return 0.55 * p;
    case 'compile': return info.cached ? 0.65 : 0.92;
    case 'warmup': return info.cached ? 0.88 : 0.97;
    default: return null;
  }
}

export function describe(engine: VoiceEngine | null, unloadAfterMin: number): VoiceStatus {
  if (!(engine instanceof KokoroVoice)) {
    return { phase: 'none', where: null, short: '', line: '', detail: '', progress: null, engine: null };
  }
  if (engine.id === 'kokoro-saved') {
    return {
      phase: 'ready', where: 'saved', engine, short: 'Recording', progress: null,
      line: 'Playing this book’s recording: no voice model needed.',
      detail: 'A recording plays at any pace without loading the voice model. Parts not recorded yet are read by the live natural voice, if this device has one.',
    };
  }
  const [main, ...backups] = engine.sources();
  const info = main.info;
  const where = engine.id === 'kokoro-server' ? 'server' : 'device';
  const backupReady = backups.some((b) => b.info.status === 'ready');
  const gpu = engine.id === 'kokoro-web';
  const idleNote = unloadAfterMin > 0
    ? ` To save memory (about 2 GB while loaded) it unloads after ${unloadAfterMin} min without reading aloud; change this in Settings → Read aloud.`
    : ' It stays loaded (about 2 GB of memory) until you close the tab; Settings → Read aloud can unload it when idle.';
  const base = { where, engine } as const;

  if (where === 'server') {
    switch (info.status) {
      case 'ready': return { ...base, phase: 'ready', short: 'Voice ready', line: `Voice server ready on ${info.device || 'the server'}.`, detail: 'The natural voice is made by your voice server.', progress: null };
      case 'loading': return { ...base, phase: 'loading', short: 'Voice…', line: 'The voice server is loading its model…', detail: 'Reading aloud starts as soon as the server is ready (a few seconds).', progress: null };
      case 'offline': return { ...base, phase: 'offline', short: 'Voice offline', line: 'The voice server isn’t reachable.', detail: 'Check that the reader-voice service is running (or start python3 workers/voice/server.py).', progress: null };
      case 'idle': return info.asleep
        ? { ...base, phase: 'idle', short: 'Voice (sleeping)', line: 'Voice server sleeping: it starts on first use.', detail: 'The server frees its model when nobody listens, so the first words take a few seconds.', progress: null }
        : { ...base, phase: 'idle', short: 'Voice', line: 'Checks the voice server when you press play.', detail: '', progress: null };
      default: return { ...base, phase: 'error', short: 'Voice error', line: info.error || 'The voice server isn’t available.', detail: info.error || '', progress: null };
    }
  }

  switch (info.status) {
    case 'loading': {
      const progress = overall(info);
      let line: string;
      if (info.stage === 'download') {
        line = info.totalBytes
          ? `Downloading the voice model · ${MB(info.loadedBytes ?? 0)} of ${MB(info.totalBytes)} MB`
          : `Downloading the voice model · ${MB(info.loadedBytes ?? 0)} MB`;
      } else if (info.stage === 'cache') line = 'Reading the voice model from this device';
      else if (info.stage === 'compile') line = gpu ? 'Preparing the voice on the GPU' : 'Preparing the voice';
      else if (info.stage === 'warmup') line = 'Warming up the voice';
      else line = 'Starting the voice';
      const first = info.stage === 'download';
      const detail = (first
        ? 'The first time only, the natural voice model (325 MB) downloads and is kept on this device. After that it loads in a few seconds.'
        : 'The natural voice model is loading into memory from this device; this takes a few seconds.')
        + (backupReady ? ' Meanwhile the voice server reads aloud.' : ' Reading aloud starts as soon as it’s ready.');
      return { ...base, phase: 'loading', short: progress != null ? `Voice ${Math.round(progress * 100)}%` : 'Voice…', line, detail, progress };
    }
    case 'ready':
      return {
        ...base, phase: 'ready', short: 'Voice ready',
        line: `Loaded on ${info.device || 'this device'}${info.rtf ? ` · ${info.rtf.toFixed(1)}× realtime` : ''}.`,
        detail: 'The natural voice is loaded and starts at once.' + (info.cached ? idleNote : NOT_STORED), progress: null,
      };
    case 'idle': {
      const line = info.unloaded
        ? info.cached
          ? 'Unloaded to free memory · loads again when you press play (a few seconds).'
          : 'Unloaded to free memory · downloads again (325 MB) when you press play.'
        : info.cached
          ? 'On this device · loads when you press play (a few seconds).'
          : 'Downloads when you first press play (325 MB, once).';
      return { ...base, phase: 'idle', short: info.unloaded ? 'Voice unloaded' : 'Voice not loaded', line, detail: line + idleNote, progress: null };
    }
    default: {
      const msg = info.error || 'The natural voice isn’t available on this device.';
      return { ...base, phase: 'error', short: 'Voice unavailable', line: msg, detail: msg + (backupReady ? ' The voice server reads aloud instead.' : ''), progress: null };
    }
  }
}

/** The engine the reader uses now, or will use on the next play. */
function activeEngine(): VoiceEngine {
  return useReader.getState().playing ? player.currentEngine() : player.pickEngine();
}

/** Live voice status for the reader's natural voice (re-renders on every loading step). */
export function useVoiceStatus(): VoiceStatus & { enabled: boolean } {
  const [, refresh] = useReducer((n: number) => n + 1, 0);
  const enabled = useSettings((s) => s.settings.voice.enabled);
  const engineSetting = useSettings((s) => s.settings.voice.engine);
  const unloadAfterMin = useSettings((s) => s.settings.voice.unloadAfterMin);
  const playing = useReader((s) => s.playing);
  const engine = activeEngine();
  useEffect(() => engine.onVoicesChanged(refresh), [engine]);
  useEffect(() => player.onPace(refresh), []); // engine choice can change (device probe, fallback)
  void engineSetting; void playing;
  return { ...describe(engine, unloadAfterMin), enabled };
}

/** A thin progress bar (indeterminate when `value` is null). */
export function LoadBar({ value }: { value: number | null }) {
  return (
    <div className={'loadbar' + (value == null ? ' indeterminate' : '')} role="progressbar"
      aria-valuemin={0} aria-valuemax={100} aria-valuenow={value == null ? undefined : Math.round(value * 100)}>
      <i style={value == null ? undefined : { width: Math.max(2, Math.round(value * 100)) + '%' }} />
    </div>
  );
}
