/* Recordings: a document's natural voice rendered ahead and kept on the reader server
 * (docs/prerender-feasibility.md). Listening from one needs no voice model (about 2 GB less
 * memory), starts at once, and plays at any pace on devices too slow to speak live.
 *
 * A recording belongs to one clean-up (or none) and has a fixed voice, Kokoro speed and
 * format. This module opens the session's recording, hands it to the saved-speech engine, and
 * records into it: in this tab, on this device (never on the voice server), from the reading
 * position forward, pausable. When recording stops, the model is freed unless the reader is
 * using it.
 *
 * The player wires it up (installSavedSpeech) so this module never imports the player. */
import { create } from 'zustand';
import {
  DEFAULT_KOKORO_VOICE, keySegments, normalizeKs, OpfsSegmentCache, Pacer, opusSupported, RemoteSegmentStore, Renderer, renderProgress,
  voiceSegments, type KeyedSegment, type RenderProgress, type SavedFormat, type SavedSynth, type SegmentRemote, type Synthesizer, type VoiceSource,
} from '@reader/voice';
import type { RecordingInfo } from '@reader/shared';
import { api, ApiError, why } from '../library/api';
import { refreshDoc } from '../library/library';
import { useClean } from '../state/clean';
import { useReader } from '../state/reader';
import { chooseRecording, currentRecording, isSample, useSession } from '../state/session';
import { getSettings, useSettings } from '../state/settings';
import { cpuStrain, watchPressure } from './systemLoad';

/** Can this browser record and play recordings? (WebCodecs for Opus.) */
export const savedSupported = (): boolean => opusSupported();

export interface SavedSpeechState {
  /** The loaded recording (null: none, not supported, or opening). */
  store: RemoteSegmentStore | null;
  recording: RecordingInfo | null;
  segments: KeyedSegment[];
  /** Recording in progress or paused this session (null = not started). */
  renderer: Renderer | null;
  /** Coverage of the open document. */
  progress: RenderProgress | null;
  /** Why the recording couldn't be opened. */
  error: string;
}

export const useSavedSpeech = create<SavedSpeechState>(() => ({
  store: null, recording: null, segments: [], renderer: null, progress: null, error: '',
}));

export interface SavedSpeechDeps {
  /** The open document as the voice reads it (with the reading plan), or null. */
  source(): VoiceSource | null;
  /** The engine that plays recordings. */
  savedSynth: SavedSynth;
  /** What records on this device now (null: no natural voice here). */
  renderSynth(): Synthesizer | null;
  /** Keep / release the models behind a synthesizer while recording. */
  pinModels(synth: Synthesizer, on: boolean): void;
  /** Free the models behind a synthesizer, unless the reader is listening from them. */
  releaseModels(synth: Synthesizer): void;
  /** A recording was loaded or recording started (the player may switch engines). */
  onSavingStarted(): void;
}

let deps: SavedSpeechDeps | null = null;
let opened = ''; // recording id of the open store
let token = 0;

/** The settings a new recording takes: the chosen voice, at the speed the player speaks before stretching. */
export interface RecordingProfile { voice: string; ks: number; format: SavedFormat }

/** What a new recording uses unless the Recording panel says otherwise: the reading voice and speed-up. */
export function newRecordingProfile(): RecordingProfile {
  const v = getSettings().voice;
  return { voice: v.kokoroVoice || DEFAULT_KOKORO_VOICE, ks: normalizeKs(v.kokoroCap), format: v.savedFormat };
}

/** Is a recording loaded with something in it? */
export function hasSaved(): boolean {
  const s = useSavedSpeech.getState().store;
  return !!s && s.count() > 0;
}

const bump = () => {
  const { store, segments } = useSavedSpeech.getState();
  useSavedSpeech.setState({ progress: store ? renderProgress(segments, store) : null });
};

function remote(rid: string): SegmentRemote {
  return {
    index: () => api.recording(rid),
    put: (key, data) => api.putSegment(rid, key, data),
    get: (key) => api.segment(rid, key),
    saveMeta: (meta, unloading) => api.saveRecordingMeta(rid, meta, unloading),
  };
}

function detach() {
  useSavedSpeech.getState().renderer?.dispose();
  opened = '';
  deps?.savedSynth.attach(null);
  useSavedSpeech.setState({ store: null, recording: null, segments: [], renderer: null, progress: null, error: '' });
}

/** Re-open the session's recording (after it, the document or the reading plan changed). */
async function sync(): Promise<void> {
  if (!deps) return;
  const t = ++token;
  const st = useSavedSpeech.getState();
  const source = deps.source();
  const rec = currentRecording();
  const { bookId, book } = useReader.getState();
  if (!savedSupported() || !source || !rec || !book || bookId !== rec.documentId) { detach(); return; }
  const segments = keySegments(voiceSegments(source));
  let store = st.store;
  try {
    if (!store || opened !== rec.id) {
      store = await RemoteSegmentStore.open(remote(rec.id), {
        bookId: rec.documentId, title: book.title || 'Untitled',
        profile: { voice: rec.voice, ks: rec.ks, format: rec.format },
        cache: OpfsSegmentCache.supported() ? new OpfsSegmentCache(rec.id) : null,
        isOffline: (e) => e instanceof ApiError && e.offline,
      });
    }
  } catch (e) {
    if (t !== token) return;
    console.warn('Could not open the recording:', e);
    useSavedSpeech.setState({ store: null, segments: [], progress: null, error: why(e, 'It may be damaged. Try making a new recording.') });
    deps.savedSynth.attach(null);
    return;
  }
  if (t !== token) return;
  // a different recording never starts recording by itself; the same one with new segments
  // (the reading plan changed) carries on
  const prev = st.renderer;
  const resume = !!prev?.active() && opened === rec.id;
  prev?.dispose();
  const first = opened !== rec.id;
  opened = rec.id;
  useSavedSpeech.setState({ store, recording: rec, segments, renderer: null, error: '' });
  deps.savedSynth.attach({ store, segments, renderer: () => useSavedSpeech.getState().renderer });
  bump();
  if (resume) startSaving();
  else if (first) deps.onSavingStarted();
}

/** Why recording can't start now, or null. */
function cannotRecord(): string | null {
  const rec = currentRecording();
  const { store } = useSavedSpeech.getState();
  if (!rec || !store) return savedSupported() ? 'Load or make a recording first.' : 'This browser can’t record. Use a recent Chrome or Edge.';
  if (store.readOnly) return 'The server can’t be reached, so nothing can be recorded right now.';
  const clean = useClean.getState();
  if (rec.cleanupId && (clean.cleanup?.id !== rec.cleanupId || !clean.map)) return 'This recording’s clean-up is still loading.';
  if (rec.cleanupId && !getSettings().clean.apply) return 'Turn on “Use accepted changes while reading” in Clean-up to record with this clean-up.';
  return null;
}

/** Stops watching CPU pressure (watched while recording, to slow down when the device is busy). */
let unwatchPressure: (() => void) | null = null;
function watchWhileRecording(on: boolean) {
  if (on) unwatchPressure ??= watchPressure();
  else { unwatchPressure?.(); unwatchPressure = null; }
}

/** How a recording paces itself: the Voice view's choices, read live so changes apply at once. */
const newPacer = () => new Pacer({
  load: () => getSettings().voice.renderLoad,
  adaptive: () => getSettings().voice.adaptiveLoad,
  pressure: cpuStrain,
});

/** Record the loaded recording from the reading position on (or resume). */
export function startSaving(): string | null {
  if (!deps) return 'Not ready yet.';
  const why = cannotRecord();
  if (why) return why;
  const { store, segments, renderer: old } = useSavedSpeech.getState();
  const synth = deps.renderSynth();
  if (!synth) return 'This device can’t run the natural voice, so it can’t record. Try a recent Chrome or Edge on a computer with more memory.';
  const from = useReader.getState().index;
  if (old && old.synth === synth && !old.active()) { deps.pinModels(synth, true); watchWhileRecording(true); old.start(from); deps.onSavingStarted(); return null; }
  old?.dispose();
  const d = deps;
  const pacer = newPacer(); // per recording: it learns how fast this voice runs on this device
  const r: Renderer = new Renderer(segments, store!, synth, {
    pace: (workMs, audioS) => pacer.next(workMs, audioS),
    onStopped: () => {
      watchWhileRecording(false);
      d.pinModels(synth, false);
      d.releaseModels(synth); // about 2 GB back, unless the reader is listening from it
      const rec = currentRecording();
      if (rec) void refreshDoc(rec.documentId);
    },
  });
  r.onChange(bump);
  useSavedSpeech.setState({ renderer: r });
  d.pinModels(synth, true);
  watchWhileRecording(true);
  r.start(from);
  d.onSavingStarted();
  return null;
}

export function pauseSaving(): void {
  useSavedSpeech.getState().renderer?.pause();
}

export const isSaving = (): boolean => !!useSavedSpeech.getState().renderer?.active();

/** Make a recording of the open document with its clean-up and the current voice settings, load it and start recording. */
export async function newRecording(choice: Partial<RecordingProfile> = {}): Promise<string | null> {
  const { docId, cleanupId } = useSession.getState();
  if (!docId || isSample()) return 'Add the book to your library to record it.';
  if (!savedSupported()) return 'This browser can’t record. Use a recent Chrome or Edge.';
  if (!deps?.renderSynth()) return 'This device can’t run the natural voice, so it can’t record. Try a recent Chrome or Edge on a computer with more memory.';
  try {
    const rec = await api.createRecording(docId, { cleanupId, ...newRecordingProfile(), ...choice });
    await refreshDoc(docId);
    chooseRecording(rec.id);
    for (let i = 0; i < 100 && opened !== rec.id; i++) await new Promise((r) => setTimeout(r, 50));
    return startSaving();
  } catch (e) {
    return e instanceof ApiError && e.offline ? 'Making a recording needs the server, which can’t be reached.' : `Couldn’t make a recording: ${why(e)}`;
  }
}

/** Delete stored segments the reading plan no longer uses (after the clean-up changed). */
export async function pruneRecording(): Promise<number> {
  const { store, segments } = useSavedSpeech.getState();
  const rec = currentRecording();
  // the reading must be the recording's (its clean-up loaded and applied), or every segment looks unused
  if (!store || !rec || cannotRecord()) return 0;
  const keep = segments.map((s) => s.key);
  const unused = store.unused(keep);
  if (!unused.length) return 0;
  await api.pruneRecording(rec.id, keep);
  store.forget(unused);
  bump();
  void refreshDoc(rec.documentId);
  return unused.length;
}

/** Stored segments the reading plan no longer uses. */
export const unusedSegments = (): number => {
  const { store, segments } = useSavedSpeech.getState();
  return store && !cannotRecord() ? store.unused(segments.map((s) => s.key)).length : 0;
};

/** Start following the session and reading plan. Called once by the player. */
export function installSavedSpeech(d: SavedSpeechDeps): void {
  if (deps) return;
  deps = d;
  if (!savedSupported()) return;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const later = () => { clearTimeout(timer); timer = setTimeout(() => void sync(), 150); };
  useReader.subscribe((s, p) => { if (s.book !== p.book || s.bookId !== p.bookId) later(); });
  useSession.subscribe((s, p) => { if (s.recordingId !== p.recordingId || s.docId !== p.docId) later(); });
  useClean.subscribe((s, p) => { if ((s.plan?.version ?? '0') !== (p.plan?.version ?? '0')) later(); });
  useSettings.subscribe((s, p) => { if (s.settings.clean.apply !== p.settings.clean.apply) later(); });
  // keep the details of what was recorded in the last moments before the tab closes
  addEventListener('pagehide', () => { void useSavedSpeech.getState().store?.saveMeta(true).catch(() => {}); });
  void sync();
}
