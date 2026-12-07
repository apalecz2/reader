/* Pre-render prototype (prototypes/prerender): render a book's voice ahead of time, store it
 * on this device as Opus, and listen from storage with the model unloaded. See
 * docs/prerender-feasibility.md. It uses the app's packages as they are (the voice workers
 * and voice server for synthesis, the book loaders) and its own copy of the player
 * (./kokoroVoice.ts) for playback, speed split and word sync. */
import { useCallback, useEffect, useMemo, useReducer, useRef, useState } from 'react';
import { createRoot } from 'react-dom/client';
import {
  CLARITY, DEFAULT_KOKORO_VOICE, isEnglishKokoroVoice, kokoroVoiceLabel, ServerSynth, WorkerSynth,
  type CalibrationStore, type Synthesizer, type VoiceCalibration, type VoiceHost,
} from '@reader/voice';
import { KokoroVoice } from './kokoroVoice';
import { codecDelay, FORMATS, opusSupported, type Format } from './codec';
import { loadFromFile, loadSample, type LoadedBook } from './book';
import { Renderer } from './renderer';
import { StoredSynth } from './storedSynth';
import { deleteRender, listRenders, opfsSupported, RenderStore, type RenderMeta, type RenderProfile } from './store';
import './prerender.css';

/* ------------------------------------------------------------ synthesizers (shared) */
const MODELS_URL = (import.meta.env.VITE_VOICE_MODELS_URL as string | undefined) || '/models/';
type EngineId = 'webgpu' | 'wasm' | 'server';
const ENGINE_LABEL: Record<EngineId, string> = {
  webgpu: 'This device · WebGPU',
  wasm: 'This device · CPU (WASM)',
  server: 'Voice server',
};

const worker = (prefer: 'webgpu' | 'wasm', other: () => WorkerSynth) => new WorkerSynth({
  prefer,
  createWorker: () => new Worker(new URL('./kokoro.worker.ts', import.meta.url), { type: 'module', name: `kokoro-${prefer}` }),
  modelUrl: MODELS_URL + 'kokoro-timed-fp32.onnx',
  voicesUrl: MODELS_URL + 'voices/',
  ortUrl: '/ort/',
  threads: Math.min(4, navigator.hardwareConcurrency || 4),
  idleUnloadMs: 120000, // live fallback only; the renderer unloads as soon as it stops
  beforeLoad: () => other().unload(),
});
const webSynth: WorkerSynth = worker('webgpu', () => wasmSynth);
const wasmSynth: WorkerSynth = worker('wasm', () => webSynth);
const serverSynth = new ServerSynth('/voice-api');

/** Starting values: the app's defaults (packages/shared settings). */
const DEFAULTS = { wpm: 300, autoPace: true, smart: true, pauseScale: 1, syncMs: 0 };
const synthFor = (e: EngineId): Synthesizer => (e === 'webgpu' ? webSynth : e === 'wasm' ? wasmSynth : serverSynth);

/* ------------------------------------------------------------ helpers */
const VOICES = Object.keys(CLARITY).filter(isEnglishKokoroVoice).sort();
const KS_OPTIONS = [1.0, 1.3, 1.6, 2.0];

function fmtBytes(b: number) {
  if (b >= 1e9) return (b / 1e9).toFixed(2) + ' GB';
  if (b >= 1e6) return (b / 1e6).toFixed(1) + ' MB';
  if (b >= 1e3) return (b / 1e3).toFixed(0) + ' kB';
  return b + ' B';
}
function fmtDur(sec: number) {
  if (!isFinite(sec) || sec < 0) return '–';
  if (sec < 60) return `${Math.round(sec)} s`;
  const m = Math.round(sec / 60);
  if (m < 60) return `${m} min`;
  return `${Math.floor(m / 60)} h ${m % 60} min`;
}
const clamp = (v: number, lo: number, hi: number) => Math.max(lo, Math.min(hi, v));

/** Re-render on a subscription (renderer, synth info). */
function useSub(sub: ((fn: () => void) => () => void) | null) {
  const [, bump] = useReducer((x: number) => x + 1, 0);
  useEffect(() => (sub ? sub(() => bump()) : undefined), [sub]);
}

const memCal = new Map<string, VoiceCalibration>();
const cal: CalibrationStore = { get: (k) => memCal.get(k), set: (k, v) => { if (v) memCal.set(k, v); else memCal.delete(k); } };

let current: Session | null = null;

interface Session {
  book: LoadedBook;
  profile: RenderProfile;
  store: RenderStore;
  renderer: Renderer;
  stored: StoredSynth;
  voice: KokoroVoice;
}

/* ------------------------------------------------------------ the page */
function App() {
  const [bookChoice, setBookChoice] = useState('sample');
  const [book, setBook] = useState<LoadedBook | null>(null);
  const [loadMsg, setLoadMsg] = useState('');
  const [engineId, setEngineId] = useState<EngineId>('webgpu');
  const [profile, setProfile] = useState<RenderProfile>({
    voice: DEFAULT_KOKORO_VOICE, ks: 1.3, format: opusSupported() ? 'opus24' : 'pcm',
  });
  const [session, setSession] = useState<Session | null>(null);
  const [toast, setToast] = useState('');
  const [renders, setRenders] = useState<Awaited<ReturnType<typeof listRenders>>>([]);
  const toastTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const say = useCallback((t: string, ms = 3500) => {
    setToast(t);
    clearTimeout(toastTimer.current);
    toastTimer.current = setTimeout(() => setToast(''), ms);
  }, []);

  // playback state
  const s0 = DEFAULTS;
  const [idx, setIdx] = useState(0);
  const idxRef = useRef(0);
  const [playing, setPlaying] = useState(false);
  const playingRef = useRef(false);
  const [wpm, setWpm] = useState(s0.wpm);
  const [autoPace, setAutoPace] = useState(s0.autoPace);
  const [smart, setSmart] = useState(s0.smart);
  const [pauseScale, setPauseScale] = useState(s0.pauseScale);
  const [syncMs, setSyncMs] = useState(s0.syncMs);
  const [liveFallback, setLiveFallback] = useState(false);
  const [, bumpPace] = useReducer((x: number) => x + 1, 0);

  const refreshRenders = useCallback(() => { void listRenders().then(setRenders).catch(() => setRenders([])); }, []);
  useEffect(() => {
    refreshRenders();
    void codecDelay('opus24');
  }, [refreshRenders]);

  /* ---------------- book */
  const openChoice = useCallback(async (choice: string) => {
    setBookChoice(choice);
    setLoadMsg('Loading the book…');
    try {
      const b = await loadSample();
      setBook(b);
      setLoadMsg('');
    } catch (e) { setLoadMsg(String((e as Error).message || e)); }
  }, []);
  useEffect(() => { void openChoice('sample'); }, [openChoice]);

  const openFile = useCallback(async (file: File) => {
    setBookChoice('file');
    setLoadMsg(`Reading “${file.name}”…`);
    try {
      setBook(await loadFromFile(file, (f) => setLoadMsg(`Reading “${file.name}”… ${Math.round(f * 100)}%`)));
      setLoadMsg('');
    } catch (e) { setLoadMsg(String((e as Error).message || e)); }
  }, []);

  /* ---------------- session: one book × one render profile × one render engine */
  const host = useMemo<VoiceHost>(() => ({
    index: () => idxRef.current,
    setIndex: (i) => {
      idxRef.current = i;
      setIdx(i);
      // playback reached a part that wasn't rendered (a placeholder silence): stop there
      const c = current;
      if (c && c.stored.missing.size) {
        const seg = c.book.segments.find((g) => g.s <= i && i <= g.e);
        if (seg && c.stored.missing.has(seg.key) && !c.store.has(seg.key)) {
          playingRef.current = false;
          setPlaying(false);
          c.voice.stop();
          say('Reached a part that isn’t rendered yet. Resume rendering, or allow the live voice below.', 6000);
        }
      }
    },
    playing: () => playingRef.current,
    onEnd: () => { playingRef.current = false; setPlaying(false); say('End of the book.'); },
    onFailed: (m) => { playingRef.current = false; setPlaying(false); say(m, 7000); },
    onBlocked: () => { playingRef.current = false; setPlaying(false); say('The browser blocked audio: press Play again.'); },
    notify: (m, ms) => say(m, ms ?? 3000),
    onPace: () => bumpPace(),
  }), [say]);

  useEffect(() => {
    if (!book || !opfsSupported()) return;
    let cancelled = false;
    let made: Session | null = null;
    void (async () => {
      const store = await RenderStore.open(book.id, book.title, profile, book.book.words.length, book.segments.length);
      if (cancelled) return;
      const renderer = new Renderer(book, store, synthFor(engineId), profile.format);
      const stored = new StoredSynth(store, book.segments, () => renderer, synthFor(engineId));
      const voice = new KokoroVoice(stored, host, cal);
      made = { book, profile, store, renderer, stored, voice };
      current = made;
      setSession(made);
    })().catch((e) => say('Could not open storage: ' + (e?.message || e), 8000));
    return () => {
      cancelled = true;
      if (made) {
        made.voice.stop();
        made.voice.dispose();
        made.renderer.dispose();
        refreshRenders();
      }
      playingRef.current = false;
      setPlaying(false);
      setSession(null);
    };
  }, [book, profile, engineId, host, say, refreshRenders]);

  useEffect(() => { if (book) { idxRef.current = 0; setIdx(0); } }, [book]);

  useSub(session ? (fn) => session.renderer.onChange(fn) : null);
  useSub(session ? (fn) => session.stored.onInfo(fn) : null);
  const live = synthFor(engineId);
  useSub(useCallback((fn: () => void) => {
    const a = webSynth.onInfo(fn), b = wasmSynth.onInfo(fn), c = serverSynth.onInfo(fn);
    return () => { a(); b(); c(); };
  }, []));

  // refresh the renders list now and then while rendering
  useEffect(() => {
    if (!session) return;
    let last = 0;
    return session.renderer.onChange(() => {
      const st = session.renderer.state;
      if (st !== 'rendering' || Date.now() - last > 5000) { last = Date.now(); refreshRenders(); }
    });
  }, [session, refreshRenders]);


  /* ---------------- playback */
  const voiceSettings = useCallback(() => ({
    wpm, voice: profile.voice, autoPace, smart, syncMs, pauseScale,
  }), [wpm, profile.voice, autoPace, smart, syncMs, pauseScale]);

  useEffect(() => { if (session && playingRef.current) session.voice.update(voiceSettings()); }, [session, voiceSettings]);
  const voiceSettingsRef = useRef(voiceSettings);
  voiceSettingsRef.current = voiceSettings;
  useEffect(() => {
    if (!session) return;
    session.stored.liveFallback = liveFallback;
    // turned on mid-play: replace the placeholder silences already queued with live speech
    if (liveFallback && playingRef.current && session.stored.missing.size) {
      session.stored.missing.clear();
      session.voice.clearCache();
      session.voice.start(session.book.source, voiceSettingsRef.current());
    }
  }, [session, liveFallback]);

  const play = useCallback(() => {
    if (!session) return;
    playingRef.current = true;
    setPlaying(true);
    // drop placeholder silences from an earlier play (those parts may be rendered by now)
    if (session.stored.missing.size) { session.stored.missing.clear(); session.voice.clearCache(); }
    session.voice.start(session.book.source, voiceSettings());
  }, [session, voiceSettings]);
  const pause = useCallback(() => {
    playingRef.current = false;
    setPlaying(false);
    session?.voice.stop();
  }, [session]);
  const seek = useCallback((i: number) => {
    if (!session) return;
    const n = session.book.book.words.length;
    i = clamp(i, 0, n - 1);
    idxRef.current = i;
    setIdx(i);
    if (playingRef.current) session.voice.restart(150);
  }, [session]);

  const segAt = useCallback((i: number) => {
    const segs = session?.book.segments ?? [];
    let lo = 0, hi = segs.length - 1;
    while (lo < hi) { const m = (lo + hi) >> 1; if (segs[m].e >= i) hi = m; else lo = m + 1; }
    return lo;
  }, [session]);
  const step = useCallback((dir: -1 | 1) => {
    if (!session) return;
    const segs = session.book.segments;
    const k = segAt(idxRef.current);
    const target = dir > 0 ? segs[Math.min(segs.length - 1, k + 1)].s
      : (idxRef.current > segs[k].s + 1 ? segs[k].s : segs[Math.max(0, k - 1)].s);
    seek(target);
  }, [session, segAt, seek]);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if ((e.target as HTMLElement)?.closest('input, select, textarea')) return;
      if (e.key === ' ') { e.preventDefault(); if (playingRef.current) pause(); else play(); }
      else if (e.key === 'ArrowRight') { e.preventDefault(); step(1); }
      else if (e.key === 'ArrowLeft') { e.preventDefault(); step(-1); }
      else if (e.key === 'ArrowUp') { e.preventDefault(); setWpm((w) => Math.min(1200, w + 25)); }
      else if (e.key === 'ArrowDown') { e.preventDefault(); setWpm((w) => Math.max(100, w - 25)); }
    };
    addEventListener('keydown', onKey);
    return () => removeEventListener('keydown', onKey);
  }, [play, pause, step]);

  /* ---------------- render actions */
  const r = session?.renderer;
  const rendering = !!r && (r.state === 'rendering' || r.state === 'loading');
  const startRender = () => { if (r) { r.start(idxRef.current); } };
  const removeRender = async (bookId: string, p: RenderProfile) => {
    if (session && session.book.id === bookId && session.profile.voice === p.voice && session.profile.ks === p.ks && session.profile.format === p.format) {
      if (rendering) { say('Pause the render first.'); return; }
      pause();
      await deleteRender(bookId, p);
      setProfile({ ...p }); // reopen it empty
    } else {
      await deleteRender(bookId, p);
    }
    refreshRenders();
  };

  if (!opfsSupported()) {
    return <div className="pr-page"><h1>Pre-render prototype</h1><p className="pr-warn">This browser has no writable private file system (OPFS). Use a recent Chrome or Edge.</p></div>;
  }

  return (
    <div className="pr-page">
      <header className="pr-head">
        <div>
          <h1>Pre-render prototype</h1>
          <p className="pr-muted">Render a book’s natural voice ahead of time, store it on this device, then listen from storage with the voice model unloaded. Findings: <code>docs/prerender-feasibility.md</code>.</p>
        </div>
      </header>
      <Checks />

      <section className="pr-card">
        <h2>1 · Book</h2>
        <div className="pr-row">
          <label>Book
            <select value={bookChoice} disabled={rendering} onChange={(e) => { if (e.target.value !== 'file') void openChoice(e.target.value); }}>
              <option value="sample">Welcome to Reader (built-in sample, ≈ 450 words)</option>
              {bookChoice === 'file' && <option value="file">{book?.title ?? 'Opened file'}</option>}
            </select>
          </label>
          <label className="pr-file">Open a file… <input type="file" accept=".epub,.pdf,.txt,.html,.htm,.xhtml,.md" disabled={rendering} onChange={(e) => { const f = e.target.files?.[0]; if (f) void openFile(f); e.target.value = ''; }} /></label>
        </div>
        <p className="pr-muted">This page runs on its own port, so it can’t see the reader’s library: open a book’s file here.</p>
        {loadMsg && <p className="pr-muted">{loadMsg}</p>}
        {book && <BookFacts book={book} session={session} />}
      </section>

      <section className="pr-card">
        <h2>2 · Render</h2>
        <div className="pr-row">
          <label>Made by
            <select value={engineId} disabled={rendering} onChange={(e) => setEngineId(e.target.value as EngineId)}>
              {(Object.keys(ENGINE_LABEL) as EngineId[]).map((id) => <option key={id} value={id}>{ENGINE_LABEL[id]}</option>)}
            </select>
          </label>
          <label>Voice
            <select value={profile.voice} disabled={rendering} onChange={(e) => setProfile({ ...profile, voice: e.target.value })}>
              {VOICES.map((v) => <option key={v} value={v}>{kokoroVoiceLabel(v)}{v === 'am_eric' ? ' · clearest at speed' : ''}</option>)}
            </select>
          </label>
          <label>Kokoro speed
            <select value={profile.ks} disabled={rendering} onChange={(e) => setProfile({ ...profile, ks: +e.target.value })}>
              {KS_OPTIONS.map((k) => <option key={k} value={k}>×{k.toFixed(1)}{k === 1.3 ? ' (the player’s default)' : ''}</option>)}
            </select>
          </label>
          <label>Stored as
            <select value={profile.format} disabled={rendering} onChange={(e) => setProfile({ ...profile, format: e.target.value as Format })}>
              {FORMATS.filter((f) => f.id === 'pcm' || opusSupported()).map((f) => <option key={f.id} value={f.id}>{f.label}</option>)}
            </select>
          </label>
        </div>
        <p className="pr-muted pr-small">Each voice × speed × format is its own render. Rendering starts at the listening position below and wraps round to fill the rest.</p>
        {session && <RenderPanel session={session} live={live} onStart={startRender} engineLabel={ENGINE_LABEL[engineId]} />}
      </section>

      <section className="pr-card">
        <h2>3 · Listen from storage</h2>
        {session ? (
          <Player
            session={session} idx={idx} playing={playing} onPlay={play} onPause={pause} onSeek={seek} onStep={step}
            wpm={wpm} setWpm={setWpm} autoPace={autoPace} setAutoPace={setAutoPace} smart={smart} setSmart={setSmart}
            pauseScale={pauseScale} setPauseScale={setPauseScale} syncMs={syncMs} setSyncMs={setSyncMs}
            liveFallback={liveFallback} setLiveFallback={setLiveFallback} engineLabel={ENGINE_LABEL[engineId]}
          />
        ) : <p className="pr-muted">Open a book first.</p>}
      </section>

      <section className="pr-card">
        <h2>4 · Memory and storage</h2>
        <MemoryPanel renders={renders} rendering={rendering} />
      </section>

      <section className="pr-card">
        <h2>5 · Renders on this device</h2>
        <RenderList renders={renders} onDelete={removeRender} current={session ? { bookId: session.book.id, ...session.profile } : null} />
      </section>

      {toast && <div className="pr-toast">{toast}</div>}
    </div>
  );
}

/* ------------------------------------------------------------ pieces */
function Checks() {
  const [gpu, setGpu] = useState<boolean | null>(null);
  useEffect(() => {
    const g = (navigator as Navigator & { gpu?: { requestAdapter(): Promise<unknown> } }).gpu;
    if (!g) { setGpu(false); return; }
    g.requestAdapter().then((a) => setGpu(!!a), () => setGpu(false));
  }, []);
  const item = (ok: boolean | null, label: string) => <span className={'pr-check ' + (ok == null ? '' : ok ? 'ok' : 'bad')}>{ok == null ? '…' : ok ? '✓' : '✗'} {label}</span>;
  return (
    <div className="pr-checks">
      {item(gpu, 'WebGPU')}
      {item(opusSupported(), 'Opus (WebCodecs)')}
      {item(opfsSupported(), 'On-device file storage (OPFS)')}
    </div>
  );
}

function BookFacts({ book, session }: { book: LoadedBook; session: Session | null }) {
  const rendered = session?.store.meta.stats;
  // speaking pace of the render (words per minute of audio at its Kokoro speed); 251.5 wpm at ×1.3 measured
  const pace = rendered && rendered.audioS > 20 ? (rendered.words / rendered.audioS) * 60 : 251.5 * ((session?.profile.ks ?? 1.3) / 1.3);
  const voiced = book.segments.filter((s) => !s.silent).length;
  return (
    <div className="pr-facts">
      <Fact label="Words" value={book.book.words.length.toLocaleString()} />
      <Fact label="Read aloud" value={book.spokenWords.toLocaleString()} note="words not marked to skip" />
      <Fact label="Segments" value={voiced.toLocaleString()} note="about a sentence each" />
      <Fact label="Listening time at render speed" value={fmtDur((book.spokenWords / pace) * 60)} note={`at ${Math.round(pace)} wpm`} />
    </div>
  );
}

function Fact({ label, value, note, tone }: { label: string; value: string; note?: string; tone?: 'ok' | 'warn' }) {
  return (
    <div className={'pr-fact' + (tone ? ' ' + tone : '')}>
      <div className="pr-fact-label">{label}</div>
      <div className="pr-fact-value">{value}</div>
      {note && <div className="pr-fact-note">{note}</div>}
    </div>
  );
}

function ModelLine({ synth }: { synth: Synthesizer }) {
  const i = synth.info();
  let text: string;
  if (synth === serverSynth) {
    text = i.status === 'ready' ? `Voice server ready · ${i.device}` : i.status === 'offline' ? 'Voice server not reachable (start workers/voice/server.py)' : `Voice server: ${i.status}`;
  } else if (i.status === 'loading') {
    const st = i.stage;
    const bytes = i.totalBytes ? ` · ${Math.round((i.loadedBytes ?? 0) / 1e6)} of ${Math.round(i.totalBytes / 1e6)} MB` : '';
    text = st === 'download' ? `Downloading the voice model${bytes}` : st === 'cache' ? `Reading the voice model from this device${bytes}`
      : st === 'compile' ? 'Preparing the voice on the ' + (synth === webSynth ? 'GPU' : 'CPU') : st === 'warmup' ? 'Warming up the voice' : 'Loading the voice model';
  } else if (i.status === 'ready') text = `Model loaded (≈ 2 GB) · ${i.device}${i.rtf ? ` · ${i.rtf.toFixed(1)}× realtime` : ''}`;
  else if (i.status === 'error' || i.status === 'unavailable') text = `Unavailable: ${i.error || i.status}`;
  else text = i.unloaded ? 'Model unloaded (memory freed)' : 'Model not loaded';
  const tone = i.status === 'ready' && synth !== serverSynth ? 'warn' : i.status === 'error' || i.status === 'unavailable' || i.status === 'offline' ? 'bad' : '';
  return <div className={'pr-model ' + tone}>{text}{i.status === 'loading' && i.progress != null && <progress value={i.progress} max={1} />}</div>;
}

function RenderPanel({ session, live, onStart, engineLabel }: { session: Session; live: Synthesizer; onStart: () => void; engineLabel: string }) {
  const r = session.renderer;
  const st = r.stats;
  const m = session.store.meta.stats;
  const bytes = session.store.bytes();
  const rate = m && m.renderMs > 0 ? m.words / (m.renderMs / 60000) : 0; // words rendered per minute
  const xrt = m && m.renderMs > 0 ? m.audioS / (m.renderMs / 1000) : 0;
  const left = st.wordsTotal - st.wordsDone;
  const bpw = st.wordsDone ? bytes / st.wordsDone : 0;
  const projected = bpw * st.wordsTotal;
  const pct = st.wordsTotal ? st.wordsDone / st.wordsTotal : 0;
  const running = r.state === 'rendering' || r.state === 'loading';
  const vis = st.visible.ms ? st.visible.audioS / (st.visible.ms / 1000) : 0;
  const hid = st.hidden.ms ? st.hidden.audioS / (st.hidden.ms / 1000) : 0;
  return (
    <div>
      <div className="pr-row">
        {!running && r.state !== 'done' && <button className="pr-primary" onClick={onStart}>{st.done ? 'Resume rendering' : 'Render this book'}</button>}
        {running && <button onClick={() => r.pause()}>Pause</button>}
        {r.state === 'done' && <span className="pr-done">✓ Whole book rendered</span>}
        <label className="pr-check-label"><input type="checkbox" defaultChecked={r.unloadWhenStopped} onChange={(e) => { r.unloadWhenStopped = e.target.checked; }} /> Unload the model when rendering stops</label>
        {r.state !== 'done' && !running && <button onClick={() => live.unload?.()} disabled={!(live as WorkerSynth).loaded?.()}>Unload model now</button>}
      </div>
      <ModelLine synth={live} />
      {r.state === 'error' && <p className="pr-warn">Rendering stopped: {r.error}</p>}
      <div className="pr-progress"><div style={{ width: `${(pct * 100).toFixed(2)}%` }} /></div>
      <div className="pr-muted pr-small">{(pct * 100).toFixed(1)}% · {st.done.toLocaleString()} of {st.total.toLocaleString()} segments · {st.wordsDone.toLocaleString()} of {st.wordsTotal.toLocaleString()} words · {r.state}{running ? ` on ${engineLabel}` : ''}</div>
      <div className="pr-facts">
        <Fact label="Rendering speed" value={xrt ? `${xrt.toFixed(1)}× realtime` : '–'} note={rate ? `${Math.round(rate).toLocaleString()} words/min` : 'measured as it renders'} />
        <Fact label="Time left for this book" value={rate && left ? fmtDur((left / rate) * 60) : left ? '–' : 'done'} note={rate ? `whole book ≈ ${fmtDur((st.wordsTotal / rate) * 60)}` : undefined} />
        <Fact label="Stored so far" value={fmtBytes(bytes)} note={bpw ? `${bpw.toFixed(0)} bytes per word` : undefined} />
        <Fact label="Whole book will take" value={projected ? fmtBytes(projected) : '–'} note={projected ? `a 90k-word novel ≈ ${fmtBytes(bpw * 90000)}` : undefined} />
        <Fact label="Visible tab" value={vis ? `${vis.toFixed(1)}×` : '–'} note={`${fmtDur(st.visible.ms / 1000)} rendering`} />
        <Fact label="Hidden tab" value={hid ? `${hid.toFixed(1)}×` : '–'} note={hid ? (vis && hid < vis * 0.7 ? 'slower in the background' : `${fmtDur(st.hidden.ms / 1000)} rendering`) : 'switch tabs while rendering to test'} tone={hid && vis && hid < vis * 0.7 ? 'warn' : undefined} />
      </div>
      {st.segmentsThisRun > 0 && <p className="pr-muted pr-small">This run: synthesis {fmtDur(st.synthMs / 1000)}, Opus encoding and writing {(st.encodeMs / 1000).toFixed(1)} s ({((st.encodeMs / Math.max(1, st.renderMs)) * 100).toFixed(1)}% of the time).</p>}
    </div>
  );
}

interface PlayerProps {
  session: Session; idx: number; playing: boolean;
  onPlay(): void; onPause(): void; onSeek(i: number): void; onStep(d: -1 | 1): void;
  wpm: number; setWpm(v: number): void; autoPace: boolean; setAutoPace(v: boolean): void;
  smart: boolean; setSmart(v: boolean): void; pauseScale: number; setPauseScale(v: number): void;
  syncMs: number; setSyncMs(v: number): void; liveFallback: boolean; setLiveFallback(v: boolean): void;
  engineLabel: string;
}

function Player(p: PlayerProps) {
  const { session, idx } = p;
  const { book, store, stored, voice } = session;
  const words = book.book.words;
  const pace = voice.pace();
  const ks = store.meta.ks;
  const pb = pace.rate || 1;
  const segs = book.segments;
  let k = 0;
  { let lo = 0, hi = segs.length - 1; while (lo < hi) { const m = (lo + hi) >> 1; if (segs[m].e >= idx) hi = m; else lo = m + 1; } k = lo; }
  const from = segs[Math.max(0, k - 2)]?.s ?? 0;
  const to = segs[Math.min(segs.length - 1, k + 4)]?.e ?? 0;
  const stretchNote = pb >= 3.99 ? 'at the 4× playback limit: the set pace is faster than this render can reach'
    : pb > 2.4 ? 'stretched beyond 2.4×: not covered by the clarity tests'
    : pb < 0.85 ? 'slowed below normal: a render at a lower Kokoro speed would sound more natural' : 'within the tested range';
  const s = stored.stats;
  const curStored = segs[k] && (segs[k].silent || store.has(segs[k].key));
  return (
    <div>
      <Coverage session={session} idx={idx} onSeek={p.onSeek} />
      <div className="pr-stage">
        <div className="pr-word">{words[idx] ?? ''}</div>
        <div className="pr-pos pr-muted">word {(idx + 1).toLocaleString()} of {words.length.toLocaleString()}{curStored ? '' : ' · not rendered yet'}</div>
      </div>
      <div className="pr-text">
        {words.slice(from, to + 1).map((w, n) => {
          const i = from + n;
          const sk = (book.source.flags[i] & 4) !== 0;
          return <span key={i} className={(i === idx ? 'cur ' : '') + (sk ? 'skip' : '')} onClick={() => p.onSeek(i)}>{w} </span>;
        })}
      </div>
      <div className="pr-row pr-controls">
        <button onClick={() => p.onStep(-1)} title="Previous sentence (←)">◀◀</button>
        {p.playing ? <button className="pr-primary" onClick={p.onPause}>❚❚ Pause</button> : <button className="pr-primary" onClick={p.onPlay}>▶ Play</button>}
        <button onClick={() => p.onStep(1)} title="Next sentence (→)">▶▶</button>
        <label className="pr-grow">Pace <b>{p.wpm} wpm</b>
          <input type="range" min={100} max={1200} step={10} value={p.wpm} onChange={(e) => p.setWpm(+e.target.value)} />
        </label>
        <input className="pr-num" type="number" min={100} max={1200} step={10} value={p.wpm} onChange={(e) => p.setWpm(clamp(+e.target.value || 300, 100, 1200))} />
      </div>
      <div className={'pr-readout' + (pb > 2.4 ? ' warn' : '')}>
        Kokoro ×{ks.toFixed(2)} (rendered) · browser stretch ×{pb.toFixed(2)} (pitch kept) · {stretchNote}
        {pace.actualWpm ? ` · measured ${Math.round(pace.actualWpm)} wpm` : ''}
        {pace.status === 'buffering' ? (session.renderer.active() ? ' · waiting for the renderer…' : ' · buffering…') : ''}
      </div>
      <div className="pr-row">
        <label className="pr-check-label"><input type="checkbox" checked={p.autoPace} onChange={(e) => p.setAutoPace(e.target.checked)} /> Match the set pace (learn the voice’s speed)</label>
        <label className="pr-check-label"><input type="checkbox" checked={p.smart} onChange={(e) => p.setSmart(e.target.checked)} /> Smart pauses</label>
        <label>Pause length ×{p.pauseScale.toFixed(2)}
          <input type="range" min={0} max={3} step={0.05} value={p.pauseScale} onChange={(e) => p.setPauseScale(+e.target.value)} />
        </label>
        <label>Word sync {p.syncMs > 0 ? '+' : ''}{p.syncMs} ms
          <input type="range" min={-300} max={300} step={10} value={p.syncMs} onChange={(e) => p.setSyncMs(+e.target.value)} />
        </label>
      </div>
      <div className="pr-row">
        <label className="pr-check-label"><input type="checkbox" checked={p.liveFallback} onChange={(e) => p.setLiveFallback(e.target.checked)} /> Make parts not rendered yet with the live voice ({p.engineLabel}; loads the model)</label>
      </div>
      <p className="pr-muted pr-small">
        From storage: {s.hits} segments (decoded in {s.hits ? (s.decodeMs / s.hits).toFixed(0) : '–'} ms each) · waited for the renderer {s.waits} · live voice {s.live} · not rendered {s.misses}.
        Pauses are added at playback, so pause settings never need a new render. Keys: Space play/pause, ←/→ sentence, ↑/↓ pace.
      </p>
    </div>
  );
}

/** A strip of the whole book: rendered segments, the one rendering, and the playhead. Click to jump. */
function Coverage({ session, idx, onSeek }: { session: Session; idx: number; onSeek(i: number): void }) {
  const ref = useRef<HTMLCanvasElement>(null);
  const { book, store, renderer } = session;
  const n = book.book.words.length;
  const draw = useCallback(() => {
    const c = ref.current;
    if (!c) return;
    const w = c.clientWidth, h = c.clientHeight, dpr = devicePixelRatio || 1;
    if (c.width !== Math.round(w * dpr)) { c.width = Math.round(w * dpr); c.height = Math.round(h * dpr); }
    const g = c.getContext('2d')!;
    g.setTransform(dpr, 0, 0, dpr, 0, 0);
    const css = getComputedStyle(c);
    g.fillStyle = css.getPropertyValue('--surface-2');
    g.fillRect(0, 0, w, h);
    g.fillStyle = css.getPropertyValue('--ok');
    let runFrom = -1;
    const x = (i: number) => (i / n) * w;
    for (const s of book.segments) {
      const have = s.silent || store.has(s.key);
      if (have && runFrom < 0) runFrom = s.s;
      if (!have && runFrom >= 0) { g.fillRect(x(runFrom), 0, Math.max(1, x(s.s) - x(runFrom)), h); runFrom = -1; }
    }
    if (runFrom >= 0) g.fillRect(x(runFrom), 0, w - x(runFrom), h);
    if (renderer.current >= 0) {
      const s = book.segments[renderer.current];
      g.fillStyle = css.getPropertyValue('--warn');
      g.fillRect(x(s.s) - 1, 0, Math.max(3, x(s.e + 1) - x(s.s)), h);
    }
    g.fillStyle = css.getPropertyValue('--accent');
    g.fillRect(x(idx) - 1, 0, 3, h);
  }, [book, store, renderer, idx, n]);
  useEffect(() => { draw(); }, [draw]);
  useEffect(() => {
    let raf = 0;
    const off = renderer.onChange(() => { cancelAnimationFrame(raf); raf = requestAnimationFrame(draw); });
    addEventListener('resize', draw);
    return () => { off(); removeEventListener('resize', draw); cancelAnimationFrame(raf); };
  }, [renderer, draw]);
  return (
    <div>
      <canvas ref={ref} className="pr-coverage" onClick={(e) => {
        const b = e.currentTarget.getBoundingClientRect();
        onSeek(Math.round(((e.clientX - b.left) / b.width) * (n - 1)));
      }} />
      <div className="pr-legend pr-muted pr-small"><i className="ok" /> rendered <i className="warn" /> rendering now <i className="acc" /> listening position · click to jump</div>
    </div>
  );
}

function MemoryPanel({ renders, rendering }: { renders: Awaited<ReturnType<typeof listRenders>>; rendering: boolean }) {
  const [mem, setMem] = useState<{ bytes: number; at: number; model: boolean } | null>(null);
  const [measuring, setMeasuring] = useState(false);
  const canMeasure = crossOriginIsolated && 'measureUserAgentSpecificMemory' in performance;
  const measure = async () => {
    setMeasuring(true);
    try {
      const r = await (performance as Performance & { measureUserAgentSpecificMemory(): Promise<{ bytes: number }> }).measureUserAgentSpecificMemory();
      setMem({ bytes: r.bytes, at: Date.now(), model: webSynth.loaded() || wasmSynth.loaded() });
    } catch { /* not allowed here */ }
    setMeasuring(false);
  };
  const [quota, setQuota] = useState<{ usage: number; quota: number } | null>(null);
  const [persisted, setPersisted] = useState<boolean | null>(null);
  useEffect(() => {
    void navigator.storage.estimate().then((e) => setQuota({ usage: e.usage ?? 0, quota: e.quota ?? 0 }));
    void navigator.storage.persisted?.().then(setPersisted);
  }, [renders]);
  useSub(useCallback((fn: () => void) => { const a = webSynth.onInfo(fn), b = wasmSynth.onInfo(fn); return () => { a(); b(); }; }, []));
  const loaded = [webSynth, wasmSynth].filter((s) => s.loaded());
  const total = renders.reduce((a, r) => a + r.bytes, 0);
  return (
    <div>
      <div className="pr-facts">
        <Fact label="Voice model in memory" value={loaded.length ? 'Loaded' : 'None'} note={loaded.length ? '≈ 2 GB: WASM heap + GPU buffers' : 'listening from storage needs no model'} tone={loaded.length ? 'warn' : 'ok'} />
        <Fact label="Page + worker memory" value={mem ? fmtBytes(mem.bytes) : measuring ? 'measuring…' : '–'}
          note={mem ? `${new Date(mem.at).toLocaleTimeString()}, model ${mem.model ? 'loaded' : 'not loaded'} · without GPU memory` : canMeasure ? 'press Measure' : 'unavailable in this browser'} />
        <Fact label="Renders stored" value={fmtBytes(total)} note={`${renders.length} render${renders.length === 1 ? '' : 's'}`} />
        <Fact label="This site’s storage" value={quota ? fmtBytes(quota.usage) : '–'} note={quota ? `of ${fmtBytes(quota.quota)} allowed · includes the 325 MB model${persisted ? ' · persistent' : ''}` : undefined} />
      </div>
      <div className="pr-row">
        <button onClick={() => void measure()} disabled={!canMeasure || measuring || rendering} title={rendering ? 'Chrome’s measurement can stall the voice worker for a minute: measure while not rendering' : ''}>Measure memory</button>
        <button onClick={() => { webSynth.unload(); wasmSynth.unload(); }} disabled={!loaded.length}>Unload the voice model</button>
        {persisted === false && <button onClick={() => void navigator.storage.persist().then(setPersisted)}>Keep renders when storage is low</button>}
      </div>
      <p className="pr-muted pr-small">
        To see the memory difference, open Chrome’s Task Manager (⋮ → More tools → Task manager) and watch this tab, its “Dedicated Worker” and the GPU Process.
        Measured on the M2 (docs/performance.md): about 2.2 GB with the model loaded, about 365 MB once it’s unloaded.
        “Measure memory” sees this page and the voice worker’s WASM heap (≈ 850 MB with the model loaded) but not GPU memory, and is
        off while rendering: Chrome’s measurement can stall the voice worker for up to a minute.
      </p>
    </div>
  );
}

function RenderList({ renders, onDelete, current }: {
  renders: (RenderMeta & { bytes: number; stored: number })[];
  onDelete(bookId: string, p: RenderProfile): void;
  current: (RenderProfile & { bookId: string }) | null;
}) {
  if (!renders.length) return <p className="pr-muted">No renders yet.</p>;
  return (
    <table className="pr-table">
      <thead><tr><th>Book</th><th>Voice</th><th>Speed</th><th>Format</th><th>Segments</th><th>Size</th><th>Bytes/word</th><th>Rendered at</th><th /></tr></thead>
      <tbody>
        {renders.map((r) => {
          const isCur = current && current.bookId === r.bookId && current.voice === r.voice && current.ks === r.ks && current.format === r.format;
          const st = r.stats;
          return (
            <tr key={r.bookId + r.voice + r.ks + r.format} className={isCur ? 'cur' : ''}>
              <td>{r.title}</td>
              <td>{kokoroVoiceLabel(r.voice)}</td>
              <td>×{r.ks.toFixed(1)}</td>
              <td>{FORMATS.find((f) => f.id === r.format)?.label.split(' (')[0] ?? r.format}</td>
              <td>{r.stored.toLocaleString()} / {r.segments.toLocaleString()}</td>
              <td>{fmtBytes(r.bytes)}</td>
              <td>{st?.words ? (r.bytes / st.words).toFixed(0) : '–'}</td>
              <td>{st && st.renderMs ? `${(st.audioS / (st.renderMs / 1000)).toFixed(1)}× realtime` : '–'}</td>
              <td><button onClick={() => onDelete(r.bookId, { voice: r.voice, ks: r.ks, format: r.format })}>Delete</button></td>
            </tr>
          );
        })}
      </tbody>
    </table>
  );
}

if (matchMedia('(prefers-color-scheme: dark)').matches) document.documentElement.dataset.theme = 'dark';
createRoot(document.getElementById('root')!).render(<App />);

// test hook (end-to-end checks)
(window as unknown as { __prerender: unknown }).__prerender = { webSynth, wasmSynth, serverSynth, session: () => current };
