/* The playback controller: silent RSVP timing or a voice engine, navigation, wake
 * lock and position saving. It owns no UI; panels read the reader store and call
 * these functions (directly or through commands). Ported from the playback parts
 * of prototypes/focal_reader/js/app.js. */
import {
  chunkAt, chunkDelay, rampWpm, nextShown, prevShown, spokenAt, nextChapter as nextChapterIdx, nextParagraph as nextParaIdx, nextSentence as nextSentIdx,
  prevChapter as prevChapterIdx, prevParagraph as prevParaIdx, prevSentence as prevSentIdx, unitsPerWord,
} from '@reader/core';
import { KokoroVoice, type CalibrationStore, type PaceInfo, type VoiceCalibration, type VoiceEngine, type VoiceHost } from '@reader/voice';
import { syncPosition } from '../library/library';
import { setIndexState, toast, useReader } from '../state/reader';
import { hud } from '../state/notify';
import { getSettings, useSettings } from '../state/settings';
import { autoEngine, chainOf, createEngines, modelSynths, pinModels, probeDevice, recheckVoiceSources, releaseModels, releaseUnusedModels, renderSynth } from '../voice/engines';
import { hasSaved, installSavedSpeech } from '../voice/savedSpeech';
import { getPlan, useClean } from '../state/clean';

/* ------------------------------------------------------------ voice engines */
const CAL_KEY = 'reader:voiceCal';
export const calibration: CalibrationStore = {
  get(k) {
    try { return (JSON.parse(localStorage.getItem(CAL_KEY) || '{}') as Record<string, VoiceCalibration>)[k]; } catch { return undefined; }
  },
  set(k, v) {
    try {
      const all = JSON.parse(localStorage.getItem(CAL_KEY) || '{}');
      if (v) all[k] = v; else delete all[k];
      localStorage.setItem(CAL_KEY, JSON.stringify(all));
    } catch { /* storage unavailable */ }
  },
};

type PaceListener = (p: PaceInfo | null) => void;
const paceListeners = new Set<PaceListener>();
export function onPace(fn: PaceListener): () => void { paceListeners.add(fn); return () => paceListeners.delete(fn); }
function emitPace() {
  const p = voiceActive() ? engine.pace() : null;
  for (const fn of paceListeners) fn(p);
}

const host: VoiceHost = {
  index: () => useReader.getState().index,
  setIndex: (i) => setIndex(i),
  playing: () => useReader.getState().playing && voiceActive(),
  onEnd: () => { pause(); toast('End of book', 1800); },
  onFailed: (msg) => engineFailed(msg),
  onBlocked: () => { pause(); toast('The browser blocked audio. Press play to allow it.', 3000); },
  notify: (msg, ms) => toast(msg, ms),
  onPace: () => emitPace(),
};

/** Engine registry: Kokoro in the browser (WebGPU / CPU), on the voice server, a loaded recording, and browser voices.
 * A recording falls back to the natural voice the settings would otherwise use, for parts not recorded. */
const set = createEngines(host, calibration, { savedLive: () => chainOf(set, pickLiveEngine()) });
const engines: Record<string, VoiceEngine> = Object.fromEntries(set.all.map((e) => [e.id, e]));
let engine: VoiceEngine = set.browser;
/** Engines that gave up this session: Automatic skips them. */
const failedEngines = new Set<string>();

export function voiceEngines(): VoiceEngine[] { return set.all; }
export function currentEngine(): VoiceEngine { return engine; }
export const engineSet = () => set;

/** The live engine the current settings select (Automatic resolved). */
function pickLiveEngine(): VoiceEngine {
  const want = getSettings().voice.engine;
  if (want === 'auto') return autoEngine(set, failedEngines);
  return engines[want] || set.browser;
}

/** The engine to play with: the loaded recording when it has something in it (it reads any part
 * not recorded yet live), else the live engine the settings select. */
export function pickEngine(): VoiceEngine {
  const live = pickLiveEngine();
  const v = getSettings().voice;
  const savedOk = !failedEngines.has(set.saved.id) && hasSaved() && (v.engine === 'auto' || live !== set.browser);
  return savedOk ? set.saved : live;
}

const isKokoro = (e: VoiceEngine) => e !== set.browser;

/** "Natural voice · … isn’t available: <reason>." */
function unavailableMsg(e: VoiceEngine, still = false): string {
  const why = e.capabilities().reason;
  return `${e.label} ${still ? 'still ' : ''}isn’t available${why ? `: ${why.replace(/[.\s]*$/, '')}` : ''}.`;
}

function voiceActive(): boolean {
  return getSettings().voice.enabled && engine.capabilities().available;
}

function voiceSettings(e: VoiceEngine = engine) {
  const s = getSettings();
  return {
    wpm: s.reader.wpm, voice: isKokoro(e) ? s.voice.kokoroVoice : s.voice.voice, autoPace: s.voice.autoPace,
    smart: s.reader.smart, syncMs: s.voice.syncMs,
    kokoroCap: s.voice.kokoroCap, stretchMax: s.voice.stretchMax, pauseScale: s.voice.pauseScale,
    longSegments: s.voice.longSegments,
  };
}

/** An engine gave up. Automatic moves on to the next choice; a chosen engine turns read aloud off. */
function engineFailed(msg: string) {
  const failed = engine;
  if (failed === set.saved) {
    // reached a part that isn't saved (and nothing could make it live): carry on with the live engine
    failedEngines.add(failed.id);
    const was = useReader.getState().playing;
    if (was) pause();
    engine = pickEngine();
    if (engine === set.browser && getSettings().voice.engine !== 'auto') { setVoiceEnabled(false); toast(msg, 6000); return; }
    toast(`${msg} Continuing with: ${engine.label}.`, 6000);
    if (was) play();
    return;
  }
  if (getSettings().voice.engine === 'auto' && failed !== set.browser) {
    failedEngines.add(failed.id);
    const was = useReader.getState().playing;
    if (was) pause();
    engine = pickEngine();
    releaseUnusedModels(engine);
    toast(`${msg} Switching to: ${engine.label}.`, 6000);
    if (was) play();
    return;
  }
  setVoiceEnabled(false);
  toast(msg, 9000);
}

/* ------------------------------------------------------------ RSVP timing */
const T = { timer: 0 as ReturnType<typeof setTimeout> | 0, nextAt: 0, sinceStart: 0, lastSave: 0 };

function book() { return useReader.getState().book; }

/** What is read: the book's words with the reading plan's flags (skips) when there is one. */
export function stream() {
  const b = book();
  if (!b) return null;
  const plan = getPlan();
  return plan && plan.words === b.words ? { words: b.words, flags: plan.flags, plan } : { words: b.words, flags: b.flags, plan: null };
}

function voiceSource() {
  const b = book()!, st = stream()!;
  const plan = st.plan;
  return {
    words: b.words, flags: st.flags, lang: b.lang, unitsPerWord: unitsPerWord(b),
    spoken: plan ? (k: number) => spokenAt(plan, k) : undefined, planVersion: plan?.version,
  };
}

/** How words are grouped on screen (1 word = no chunks). */
export function chunkOptions() {
  const r = getSettings().reader;
  return { size: r.chunkSize, phrase: r.chunkPhrase };
}

/** Time to show what's on screen from word i: the rest of its chunk. */
function shownDelay(b: NonNullable<ReturnType<typeof stream>>, i: number): number {
  const end = chunkAt(b, i, chunkOptions())[1];
  return chunkDelay(b, i, end, getSettings().reader, T.sinceStart);
}

function schedule() {
  const b = stream();
  if (!b) return;
  clearTimeout(T.timer);
  T.nextAt = performance.now() + shownDelay(b, useReader.getState().index);
  T.timer = setTimeout(tick, Math.max(0, T.nextAt - performance.now()));
}

function tick() {
  const s = useReader.getState();
  const b = stream();
  if (!s.playing || !b) return;
  const end = chunkAt(b, s.index, chunkOptions())[1];
  const next = nextShown(b.flags, end); // skipped words (reading plan) are passed over
  if (next >= b.words.length) { pause(); toast('End of book', 1800); return; }
  T.sinceStart += end - s.index;
  setIndex(next);
  const now = performance.now();
  if (now - T.nextAt > 1000) T.nextAt = now; // fell behind (background tab etc.)
  T.nextAt += shownDelay(b, next);
  T.timer = setTimeout(tick, Math.max(0, T.nextAt - now));
}

/* ------------------------------------------------------------ public API */
export function setIndex(i: number, jump = false) {
  const b = book();
  if (!b) return;
  const idx = Math.max(0, Math.min(b.words.length - 1, i | 0));
  setIndexState(idx, jump);
  const now = performance.now();
  if (now - T.lastSave > 3000) savePosition();
}

export function savePosition() {
  const { bookId, index, book: b } = useReader.getState();
  if (!b || !bookId) return;
  T.lastSave = performance.now();
  syncPosition(bookId, index);
}

export function play() {
  const b = book();
  if (!b) return;
  if (useReader.getState().index >= b.words.length - 1) setIndex(0, true);
  const flags = stream()!.flags;
  const at = useReader.getState().index;
  if (nextShown(flags, at) !== at && nextShown(flags, at) < b.words.length) setIndex(nextShown(flags, at), true);
  useReader.setState({ playing: true });
  T.sinceStart = 0;
  clearTimeout(T.timer);
  updateWakeLock();
  if (getSettings().voice.enabled) {
    engine = pickEngine();
    if (engine.capabilities().available) {
      engine.start(voiceSource(), voiceSettings(engine));
      return;
    }
    // the chosen voice can't run (Automatic always finds one): say why rather than going silent
    toast(`${unavailableMsg(engine)} Reading without sound; choose another voice in the Voice view.`, 7000);
  }
  schedule();
}

export function pause() {
  const was = useReader.getState().playing;
  useReader.setState({ playing: false });
  clearTimeout(T.timer);
  if (was) engine.stop();
  savePosition();
  updateWakeLock();
  emitPace();
}

export const toggle = () => (useReader.getState().playing ? pause() : play());

/** Jump to a word (user navigation). Keeps playing if already playing. */
export function go(i: number) {
  if (!book()) return;
  setIndex(i, true);
  if (!useReader.getState().playing) return;
  if (voiceActive()) engine.restart(120); // debounced so rapid key presses don't stutter
  else schedule();
}

export function setWpm(v: number, announce = false) {
  const wpm = Math.max(50, Math.min(2000, Math.round(v)));
  useSettings.getState().set('reader', { wpm });
  if (announce) hud(`${wpm} wpm`);
  if (voiceActive()) engine.update(voiceSettings());
}

/** Retry every engine: forget engines that failed and passages that kept failing. */
function forgetVoiceFailures() {
  failedEngines.clear();
  for (const e of set.all) if (e instanceof KokoroVoice) e.enable();
}

export function setVoiceEnabled(on: boolean) {
  if (on) forgetVoiceFailures(); // turning it back on retries every engine
  if (on && !pickEngine().capabilities().available) {
    toast(pickEngine() === set.browser ? 'Read aloud is not supported in this browser' : unavailableMsg(pickEngine()), 6000);
    on = false;
  }
  const was = useReader.getState().playing;
  if (was) pause();
  useSettings.getState().set('voice', { enabled: on });
  engine = pickEngine();
  toast(on ? `Read aloud on — ${engine.label}` : 'Read aloud off', on ? 2600 : 900);
  if (was) play();
  emitPace();
}

/** Voice settings changed (voice, engine, auto-pace). */
export function voiceSettingsChanged() {
  const was = useReader.getState().playing;
  const next = pickEngine();
  if (next !== engine) {
    if (was) pause();
    engine = next;
    releaseUnusedModels(engine); // a model no engine uses is ≈2 GB for nothing
    if (was) play();
  } else if (voiceActive()) engine.update(voiceSettings());
  emitPace();
}

/** Check every voice source again (the voice server started, the model was exported) and forget
 *  earlier failures, so Automatic can pick them again. */
export async function recheckVoice(): Promise<void> {
  await recheckVoiceSources();
  forgetVoiceFailures();
  voiceSettingsChanged();
  const e = pickEngine();
  toast(e.capabilities().available ? `Voice: ${e.label}` : unavailableMsg(e, true), e.capabilities().available ? 2600 : 6000);
}

export function resetVoice() {
  const was = useReader.getState().playing;
  if (was) pause();
  engine.resetCalibration();
  toast('Voice reset', 1400);
  if (was) play();
}

/* ---- navigation */
const nav = (fn: (b: NonNullable<ReturnType<typeof book>>, i: number) => number) => () => {
  const b = book();
  if (b) go(fn(b, useReader.getState().index));
};
export const prevWord = nav((_b, i) => Math.max(0, prevShown(stream()!.flags, i - 1)));
export const nextWord = nav((b, i) => Math.min(b.words.length - 1, nextShown(stream()!.flags, i + 1)));
export const rewind = nav((_b, i) => i - 10);
export const prevSentence = nav(prevSentIdx);
export const nextSentence = nav(nextSentIdx);
export const prevParagraph = nav(prevParaIdx);
export const nextParagraph = nav(nextParaIdx);
export const prevChapter = nav((_b, i) => prevChapterIdx(useReader.getState().tocSorted, i));
export function nextChapter() {
  const n = nextChapterIdx(useReader.getState().tocSorted, useReader.getState().index);
  if (n >= 0) go(n); else toast('Last chapter');
}
export function chapterStart() {
  const { tocSorted, chapterPos } = useReader.getState();
  go(chapterPos >= 0 ? tocSorted[chapterPos].entry.wordIndex : 0);
}
export const bookEnd = nav((b) => b.words.length - 1);

/* ------------------------------------------------------------ keep screen awake */
const wake = { lock: null as WakeLockSentinel | null, busy: false };
const wakeSupported = typeof navigator !== 'undefined' && 'wakeLock' in navigator;
export const wakeLockSupported = () => wakeSupported;

async function updateWakeLock(): Promise<void> {
  if (!wakeSupported || wake.busy) return;
  const wanted = () => useReader.getState().playing && getSettings().reader.keepAwake && document.visibilityState === 'visible';
  const want = wanted();
  wake.busy = true;
  try {
    if (want && !wake.lock) {
      const lock = await navigator.wakeLock.request('screen');
      lock.addEventListener('release', () => { if (wake.lock === lock) wake.lock = null; });
      wake.lock = lock;
    } else if (!want && wake.lock) {
      const lock = wake.lock;
      wake.lock = null;
      await lock.release();
    }
  } catch (err) {
    console.warn('Screen wake lock unavailable:', (err as Error).message);
  } finally {
    wake.busy = false;
  }
  if (wanted() !== want) updateWakeLock();
}

/* ------------------------------------------------------------ media keys / lock screen */
/** Headphone buttons, media keys and the lock screen control the reader (not the raw audio). */
function installMediaSession() {
  const ms = typeof navigator !== 'undefined' ? navigator.mediaSession : undefined;
  if (!ms) return;
  const handlers: [MediaSessionAction, () => void][] = [
    ['play', play], ['pause', pause], ['stop', pause],
    ['nexttrack', nextSentence], ['previoustrack', prevSentence],
    ['seekforward', nextSentence], ['seekbackward', prevSentence],
  ];
  for (const [action, fn] of handlers) { try { ms.setActionHandler(action, fn); } catch { /* unsupported action */ } }
  const sync = () => {
    const { book: b, playing } = useReader.getState();
    ms.playbackState = playing ? 'playing' : 'paused';
    if (b && typeof MediaMetadata !== 'undefined' && ms.metadata?.title !== (b.title || 'Reader')) {
      ms.metadata = new MediaMetadata({ title: b.title || 'Reader', artist: b.author || '' });
    }
  };
  useReader.subscribe((s, prev) => { if (s.playing !== prev.playing || s.book !== prev.book) sync(); });
}

/* ------------------------------------------------------------ training ramp */
// The pace rises from `from` to `to` over minutes of actual reading (kept across sessions).
const RAMP_KEY = 'reader:ramp-played';
const RAMP_TICK_MS = 5000;
let rampPlayed = Number(localStorage.getItem(RAMP_KEY)) || 0;

function applyRamp() {
  const r = getSettings().reader.speedRamp;
  if (!r.on) return;
  const w = rampWpm(r, rampPlayed);
  if (w !== getSettings().reader.wpm) setWpm(w);
}

function rampTick() {
  if (!getSettings().reader.speedRamp.on || !useReader.getState().playing) return;
  rampPlayed += RAMP_TICK_MS;
  try { localStorage.setItem(RAMP_KEY, String(rampPlayed)); } catch { /* unavailable */ }
  applyRamp();
}

export function resetRamp() {
  rampPlayed = 0;
  try { localStorage.setItem(RAMP_KEY, '0'); } catch { /* unavailable */ }
  applyRamp();
}

/** Minutes of reading done on the ramp. */
export const rampMinutes = () => rampPlayed / 60000;

/* ------------------------------------------------------------ lifecycle */
let installed = false;
export function installPlayerLifecycle() {
  if (installed) return;
  installed = true;
  // silent RSVP pauses in a background tab; read-aloud keeps going so you can listen
  document.addEventListener('visibilitychange', () => {
    updateWakeLock();
    if (!document.hidden) return;
    if (useReader.getState().playing && !voiceActive()) pause(); else savePosition();
  });
  window.addEventListener('beforeunload', () => { savePosition(); engine.stop(); });
  useSettings.subscribe((s, prev) => {
    if (s.settings.reader.keepAwake !== prev.settings.reader.keepAwake) updateWakeLock();
    const v = s.settings.voice, pv = prev.settings.voice;
    if (s.settings.reader.smart !== prev.settings.reader.smart || v.syncMs !== pv.syncMs ||
      v.kokoroCap !== pv.kokoroCap || v.stretchMax !== pv.stretchMax || v.pauseScale !== pv.pauseScale || v.longSegments !== pv.longSegments) {
      if (voiceActive()) engine.update(voiceSettings());
    }
    const r = s.settings.reader.speedRamp, pr = prev.settings.reader.speedRamp;
    if (r.on && (!pr.on || r.from !== pr.from || r.to !== pr.to)) resetRamp();
  });
  setInterval(rampTick, RAMP_TICK_MS);
  installMediaSession();
  installSavedSpeech({
    source: () => (book() ? voiceSource() : null),
    savedSynth: set.savedSynth,
    renderSynth: () => renderSynth(set),
    pinModels,
    releaseModels: (synth) => {
      // not while the reader is listening from that model
      const listening = useReader.getState().playing && voiceActive() && chainOf(set, engine) === synth;
      if (!listening) releaseModels(synth);
    },
    onSavingStarted: () => { failedEngines.delete(set.saved.id); emitPace(); },
  });
  // Accepting or rejecting marks changes what is read: restart from here with the new plan.
  let planTimer: ReturnType<typeof setTimeout> | undefined;
  useClean.subscribe((s, p) => {
    if ((s.plan?.version ?? '0') === (p.plan?.version ?? '0')) return;
    clearTimeout(planTimer);
    planTimer = setTimeout(() => {
      if (!useReader.getState().playing) return;
      pause();
      play();
    }, 400);
  });
  // Learn what this device can do before the first play: WebGPU, and a voice server if any.
  void probeDevice().then(() => emitPace());
  const want = getSettings().voice.engine;
  if (want === 'auto' || want === 'kokoro-server') void set.serverSynth.refresh();
}

/** Stop reading aloud and free the voice models now (the Voice view and the voice pill). */
export function unloadVoice(): void {
  pause();
  for (const w of modelSynths()) releaseModels(w);
  const left = modelSynths().some((w) => w.loaded());
  toast(left ? 'The voice stays loaded until recording stops' : 'Voice unloaded · memory freed', 2200);
}
