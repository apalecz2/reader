/* Saved speech: save the open book's natural voice on this device, then listen from it with
 * no voice model loaded, at any pace. Shows how much is saved (a strip of the book: click to
 * jump), saving speed and time left, the storage it takes, and every book saved here. */
import { useCallback, useEffect, useReducer, useRef, useState } from 'react';
import { kokoroVoiceLabel, SAVED_FORMATS, type SavedRender } from '@reader/voice';
import * as player from '../player/player';
import { toast, useReader } from '../state/reader';
import { useSettings } from '../state/settings';
import {
  deleteRender, pauseSaving, refreshRenders, savedProfile, savedSupported, startSaving, useSavedSpeech,
} from '../voice/savedSpeech';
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
  const index = useReader((s) => s.index);
  const n = useReader((s) => s.book?.words.length ?? 0);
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
      <canvas ref={ref} role="img" aria-label="How much of the book is saved; click to jump there"
        onClick={(e) => {
          const b = e.currentTarget.getBoundingClientRect();
          if (n) player.go(Math.round(((e.clientX - b.left) / b.width) * (n - 1)));
        }} />
      <small className="speech-legend"><i className="ok" /> saved <i className="warn" /> saving now <i className="acc" /> you are here</small>
    </div>
  );
}

/** The open book: how much is saved, and saving it. */
function ThisBook() {
  const { store, renderer, progress, error } = useSavedSpeech();
  const title = useReader((s) => s.book?.title);
  const v = useSettings((s) => s.settings.voice);
  const [, refresh] = useReducer((x: number) => x + 1, 0);
  // the model loading for saving reports progress through the synthesizer
  useEffect(() => renderer?.synth.onInfo(refresh), [renderer]);

  if (!title) return <p className="speech-note">Open a book to save its speech.</p>;
  if (error) return <p className="speech-note warn">Saved speech couldn’t be opened: {error}</p>;
  if (!store || !progress) return <p className="speech-note">Checking this book’s saved speech…</p>;

  const p = savedProfile();
  const bytes = store.bytes();
  const pct = progress.wordsTotal ? progress.wordsDone / progress.wordsTotal : 0;
  const stats = store.meta.stats;
  const wordsPerMin = stats && stats.renderMs > 0 ? stats.words / (stats.renderMs / 60000) : 0;
  const xrt = stats && stats.renderMs > 0 ? stats.audioS / (stats.renderMs / 1000) : 0;
  const left = progress.wordsTotal - progress.wordsDone;
  const perWord = progress.wordsDone ? bytes / progress.wordsDone : SAVED_FORMATS.find((f) => f.id === p.format)?.bytesPerWord ?? 705;
  const state = renderer?.state ?? (progress.done && !left ? 'done' : 'idle');
  const running = state === 'loading' || state === 'rendering';
  const info = renderer?.synth.info();
  const done = progress.total > 0 && left === 0;

  const save = () => { const why = startSaving(); if (why) toast(why, 4000); };

  return (
    <>
      <div className="row col stack">
        <span>{title}<small>{kokoroVoiceLabel(p.voice)} · Kokoro ×{p.ks.toFixed(2)} · {formatLabel(p.format)}</small></span>
        <Coverage />
        <small>
          {done ? 'The whole book is saved' : `${(pct * 100).toFixed(pct > 0 && pct < 0.1 ? 1 : 0)}% saved`}
          {' · '}{fmtBytes(bytes)}{!done && ` · about ${fmtBytes(perWord * progress.wordsTotal)} for the whole book`}
        </small>
      </div>
      <div className="row col stack">
        {running && info?.status === 'loading' && (
          <><small>Loading the voice model to save with{info.progress != null ? ` · ${Math.round(info.progress * 100)}%` : '…'}</small><LoadBar value={info.progress ?? null} /></>
        )}
        {state === 'rendering' && (
          <small>
            Saving with {renderer!.synth.label.replace(/^Natural voice · /, '')}
            {xrt ? ` at ${xrt.toFixed(1)}× realtime` : ''}{wordsPerMin && left ? ` · about ${fmtDur((left / wordsPerMin) * 60)} left` : ''}.
            {' '}It keeps going while you read or listen, as long as this tab stays open.
          </small>
        )}
        {state === 'paused' && <small>Paused. Everything saved so far is kept.</small>}
        {state === 'error' && <small className="warn">Saving stopped: {renderer!.error}</small>}
        {state !== 'error' && !running && !done && progress.done === 0 && (
          <small>
            Saves from where you are, then the rest of the book{wordsPerMin ? `, in about ${fmtDur((left / wordsPerMin) * 60)}` : ''}.
            The voice model (about 2 GB of memory) is loaded while saving and freed when it stops.
          </small>
        )}
        <div className="row-btns">
          {running
            ? <button className="btn" onClick={pauseSaving}>Pause saving</button>
            : !done && <button className="btn primary" onClick={save}>{progress.done ? 'Resume saving' : 'Save speech for this book'}</button>}
        </div>
      </div>
    </>
  );
}

function Renders() {
  const renders = useSavedSpeech((s) => s.renders);
  const bookId = useReader((s) => s.bookId);
  const [quota, setQuota] = useState<{ usage: number; quota: number } | null>(null);
  const [persisted, setPersisted] = useState<boolean | null>(null);
  useEffect(() => {
    void navigator.storage?.estimate?.().then((e) => setQuota({ usage: e.usage ?? 0, quota: e.quota ?? 0 }));
    void navigator.storage?.persisted?.().then(setPersisted);
  }, [renders]);
  const remove = async (r: SavedRender) => {
    if (!confirm(`Delete the saved speech of “${r.title}” (${kokoroVoiceLabel(r.voice)}, ${fmtBytes(r.bytes)})?`)) return;
    await deleteRender(r);
    toast('Saved speech deleted', 1400);
  };
  const total = renders.reduce((a, r) => a + r.bytes, 0);
  return (
    <section>
      <h3>On this device</h3>
      {!renders.length && <p className="speech-note">No saved speech yet.</p>}
      {renders.map((r) => (
        <div key={r.bookId + r.voice + r.ks + r.format} className={'speech-item' + (r.bookId === bookId ? ' current' : '')}>
          <span>
            {r.title || 'Untitled'}
            <small>
              {kokoroVoiceLabel(r.voice)} · ×{r.ks.toFixed(2)} · {formatLabel(r.format)} · {fmtBytes(r.bytes)}
              {r.segments ? ` · ${Math.min(100, Math.round((r.stored / r.segments) * 100))}% saved` : ''}
            </small>
          </span>
          <button className="icon-btn small" title="Delete this saved speech" aria-label={`Delete saved speech of ${r.title}`} onClick={() => void remove(r)}>×</button>
        </div>
      ))}
      <p className="speech-note">
        {renders.length > 0 && <>Saved speech: {fmtBytes(total)}. </>}
        {quota && <>This site stores {fmtBytes(quota.usage)} of {fmtBytes(quota.quota)} allowed (books and the voice model included). </>}
        {persisted === false && 'The browser may clear it if the disk gets full.'}
      </p>
      {persisted === false && (
        <div className="row-btns"><button className="btn" onClick={() => void navigator.storage.persist().then(setPersisted)}>Keep it when storage is low</button></div>
      )}
    </section>
  );
}

export function SpeechPanel() {
  const { settings, set } = useSettings();
  const v = settings.voice;
  useEffect(() => { void refreshRenders(); }, []);

  if (!savedSupported()) {
    return (
      <div className="settings">
        <p className="speech-note">Saving speech needs a browser that can store files for a site and encode Opus audio (a recent Chrome or Edge). This browser can still read aloud live.</p>
      </div>
    );
  }
  const novel = (bpw: number) => fmtBytes(bpw * 90000);
  return (
    <div className="settings speech">
      <section>
        <h3>This book</h3>
        <ThisBook />
      </section>
      <section>
        <h3>Listening</h3>
        <label className="row">
          <span>Play saved speech<small>When this book has some, the natural voice plays from it: no voice model in memory, no wait to start, any pace. Parts not saved yet are read live.</small></span>
          <input type="checkbox" checked={v.useSaved} onChange={(e) => { set('voice', { useSaved: e.target.checked }); player.voiceSettingsChanged(); }} />
        </label>
        <label className="row col">
          <span>Quality<small>Size of a typical novel (90,000 words). A different quality is saved separately.</small></span>
          <select value={v.savedFormat} onChange={(e) => set('voice', { savedFormat: e.target.value as typeof v.savedFormat })}>
            {SAVED_FORMATS.map((f) => <option key={f.id} value={f.id}>{f.label} · about {novel(f.bytesPerWord)}</option>)}
          </select>
        </label>
        <p className="speech-note">
          Speech is saved in the voice chosen in Settings, at the speed the voice speaks before the browser speeds it up (Settings → Speed-up),
          and stretched to your pace as it plays: one copy covers reading up to about 600 wpm clearly. Pauses aren’t saved, so pause settings never need a new copy.
        </p>
      </section>
      <Renders />
    </div>
  );
}
