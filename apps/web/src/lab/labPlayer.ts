/* Playing one passage for the Voice Lab: aloud with a chosen engine and setup (its own
 * engine instances, sharing the player's synthesizers and calibration), or silently
 * as RSVP. The main reader is paused first. Reports each word and the pace achieved. */
import { delayFor, FLAG_PARA_END, unitsPerWord } from '@reader/core';
import type { LabConfig } from '@reader/shared';
import type { VoiceEngine, VoiceHost } from '@reader/voice';
import * as player from '../player/player';
import { getSettings } from '../state/settings';
import { autoEngine, createEngines, type Engines } from '../voice/engines';

export interface PlayResult { ms: number; actualWpm: number }

export interface Playback { promise: Promise<PlayResult>; stop(): void }

let engines: Engines | null = null;
let active: { stop(): void } | null = null;

const host = {
  index: 0, playing: false,
  onWord: (_i: number) => {},
  done: (_e?: Error) => {},
};

const voiceHost: VoiceHost = {
  index: () => host.index,
  setIndex: (i) => { host.index = i; host.onWord(i); },
  playing: () => host.playing,
  onEnd: () => host.done(),
  onFailed: (msg) => host.done(new Error(msg)),
  onBlocked: () => host.done(new Error('The browser blocked audio. Press Play again.')),
  notify: () => {},
  onPace: () => {},
};

function labEngines(): Engines {
  engines ??= createEngines(voiceHost, player.calibration);
  return engines;
}

/** The engine for a config ('auto' = what Automatic picks on this device). */
export function labEngine(id: string): VoiceEngine {
  const e = labEngines();
  if (id === 'auto' || !id) return autoEngine(e, new Set());
  return e.all.find((x) => x.id === id) ?? e.browser;
}

export function labVoices(id: string) { return labEngine(id).voices(); }

const toStream = (text: string) => {
  const words = text.split(/\s+/).filter(Boolean);
  const flags = new Uint8Array(words.length);
  flags[words.length - 1] |= FLAG_PARA_END;
  return { words, flags };
};

/** Play a passage. `config.engine` '' = silent RSVP. */
export function playPassage(text: string, wpm: number, config: LabConfig, onWord: (i: number) => void): Playback {
  active?.stop();
  player.pause();
  const st = toStream(text);
  let t0 = 0, first = 0;
  const mark = (i: number) => { if (!t0) { t0 = performance.now(); first = i; } onWord(i); };
  const result = (): PlayResult => {
    const ms = t0 ? performance.now() - t0 : 0;
    const n = st.words.length - first;
    return { ms, actualWpm: ms > 0 ? Math.round((n / ms) * 60000) : wpm };
  };

  if (!config.engine) {
    // silent: the reader's own timing (smart pauses, pacing curve), one word at a time
    let timer: ReturnType<typeof setTimeout> | undefined, stopped = false;
    const promise = new Promise<PlayResult>((resolve, reject) => {
      const r = { ...getSettings().reader, wpm, ramp: false };
      let i = 0;
      const step = () => {
        if (stopped) return;
        if (i >= st.words.length) { resolve(result()); return; }
        mark(i);
        timer = setTimeout(step, delayFor(st, i++, r, 10));
      };
      active = { stop: () => { stopped = true; clearTimeout(timer); reject(new Error('stopped')); } };
      step();
    });
    return { promise, stop: () => active?.stop() };
  }

  const engine = labEngine(config.engine);
  const promise = new Promise<PlayResult>((resolve, reject) => {
    host.index = 0;
    host.playing = true;
    host.onWord = mark;
    host.done = (e) => {
      host.playing = false;
      engine.stop();
      active = null;
      if (e) reject(e); else resolve(result());
    };
    active = { stop: () => host.done(new Error('stopped')) };
    engine.start({ words: st.words, flags: st.flags, lang: 'en', unitsPerWord: unitsPerWord(st as never) }, {
      wpm, voice: config.voice, autoPace: true, smart: getSettings().reader.smart,
      kokoroCap: config.kokoroCap, stretchMax: config.stretchMax, pauseScale: config.pauseScale,
      syncMs: getSettings().voice.syncMs,
    });
  });
  return { promise, stop: () => active?.stop() };
}

export function stopLab() { active?.stop(); }

/** The Lab closed: stop, and drop the audio its engines cached (the shared model stays loaded). */
export function releaseLab() {
  stopLab();
  for (const e of engines?.all ?? []) (e as VoiceEngine & { clearCache?(): void }).clearCache?.();
}
