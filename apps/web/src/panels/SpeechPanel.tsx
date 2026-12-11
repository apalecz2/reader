/* Recording: record the open book's natural voice (on this device, kept on the reader server),
 * then listen from it on any device with no voice model loaded, at any pace. Shows how much is
 * recorded (a strip of the book: click to jump), recording speed and time left, and its size. */
import { useCallback, useEffect, useReducer, useRef, useState } from 'react';
import { KokoroVoice, kokoroVoiceLabel, normalizeKs, rankVoices, RENDER_DUTY, SAVED_FORMATS, SPLITS, type VoiceOption } from '@reader/voice';
import * as player from '../player/player';
import { useClean } from '../state/clean';
import { toast, useReader } from '../state/reader';
import { chooseRecording, isSample, useSession } from '../state/session';
import { getSettings, useSettings } from '../state/settings';
import {
  newRecording, newRecordingProfile, pauseSaving, pruneRecording, savedSupported, startSaving, unusedSegments, useSavedSpeech,
} from '../voice/savedSpeech';
import { RENDER_LOAD_OPTIONS, useCpuPressure } from '../voice/systemLoad';
import { LoadBar } from '../voice/voiceStatus';

export function fmtBytes(b: number): string {
  if (b >= 1e9) return (b / 1e9).toFixed(2) + ' GB';
  if (b >= 1e6) return (b / 1e6).toFixed(1) + ' MB';
  if (b >= 1e3) return Math.round(b / 1e3) + ' kB';
  return b + ' B';
}

export function fmtDur(sec: number): string {
  if (!isFinite(sec) || sec < 0) return '–';
  if (sec < 60) return `${Math.round(sec)} s`;
  const m = Math.round(sec / 60);
  return m < 60 ? `${m} min` : `${Math.floor(m / 60)} h ${m % 60} min`;
}

const formatLabel = (f: string) => SAVED_FORMATS.find((x) => x.id === f)?.label ?? f;

/** A strip of the whole book: saved parts, the part being saved, and the reading position. Click to jump. */
function Coverage() {
  const ref = useRef<HTMLCanvasElement>(null);
  const { store, segments, renderer, progress } = useSavedSpeech();
  const n = useReader((s) => s.book?.words.length ?? 0);
  // The strip draws every segment of the book, so it redraws only when the marker can move
  // (1/2000 of the book), not on every word read (the panel stays mounted when hidden).
  const step = Math.max(1, Math.floor(n / 2000));
  const index = useReader((s) => Math.floor(s.index / step) * step);
  const draw = useCallback(() => {
    const c = ref.current;
    if (!c || !store || !n) return;
    const w = c.clientWidth, h = c.clientHeight, dpr = devicePixelRatio || 1;
    if (!w) return;
    if (c.width !== Math.round(w * dpr)) { c.width = Math.round(w * dpr); c.height = Math.round(h * dpr); }
    const g = c.getContext('2d');
    if (!g) return;
    g.setTransform(dpr, 0, 0, dpr, 0, 0);
    const css = getComputedStyle(c);
    g.fillStyle = css.getPropertyValue('--surface-2');
    g.fillRect(0, 0, w, h);
    g.fillStyle = css.getPropertyValue('--ok');
    const x = (i: number) => (i / n) * w;
    let from = -1;
    for (const s of segments) {
      const have = s.silent || store.has(s.key);
      if (have && from < 0) from = s.s;
      if (!have && from >= 0) { g.fillRect(x(from), 0, Math.max(1, x(s.s) - x(from)), h); from = -1; }
    }
    if (from >= 0) g.fillRect(x(from), 0, w - x(from), h);
    if (renderer && renderer.current >= 0) {
      const s = segments[renderer.current];
      g.fillStyle = css.getPropertyValue('--warn');
      if (s) g.fillRect(x(s.s) - 1, 0, Math.max(3, x(s.e + 1) - x(s.s)), h);
    }
    g.fillStyle = css.getPropertyValue('--accent');
    g.fillRect(x(index) - 1, 0, 3, h);
  }, [store, segments, renderer, index, n]);
  useEffect(() => { draw(); }, [draw, progress]);
  useEffect(() => {
    const c = ref.current;
    if (!c || typeof ResizeObserver === 'undefined') return;
    const ro = new ResizeObserver(() => draw());
    ro.observe(c);
    return () => ro.disconnect();
  }, [draw]);
  return (
    <div className="speech-coverage">
      <canvas ref={ref} role="img" aria-label="How much of the book is recorded; click to jump there"
        onClick={(e) => {
          const b = e.currentTarget.getBoundingClientRect();
          if (n) player.go(Math.round(((e.clientX - b.left) / b.width) * (n - 1)));
        }} />
      <small className="speech-legend"><i className="ok" /> recorded <i className="warn" /> recording now <i className="acc" /> you are here</small>
    </div>
  );
}

/** The natural voices a recording can use (from whichever Kokoro engine knows them). */
function useKokoroVoices(): VoiceOption[] {
  const [voices, setVoices] = useState<VoiceOption[]>([]);
  useEffect(() => {
    const engines = player.voiceEngines().filter((e): e is KokoroVoice => e instanceof KokoroVoice);
    const load = () => setVoices(engines.map((e) => e.voices()).find((l) => l.length) ?? []);
    load();
    const offs = engines.map((e) => e.onVoicesChanged(load));
    return () => offs.forEach((off) => off());
  }, []);
  return voices;
}

const novel = (bpw: number) => fmtBytes(bpw * 90000);

/** No recording loaded: set up a new one (voice, speed, quality), or load one of this clean-up's. */
function NoRecording() {
  const doc = useSession((s) => s.doc);
  const cleanupId = useSession((s) => s.cleanupId);
  const cleanupName = useClean((s) => s.cleanup?.name);
  const wpm = useSettings((s) => s.settings.reader.wpm);
  const set = useSettings((s) => s.set);
  const [busy, setBusy] = useState(false);
  const defaults = newRecordingProfile();
  const [voice, setVoice] = useState(defaults.voice);
  const [ks, setKs] = useState(defaults.ks);
  const format = defaults.format; // remembered between recordings
  const voices = useKokoroVoices();
  const clear = new Set(rankVoices(Math.max(450, wpm), voices.map((o) => o.id)).slice(0, 4).map((x) => x.id));
  const speeds = SPLITS.map((x) => ({ ks: normalizeKs(x.split.kokoroCap), note: x.note }));
  if (!speeds.some((x) => x.ks === ks)) speeds.push({ ks, note: 'Your reading speed-up' });
  const mine = doc?.recordings.filter((r) => r.cleanupId === cleanupId) ?? [];
  const make = async () => {
    setBusy(true);
    const why = await newRecording({ voice, ks, format });
    setBusy(false);
    if (why) toast(why, 5000);
  };
  return (
    <>
      <p className="speech-note">
        No recording is loaded. A new one reads {cleanupId ? <>the clean-up <b>{cleanupName ?? '…'}</b></> : 'the book as printed (no clean-up)'}.
        It is made on this device and kept on the server, so any device can play it, stretched to your pace: one recording covers reading up to about 600 wpm clearly.
      </p>
      <label className="row col">
        <span>Voice</span>
        <select value={voice} onChange={(e) => setVoice(e.target.value)}>
          {!voices.some((o) => o.id === voice) && <option value={voice}>{kokoroVoiceLabel(voice)}</option>}
          {voices.map((o) => <option key={o.id} value={o.id}>{o.label}{clear.has(o.id) ? ' · clear at speed' : ''}</option>)}
        </select>
      </label>
      <label className="row col">
        <span>Voice speed<small>How fast the voice speaks in the recording, before it’s stretched to your pace. Pauses aren’t recorded, so pause settings never need a new one.</small></span>
        <select value={String(ks)} onChange={(e) => setKs(+e.target.value)}>
          {speeds.map((x) => <option key={x.ks} value={x.ks}>Kokoro ×{x.ks.toFixed(2)} · {x.note}</option>)}
        </select>
      </label>
      <label className="row col">
        <span>Quality<small>Size of a typical novel (90,000 words).</small></span>
        <select value={format} onChange={(e) => set('voice', { savedFormat: e.target.value as ReturnType<typeof getSettings>['voice']['savedFormat'] })}>
          {SAVED_FORMATS.map((f) => <option key={f.id} value={f.id}>{f.label} · about {novel(f.bytesPerWord)}</option>)}
        </select>
      </label>
      <div className="row-btns"><button className="btn primary" disabled={busy} onClick={() => void make()}>Record this book</button></div>
      {mine.length > 0 && (
        <>
          <h3>Recordings of this clean-up</h3>
          <div className="speech-list">
            {mine.map((r) => (
              <div key={r.id} className="speech-item">
                <span>{kokoroVoiceLabel(r.voice)}<small>×{r.ks.toFixed(2)} · {formatLabel(r.format)} · {fmtBytes(r.bytes)}{r.segments ? ` · ${Math.min(100, Math.round((r.stored / r.segments) * 100))}%` : ''}</small></span>
                <button className="btn" onClick={() => chooseRecording(r.id)}>Load</button>
              </div>
            ))}
          </div>
        </>
      )}
    </>
  );
}

/** The loaded recording: how much is recorded, and recording it. */
function ThisBook() {
  const { store, renderer, progress, error, recording } = useSavedSpeech();
  const title = useReader((s) => s.book?.title);
  const [, refresh] = useReducer((x: number) => x + 1, 0);
  // the model loading for recording reports progress through the synthesizer
  useEffect(() => renderer?.synth.onInfo(refresh), [renderer]);
  const { settings, set } = useSettings();
  const load = settings.voice.renderLoad;
  const pressure = useCpuPressure();

  if (!title) return <p className="speech-note">Open a book to record it.</p>;
  if (error) return <p className="speech-note warn">The recording couldn’t be opened: {error}</p>;
  if (!store || !progress || !recording) return <p className="speech-note">Opening the recording…</p>;

  const bytes = store.bytes();
  const pct = progress.wordsTotal ? progress.wordsDone / progress.wordsTotal : 0;
  const stats = store.meta.stats;
  // renderMs is time spent working: the rests between passages (Recording pace) add to it
  const wordsPerMin = stats && stats.renderMs > 0 ? (stats.words / (stats.renderMs / 60000)) * RENDER_DUTY[load] : 0;
  const xrt = stats && stats.renderMs > 0 ? stats.audioS / (stats.renderMs / 1000) : 0;
  const left = progress.wordsTotal - progress.wordsDone;
  const perWord = progress.wordsDone ? bytes / progress.wordsDone : SAVED_FORMATS.find((f) => f.id === recording.format)?.bytesPerWord ?? 705;
  const state = renderer?.state ?? (progress.done && !left ? 'done' : 'idle');
  const running = state === 'loading' || state === 'rendering';
  const info = renderer?.synth.info();
  const done = progress.total > 0 && left === 0;
  const unused = unusedSegments();

  const save = () => { const why = startSaving(); if (why) toast(why, 5000); };
  const prune = async () => {
    try { toast(`Removed ${await pruneRecording()} unused parts`, 2000); } catch (e) { toast(`Couldn’t remove them: ${(e as Error).message}`, 4000); }
  };

  return (
    <>
      <div className="row col stack">
        <span>{kokoroVoiceLabel(recording.voice)}<small>Kokoro ×{recording.ks.toFixed(2)} · {formatLabel(recording.format)}{store.readOnly ? ' · read-only: the server can’t be reached' : ''}</small></span>
        <Coverage />
        <small>
          {done ? 'The whole book is recorded' : `${(pct * 100).toFixed(pct > 0 && pct < 0.1 ? 1 : 0)}% recorded`}
          {' · '}{fmtBytes(bytes)}{!done && ` · about ${fmtBytes(perWord * progress.wordsTotal)} for the whole book`}
        </small>
      </div>
      <div className="row col stack">
        {running && info?.status === 'loading' && (
          <><small>Loading the voice model to record with{info.progress != null ? ` · ${Math.round(info.progress * 100)}%` : '…'}</small><LoadBar value={info.progress ?? null} /></>
        )}
        {state === 'rendering' && (
          <small>
            Recording with {renderer!.synth.label.replace(/^Natural voice · /, '')}
            {xrt ? ` at ${xrt.toFixed(1)}× realtime` : ''}{wordsPerMin && left ? ` · about ${fmtDur((left / wordsPerMin) * 60)} left` : ''}.
            {' '}It keeps going while you read or listen, as long as this tab stays open.
          </small>
        )}
        {state === 'rendering' && renderer!.strain > 0 && (
          <small className="warn">The computer is busy, so recording has slowed down to leave it room.</small>
        )}
        {!running && !done && (pressure === 'serious' || pressure === 'critical') && (
          <small className="warn">
            The computer is under heavy load right now. Closing other heavy apps or tabs first keeps it responsive while recording;
            {settings.voice.adaptiveLoad ? ' otherwise recording slows down to leave it room.' : ' or turn on “Slow down when the computer is busy” in the Voice view.'}
          </small>
        )}
        {state === 'paused' && <small>Paused. Everything recorded so far is kept.</small>}
        {state === 'error' && <small className="warn">Recording stopped: {renderer!.error}</small>}
        {state !== 'error' && !running && !done && progress.done === 0 && (
          <small>
            Records from where you are, then the rest of the book{wordsPerMin ? `, in about ${fmtDur((left / wordsPerMin) * 60)}` : ''}.
            The voice model (about 2 GB of memory) is loaded while recording and freed when it stops.
          </small>
        )}
        {unused > 0 && <small>{unused} recorded part{unused === 1 ? ' is' : 's are'} no longer read (the clean-up changed since).</small>}
        {!done && !store.readOnly && (
          <label className="row col">
            <span>Recording pace<small>{RENDER_LOAD_OPTIONS.find((o) => o.id === load)?.note}</small></span>
            <select value={load} onChange={(e) => set('voice', { renderLoad: e.target.value as typeof load })}>
              {RENDER_LOAD_OPTIONS.map((o) => <option key={o.id} value={o.id}>{o.label}</option>)}
            </select>
          </label>
        )}
        <div className="row-btns">
          {running
            ? <button className="btn" onClick={pauseSaving}>Pause recording</button>
            : !done && !store.readOnly && <button className="btn primary" onClick={save}>{progress.done ? 'Resume recording' : 'Start recording'}</button>}
          {unused > 0 && !running && !store.readOnly && <button className="btn" onClick={() => void prune()}>Remove unused parts</button>}
          <button className="btn" onClick={() => chooseRecording(null)}>Unload</button>
        </div>
      </div>
    </>
  );
}

export function SpeechPanel() {
  const recordingId = useSession((s) => s.recordingId);
  const docId = useSession((s) => s.docId);

  if (!savedSupported()) {
    return (
      <div className="settings">
        <p className="speech-note">Recordings need a browser that can encode and decode Opus audio (a recent Chrome or Edge). This browser can still read aloud live.</p>
      </div>
    );
  }
  if (!docId || isSample()) {
    return <div className="settings"><p className="speech-note">Recordings are kept with books in your library. Add a book to record it.</p></div>;
  }
  return (
    <div className="settings speech">
      <section>
        {recordingId ? <ThisBook /> : <NoRecording />}
      </section>
    </div>
  );
}
