/* Saved speech: the open book's natural voice, rendered ahead and stored on this device
 * (docs/prerender-feasibility.md). Listening from it needs no voice model (about 2 GB less
 * memory), starts at once, and plays at any pace on devices too slow to speak live.
 *
 * This module keeps one render open: the open book × the chosen voice × the Kokoro speed the
 * player speaks at (Settings → Speed-up) × the storage format. It follows the book, the reading
 * plan (clean-up marks change what is said) and those settings, and hands the render to the
 * saved-speech engine. Saving runs in this tab, from the reading position forward, and can be
 * paused and resumed; when it stops, the model is freed unless the reader is using it.
 *
 * The player wires it up (installSavedSpeech) so this module never imports the player. */
import { create } from 'zustand';
import {
  DEFAULT_KOKORO_VOICE, deleteSavedBook, deleteSavedRender, keySegments, listSavedRenders, normalizeKs, OpfsSegmentStore,
  opusSupported, profileDir, Renderer, renderProgress, savedStorageSupported, voiceSegments,
  type KeyedSegment, type RenderProgress, type SavedProfile, type SavedRender, type SavedSynth, type Synthesizer, type VoiceSource,
} from '@reader/voice';
import { useClean } from '../state/clean';
import { useReader } from '../state/reader';
import { getSettings, useSettings } from '../state/settings';
import { library } from '../library/db';

/** Can this browser save speech? (OPFS to store it, WebCodecs to make Opus.) */
export const savedSupported = (): boolean => savedStorageSupported() && opusSupported();

export interface SavedSpeechState {
  /** The open book's render under the current settings (null: no book, not supported, or opening). */
  store: OpfsSegmentStore | null;
  segments: KeyedSegment[];
  /** Saving in progress or paused this session (null = not started). */
  renderer: Renderer | null;
  /** Coverage of the open book. */
  progress: RenderProgress | null;
  /** Every render on this device (refreshRenders). */
  renders: SavedRender[];
  /** Why the render couldn't be opened. */
  error: string;
}

export const useSavedSpeech = create<SavedSpeechState>(() => ({
  store: null, segments: [], renderer: null, progress: null, renders: [], error: '',
}));

export interface SavedSpeechDeps {
  /** The open book as the voice reads it (with the reading plan), or null. */
  source(): VoiceSource | null;
  /** The engine that plays saved speech. */
  savedSynth: SavedSynth;
  /** What saves speech on this device now (null: no natural voice here). */
  renderSynth(): Synthesizer | null;
  /** Keep / release the models behind a synthesizer while saving. */
  pinModels(synth: Synthesizer, on: boolean): void;
  /** Free the models behind a synthesizer, unless the reader is listening from them. */
  releaseModels(synth: Synthesizer): void;
  /** Saving started (the player may now prefer saved speech again). */
  onSavingStarted(): void;
}

let deps: SavedSpeechDeps | null = null;
let opened = ''; // bookId|profile of the open store
let token = 0;

/** The render settings now: the chosen voice at the speed the player speaks before stretching. */
export function savedProfile(): SavedProfile {
  const v = getSettings().voice;
  return { voice: v.kokoroVoice || DEFAULT_KOKORO_VOICE, ks: normalizeKs(v.kokoroCap), format: v.savedFormat };
}

/** Does the open book have speech saved under the current settings? */
export function hasSaved(): boolean {
  const s = useSavedSpeech.getState().store;
  return !!s && s.count() > 0;
}

const bump = () => {
  const { store, segments } = useSavedSpeech.getState();
  useSavedSpeech.setState({ progress: store ? renderProgress(segments, store) : null });
};

/** Re-open the render for the open book and settings (after any of them changed). */
async function sync(): Promise<void> {
  if (!deps) return;
  const t = ++token;
  const st = useSavedSpeech.getState();
  const source = deps.source();
  const { bookId, book } = useReader.getState();
  if (!savedSupported() || !source || !bookId || !book) {
    st.renderer?.dispose();
    opened = '';
    deps.savedSynth.attach(null);
    useSavedSpeech.setState({ store: null, segments: [], renderer: null, progress: null, error: '' });
    return;
  }
  const profile = savedProfile();
  const key = `${bookId}|${profileDir(profile)}`;
  const segments = keySegments(voiceSegments(source));
  let store = st.store;
  try {
    if (!store || opened !== key) store = await OpfsSegmentStore.open(bookId, book.title || 'Untitled', profile);
  } catch (e) {
    if (t !== token) return;
    console.warn('Could not open saved speech:', e);
    useSavedSpeech.setState({ store: null, segments: [], progress: null, error: String((e as Error)?.message || e) });
    deps.savedSynth.attach(null);
    return;
  }
  if (t !== token) return;
  // a new render (book or voice settings changed) never starts by itself; the same render
  // with new segments (the reading plan changed) carries on saving
  const prev = st.renderer;
  const resume = !!prev?.active() && opened === key;
  prev?.dispose();
  opened = key;
  useSavedSpeech.setState({ store, segments, renderer: null, error: '' });
  deps.savedSynth.attach({ store, segments, renderer: () => useSavedSpeech.getState().renderer });
  bump();
  if (resume) startSaving();
}

/** Save the open book's speech from the reading position on (or resume). */
export function startSaving(): string | null {
  if (!deps) return 'Not ready yet.';
  const { store, segments, renderer: old } = useSavedSpeech.getState();
  if (!store) return savedSupported() ? 'Open a book first.' : 'This browser can’t save speech. Use a recent Chrome or Edge.';
  const synth = deps.renderSynth();
  if (!synth) return 'No natural voice is available on this device to save speech with.';
  const from = useReader.getState().index;
  if (old && old.synth === synth && !old.active()) { deps.pinModels(synth, true); old.start(from); deps.onSavingStarted(); return null; }
  old?.dispose();
  const d = deps;
  const r: Renderer = new Renderer(segments, store, synth, {
    onStopped: () => {
      d.pinModels(synth, false);
      d.releaseModels(synth); // about 2 GB back, unless the reader is listening from it
      void refreshRenders();
    },
  });
  r.onChange(bump);
  useSavedSpeech.setState({ renderer: r });
  d.pinModels(synth, true);
  library.persist(); // ask the browser not to evict saved speech under storage pressure
  r.start(from);
  d.onSavingStarted();
  return null;
}

export function pauseSaving(): void {
  useSavedSpeech.getState().renderer?.pause();
}

export const isSaving = (): boolean => !!useSavedSpeech.getState().renderer?.active();

/** List every render on this device. */
export async function refreshRenders(): Promise<void> {
  try { useSavedSpeech.setState({ renders: await listSavedRenders() }); } catch (e) { console.warn('Could not list saved speech:', e); }
}

/** Delete one render (pausing it first if it's the open one). */
export async function deleteRender(r: SavedRender): Promise<void> {
  const st = useSavedSpeech.getState();
  const isOpen = opened === `${r.bookId}|${profileDir(r)}`;
  if (isOpen) { st.renderer?.dispose(); useSavedSpeech.setState({ renderer: null }); opened = ''; }
  await deleteSavedRender(r.bookId, r);
  if (isOpen) await sync();
  await refreshRenders();
}

/** A book left the library: delete its saved speech too. */
export async function deleteBookSpeech(bookId: string): Promise<void> {
  if (!savedSupported()) return;
  if (useReader.getState().bookId === bookId) { useSavedSpeech.getState().renderer?.dispose(); opened = ''; }
  await deleteSavedBook(bookId).catch((e) => console.warn('Could not delete saved speech:', e));
  await sync();
  await refreshRenders();
}

/** Start following the open book and settings. Called once by the player. */
export function installSavedSpeech(d: SavedSpeechDeps): void {
  if (deps) return;
  deps = d;
  if (!savedSupported()) return;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const later = () => { clearTimeout(timer); timer = setTimeout(() => void sync(), 150); };
  useReader.subscribe((s, p) => { if (s.book !== p.book || s.bookId !== p.bookId) later(); });
  useClean.subscribe((s, p) => { if ((s.plan?.version ?? '0') !== (p.plan?.version ?? '0')) later(); });
  useSettings.subscribe((s, p) => {
    const v = s.settings.voice, pv = p.settings.voice;
    if (v.kokoroVoice !== pv.kokoroVoice || v.kokoroCap !== pv.kokoroCap || v.savedFormat !== pv.savedFormat || s.settings.clean.apply !== p.settings.clean.apply) later();
  });
  // keep what was saved in the last moments before the tab closes
  addEventListener('pagehide', () => { void useSavedSpeech.getState().store?.saveMeta(); });
  void sync();
}
