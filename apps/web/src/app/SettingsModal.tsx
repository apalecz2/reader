/* Settings: the app-wide preferences, in an overlay like VS Code's (⌘/Ctrl+,), with a search box
 * and a list of sections. Settings that belong to one thing live with it instead: a new
 * recording's voice, speed and quality in Recording; applying a clean-up and the AI status in
 * Clean-up; the page's colour and text size in Original. */
import { createContext, useContext, useEffect, useLayoutEffect, useReducer, useRef, useState } from 'react';
import { KokoroVoice, rankVoices, SPLITS, type VoiceEngine, type VoiceOption } from '@reader/voice';
import { applyPreset, deletePreset, resetLayout, saveCurrentAsPreset, setFullSpan, useWorkspace, type FullSpan } from './workspace';
import * as player from '../player/player';
import { toast } from '../state/reader';
import { useSettings } from '../state/settings';
import { autoReason, autoThreads, deviceProfile } from '../voice/engines';
import { RENDER_LOAD_OPTIONS } from '../voice/systemLoad';
import { describe, LoadBar } from '../voice/voiceStatus';
import { useSavedSpeech } from '../voice/savedSpeech';
import { Icon } from '../panels/icons';

/** The search: rows and blocks whose words don't match it are left out. */
const Query = createContext('');
function useMatch(text: string): boolean {
  const q = useContext(Query).trim().toLowerCase();
  if (!q) return true;
  const hay = text.toLowerCase();
  return q.split(/\s+/).every((w) => hay.includes(w));
}

/** A block that isn't a plain row (status, buttons): shown when its words match the search. */
function Find({ text, children }: { text: string; children: React.ReactNode }) {
  return useMatch(text) ? <>{children}</> : null;
}

function Row({ label, note, children, col, keywords = '' }: { label: string; note?: string; children: React.ReactNode; col?: boolean; keywords?: string }) {
  if (!useMatch(`${label} ${note ?? ''} ${keywords}`)) return null;
  return (
    <label className={'row' + (col ? ' col' : '')}>
      <span>{label}{note && <small>{note}</small>}</span>
      {children}
    </label>
  );
}

/** State of a Kokoro engine: each loading step with progress, where it runs, how fast;
 * load or free the model by hand. */
function KokoroStatus({ engine }: { engine: KokoroVoice }) {
  const [, refresh] = useReducer((n: number) => n + 1, 0);
  useEffect(() => engine.onVoicesChanged(refresh), [engine]);
  const unloadAfterMin = useSettings((s) => s.settings.voice.unloadAfterMin);
  const st = describe(engine, unloadAfterMin);
  const info = engine.sources()[0].info;
  let text = st.line;
  if (st.phase === 'ready' && info.exactPhonemes === false) text += ' Pronunciation uses a stand-in espeak build for now, so a few words can sound slightly different from the server voice.';
  const backup = engine.sources().slice(1).find((b) => b.info.status === 'ready');
  if (backup && st.phase !== 'ready') text += ' Until then, the voice server reads aloud.';
  else if (backup) text += ' The voice server is the backup.';
  const device = st.where === 'device';
  return (
    <Find text="natural voice kokoro model load unload download memory status">
    <div className="row col stack voice-status">
      <span>Natural voice<small>{text}</small></span>
      {st.phase === 'loading' && <LoadBar value={st.progress} />}
      {device && st.phase === 'idle' && (
        <div className="row-btns"><button className="btn" onClick={() => void engine.prepare()}>{info.cached ? 'Load now' : 'Download now (325 MB)'}</button></div>
      )}
      {device && st.phase === 'ready' && (
        <div className="row-btns">
          <button className="btn" title="Frees about 2 GB of memory; the voice loads again (a few seconds) when you next read aloud"
            onClick={() => { player.pause(); engine.unload(); toast('Voice unloaded · memory freed', 1600); }}>Unload now</button>
        </div>
      )}
    </div>
    </Find>
  );
}

/** Which bar spans the window. */
function SpanRow() {
  const span = useWorkspace((s) => s.fullSpan);
  return (
    <Row label="Full-height side bar or full-width controls" col keywords="layout side bar controls bar bottom height width span"
      note={span === 'side' ? 'The side bar runs the full height of the window; the controls bar sits under the layout only.' : 'The controls bar runs the full width of the window, under the side bar too.'}>
      <select value={span} aria-label="Which bar spans the window" onChange={(e) => setFullSpan(e.target.value as FullSpan)}>
        <option value="side">Side bar takes the full height</option>
        <option value="controls">Controls bar takes the full width</option>
      </select>
    </Row>
  );
}

const SECTIONS = [
  ['reading', 'Reading'], ['focal', 'Focal Reader'], ['appearance', 'Appearance'], ['voice', 'Read aloud'], ['workspace', 'Workspace'],
] as const;

function Section({ id, title, children }: { id: string; title: string; children: React.ReactNode }) {
  return <section data-section={id}><h3>{title}</h3>{children}</section>;
}

function SettingsBody() {
  const { settings, set } = useSettings();
  const r = settings.reader, v = settings.voice;
  const [voices, setVoices] = useState<VoiceOption[]>([]);
  const presets = useWorkspace((s) => s.presets);
  const active = useWorkspace((s) => s.activePreset);

  // The engine the settings select (Automatic resolved); re-render when its state changes.
  const [, refresh] = useReducer((n: number) => n + 1, 0);
  useSavedSpeech((s) => s.progress); // a loaded recording changes the engine
  const chosen: VoiceEngine = player.pickEngine();
  const savedEngine = chosen === player.engineSet().saved;
  const kokoro = chosen instanceof KokoroVoice ? chosen : null;
  useEffect(() => {
    const load = () => { setVoices(chosen.voices()); refresh(); };
    load();
    const offs = player.voiceEngines().map((e) => e.onVoicesChanged(load));
    return () => offs.forEach((off) => off());
  }, [chosen]);

  const setVoice = (patch: Partial<typeof v>) => { set('voice', patch); player.voiceSettingsChanged(); };
  const voiceKey = kokoro ? 'kokoroVoice' : 'voice';
  // the clearest voices at the set pace (clarity tests)
  const clear = new Set(kokoro ? rankVoices(Math.max(450, r.wpm), voices.map((o) => o.id)).slice(0, 4).map((x) => x.id) : []);
  const voiceValue = kokoro ? v.kokoroVoice : v.voice;
  const webgpu = deviceProfile().webgpu;
  const engineNote = (e: VoiceEngine) => {
    if (e.id === 'kokoro-web' && webgpu === false) return ' — no WebGPU here';
    if (e instanceof KokoroVoice) {
      const st = e.status();
      if (st.status === 'offline') return ' — not reachable';
      if (st.status === 'error' || st.status === 'unavailable') return ' — unavailable';
    }
    return '';
  };

  const copyLog = async () => {
    const text = player.currentEngine().report();
    try { await navigator.clipboard.writeText(text); toast('Speech log copied to the clipboard', 1800); } catch { console.log(text); toast('Could not copy — see the browser console', 2500); }
  };

  return (
    <>
      <Section id="reading" title="Reading">
        <Row label="Smart pauses" note="Linger on punctuation, paragraphs & long words">
          <input type="checkbox" checked={r.smart} onChange={(e) => set('reader', { smart: e.target.checked })} />
        </Row>
        <Row label="Slow start" note="Ease in over the first few words after play">
          <input type="checkbox" checked={r.ramp} onChange={(e) => set('reader', { ramp: e.target.checked })} />
        </Row>
        <Row label={`Rare words: ${r.rarityWeight === 0 ? 'off' : `×${r.rarityWeight.toFixed(1)}`}`} col
          note="More time for unfamiliar words, less for common ones. Your average pace stays the same.">
          <input type="range" min={0} max={2} step={0.1} value={r.rarityWeight} onChange={(e) => set('reader', { rarityWeight: +e.target.value })} />
        </Row>
        {r.smart && (
          <Row label={`Long words: ${r.lengthWeight === 0 ? 'off' : `×${r.lengthWeight.toFixed(1)}`}`} col note="Extra time for words over 8 letters">
            <input type="range" min={0} max={2} step={0.1} value={r.lengthWeight} onChange={(e) => set('reader', { lengthWeight: +e.target.value })} />
          </Row>
        )}
        <Row label="Speed training" note={r.speedRamp.on ? `Rising from ${r.speedRamp.from} to ${r.speedRamp.to} wpm over ${r.speedRamp.minutes} minutes of reading (${Math.min(r.speedRamp.minutes, Math.round(player.rampMinutes()))} done)` : 'Raise your pace gradually as you read'}>
          <input type="checkbox" checked={r.speedRamp.on} onChange={(e) => set('reader', { speedRamp: { ...r.speedRamp, on: e.target.checked } })} />
        </Row>
        {r.speedRamp.on && (
          <Find text="speed training ramp from to over minutes pace wpm">
          <div className="row ramp-row">
            <label>From <input type="number" min={50} max={2000} step={25} value={r.speedRamp.from} onChange={(e) => set('reader', { speedRamp: { ...r.speedRamp, from: +e.target.value || r.speedRamp.from } })} /></label>
            <label>to <input type="number" min={50} max={2000} step={25} value={r.speedRamp.to} onChange={(e) => set('reader', { speedRamp: { ...r.speedRamp, to: +e.target.value || r.speedRamp.to } })} /></label>
            <label>over <input type="number" min={1} max={600} step={5} value={r.speedRamp.minutes} onChange={(e) => set('reader', { speedRamp: { ...r.speedRamp, minutes: +e.target.value || r.speedRamp.minutes } })} /> min</label>
          </div>
          </Find>
        )}
        <Row label="Keep screen awake" note={player.wakeLockSupported() ? 'Stops the display sleeping while playing' : 'Not supported in this browser'}>
          <input type="checkbox" checked={r.keepAwake} disabled={!player.wakeLockSupported()} onChange={(e) => set('reader', { keepAwake: e.target.checked })} />
        </Row>
      </Section>

      <Section id="focal" title="Focal Reader">
        <Row label="View" col note={r.view === 'scroll' ? 'The text scrolls past a reading line, with the current words highlighted.' : 'One word (or chunk) at a time on the focus line.'}>
          <select value={r.view} onChange={(e) => set('reader', { view: e.target.value as typeof r.view })}>
            <option value="rsvp">Focal (one at a time)</option>
            <option value="scroll">Guided scroll</option>
          </select>
        </Row>
        <Row label="Word style" col>
          <select value={r.fixation} onChange={(e) => set('reader', { fixation: e.target.value as typeof r.fixation })}>
            <option value="pivot">Focus letter in colour</option>
            <option value="bold">Bold word starts</option>
            <option value="plain">Plain</option>
          </select>
        </Row>
        <Row label={r.chunkSize === 1 ? 'Words at a time: 1' : `Words at a time: up to ${r.chunkSize}`} col
          note="More words per flash means fewer flashes at the same pace. Chunks never cross a sentence end.">
          <input type="range" min={1} max={4} step={1} value={r.chunkSize} onChange={(e) => set('reader', { chunkSize: +e.target.value })} />
        </Row>
        {r.chunkSize > 1 && (
          <Row label="Break chunks at commas" note="Chunks follow the sentence's phrasing">
            <input type="checkbox" checked={r.chunkPhrase} onChange={(e) => set('reader', { chunkPhrase: e.target.checked })} />
          </Row>
        )}
        <Row label={`Word size ${r.size}px`} col>
          <input type="range" min={28} max={120} step={2} value={r.size} onChange={(e) => set('reader', { size: +e.target.value })} />
        </Row>
      </Section>

      <Section id="appearance" title="Appearance">
        <Row label="Typeface" col>
          <select value={r.font} onChange={(e) => set('reader', { font: e.target.value as typeof r.font })}>
            <option value="serif">Serif</option>
            <option value="sans">Sans-serif</option>
            <option value="mono">Monospace</option>
            <option value="dyslexic">Dyslexia-friendly (if installed)</option>
          </select>
        </Row>
        <Row label="Theme" col>
          <select value={r.theme} onChange={(e) => set('reader', { theme: e.target.value as typeof r.theme })}>
            <option value="system">Match system</option>
            <option value="light">Light</option>
            <option value="dark">Dark</option>
          </select>
        </Row>
      </Section>

      <Section id="voice" title="Read aloud">
        <Row label="Read aloud" note="Speech sets the pace; words follow the voice">
          <input type="checkbox" checked={v.enabled} onChange={(e) => player.setVoiceEnabled(e.target.checked)} />
        </Row>
        <Row label="Voice engine" col note={savedEngine ? 'A recording of this book is loaded, so it plays from there (Recording).' : v.engine === 'auto' ? `Using ${chosen.label}: ${autoReason(player.engineSet(), chosen)}` : undefined}>
          <select value={v.engine} onChange={(e) => setVoice({ engine: e.target.value })}>
            <option value="auto">Automatic (best for this device)</option>
            {player.voiceEngines().map((e) => <option key={e.id} value={e.id}>{e.label}{engineNote(e)}</option>)}
          </select>
        </Row>
        {kokoro && <KokoroStatus engine={kokoro} />}
        {kokoro && kokoro.id !== 'kokoro-server' && (
          <Row label="Free voice memory when idle" col
            note="The natural voice holds about 2 GB of memory while loaded. Unloading frees it; it loads again from this device in a few seconds when you next read aloud.">
            <select value={v.unloadAfterMin} onChange={(e) => set('voice', { unloadAfterMin: +e.target.value })}>
              {[[2, 'After 2 minutes'], [5, 'After 5 minutes'], [15, 'After 15 minutes'], [30, 'After 30 minutes'], [60, 'After an hour'], [0, 'Never (keep it loaded)']]
                .concat([2, 5, 15, 30, 60, 0].includes(v.unloadAfterMin) ? [] : [[v.unloadAfterMin, `After ${v.unloadAfterMin} minutes`]])
                .map(([m, l]) => <option key={m} value={m}>{l}</option>)}
            </select>
          </Row>
        )}
        <Row label="Recording pace" col keywords="load performance gpu cpu freeze slow resources gentle balanced full speed recording"
          note={`${RENDER_LOAD_OPTIONS.find((o) => o.id === v.renderLoad)?.note ?? ''} The natural voice can’t be limited to part of the graphics card, so recording rests between passages instead.`}>
          <select value={v.renderLoad} onChange={(e) => set('voice', { renderLoad: e.target.value as typeof v.renderLoad })}>
            {RENDER_LOAD_OPTIONS.map((o) => <option key={o.id} value={o.id}>{o.label}</option>)}
          </select>
        </Row>
        <Row label="Slow down when the computer is busy" keywords="load performance gpu cpu freeze adaptive pressure recording"
          note="Recording rests longer when the system reports heavy CPU load, or when the voice runs slower than usual because something else is using the graphics card.">
          <input type="checkbox" checked={v.adaptiveLoad} onChange={(e) => set('voice', { adaptiveLoad: e.target.checked })} />
        </Row>
        <Row label="CPU threads for the natural voice" col keywords="load performance cpu cores threads freeze wasm"
          note={`Automatic leaves two cores to the rest of the computer (${autoThreads()} on this device). More threads speed up the CPU voice but leave less for everything else. A loaded voice reloads to apply a change.`}>
          <select value={v.cpuThreads} onChange={(e) => set('voice', { cpuThreads: +e.target.value })}>
            <option value={0}>Automatic ({autoThreads()})</option>
            {Array.from({ length: Math.min(16, navigator.hardwareConcurrency || 4) }, (_, i) => i + 1).map((n) => <option key={n} value={n}>{n}</option>)}
          </select>
        </Row>
        <Row label="Voice" col>
          <select value={voices.some((o) => o.id === voiceValue) ? voiceValue : ''} onChange={(e) => setVoice({ [voiceKey]: e.target.value })}>
            <option value="">{kokoro ? 'Default' : 'Automatic'}</option>
            {voices.map((o) => <option key={o.id} value={o.id}>{o.label}{kokoro && clear.has(o.id) ? ' · clear at speed' : ''}</option>)}
          </select>
        </Row>
        {kokoro && (
          <Row label="Speed-up" keywords="voice kokoro speed fast" col note={SPLITS.find((x) => x.split.kokoroCap === v.kokoroCap)?.note ?? 'Custom split (Voice Lab)'}>
            <select value={SPLITS.find((x) => x.split.kokoroCap === v.kokoroCap && x.split.stretchMax === v.stretchMax)?.id ?? ''}
              onChange={(e) => { const sp = SPLITS.find((x) => x.id === e.target.value); if (sp) setVoice(sp.split); }}>
              {!SPLITS.some((x) => x.split.kokoroCap === v.kokoroCap && x.split.stretchMax === v.stretchMax) && <option value="">Custom (Kokoro ≤{v.kokoroCap}×, stretch ≤{v.stretchMax}×)</option>}
              {SPLITS.map((x) => <option key={x.id} value={x.id}>{x.label}</option>)}
            </select>
          </Row>
        )}
        {kokoro && (
          <Row label={`Pauses between sentences ×${v.pauseScale.toFixed(1)}`} keywords="voice" col>
            <input type="range" min={0} max={2} step={0.1} value={v.pauseScale} onChange={(e) => setVoice({ pauseScale: +e.target.value })} />
          </Row>
        )}
        {kokoro && (
          <Row label={`Voice sync ${v.syncMs > 0 ? '+' : ''}${v.syncMs} ms`} col note="Move words earlier (+) if they trail the voice, e.g. on Bluetooth headphones.">
            <input type="range" min={-300} max={300} step={10} value={v.syncMs} onChange={(e) => set('voice', { syncMs: +e.target.value })} />
          </Row>
        )}
        <Row label="Auto-match pace" note="Learns each voice’s real speed and sets it so the book averages your pace.">
          <input type="checkbox" checked={v.autoPace} onChange={(e) => setVoice({ autoPace: e.target.checked })} />
        </Row>
        <Find text="voice troubleshooting reset stuck slow speech log copy">
        <div className="row col stack">
          <span>Voice troubleshooting<small>If read aloud gets stuck or very slow, reset the voice. Copy the log to see what the speech engine did.</small></span>
          <div className="row-btns"><button className="btn" onClick={player.resetVoice}>Reset voice</button><button className="btn" onClick={copyLog}>Copy speech log</button></div>
        </div>
        </Find>
      </Section>


      <Section id="workspace" title="Workspace">
        <SpanRow />
        <Find text="workspace layout presets save reset delete">
        <div className="preset-list">
          {presets.map((p) => (
            <div key={p.name} className={'preset' + (p.name === active ? ' active' : '')}>
              <button className="btn" title={p.description} onClick={() => applyPreset(p.name)}>{p.name}</button>
              {!p.builtIn && <button className="icon-btn small" title="Delete preset" aria-label={`Delete preset ${p.name}`} onClick={() => deletePreset(p.name)}><Icon name="close" /></button>}
            </div>
          ))}
        </div>
        <div className="row-btns">
          <button className="btn" onClick={() => {
            const name = prompt('Name this layout preset:', active && !presets.find((p) => p.name === active)?.builtIn ? active : 'My layout');
            if (name) { saveCurrentAsPreset(name); toast(`Saved preset “${name}”`, 1400); }
          }}>Save current layout as preset…</button>
          <button className="btn" onClick={resetLayout}>Reset layout</button>
        </div>
        </Find>
      </Section>
    </>
  );
}

/** The settings overlay: search at the top, sections on the left (jump to one), settings on the right. */
export function SettingsModal({ onClose }: { onClose: () => void }) {
  const [query, setQuery] = useState('');
  const [current, setCurrent] = useState<string>(SECTIONS[0][0]);
  const bodyRef = useRef<HTMLDivElement>(null);
  const inputRef = useRef<HTMLInputElement>(null);
  const [shown, setShown] = useState<string[]>(SECTIONS.map((x) => x[0]));
  const spacerRef = useRef<HTMLDivElement>(null);

  // room below the last section, so jumping to any section can bring it to the top
  useEffect(() => {
    const body = bodyRef.current, spacer = spacerRef.current;
    if (!body || !spacer) return;
    const fit = () => {
      const visible = [...body.querySelectorAll<HTMLElement>('section[data-section]')].filter((el) => el.offsetHeight > 0);
      const last = visible[visible.length - 1];
      spacer.style.height = last ? Math.max(0, body.clientHeight - last.offsetHeight - 16) + 'px' : '0px';
    };
    fit();
    const ro = new ResizeObserver(fit);
    ro.observe(body);
    for (const el of body.querySelectorAll('section[data-section]')) ro.observe(el);
    return () => ro.disconnect();
  }, [query]);

  useEffect(() => { inputRef.current?.focus(); }, []);
  useEffect(() => {
    const fn = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault(); e.stopPropagation();
        if (query && document.activeElement === inputRef.current) setQuery(''); else onClose();
      }
    };
    window.addEventListener('keydown', fn, true);
    return () => window.removeEventListener('keydown', fn, true);
  }, [onClose, query]);

  // which sections have anything left after the search (the list hides the empty ones); before
  // paint, so the list never lags the results
  useLayoutEffect(() => {
    const body = bodyRef.current;
    if (!body) return;
    const ids = [...body.querySelectorAll<HTMLElement>('section[data-section]')].filter((el) => el.querySelector('.row, .preset-list')).map((el) => el.dataset.section!);
    setShown(ids);
    setCurrent(ids[0] ?? SECTIONS[0][0]);
    body.scrollTop = 0;
  }, [query]);

  const onScroll = () => {
    const body = bodyRef.current!;
    let at: string = shown[0] ?? SECTIONS[0][0];
    // sections are measured from the top of the scrolling body (it's positioned); hidden ones are skipped
    for (const el of body.querySelectorAll<HTMLElement>('section[data-section]')) if (el.offsetHeight > 0 && el.offsetTop <= body.scrollTop + 24) at = el.dataset.section!;
    setCurrent(at);
  };
  const jump = (id: string) => {
    const body = bodyRef.current!;
    const el = body.querySelector<HTMLElement>(`section[data-section="${id}"]`);
    if (el) body.scrollTo({ top: el.offsetTop - 8 });
    setCurrent(id);
  };

  return (
    <div className="modal settings-overlay" onMouseDown={(e) => { if (e.target === e.currentTarget) onClose(); }}>
      <div className="settings-modal" role="dialog" aria-modal="true" aria-label="Settings">
        <div className="settings-top">
          <Icon name="settings" />
          <input ref={inputRef} type="search" placeholder="Search settings" aria-label="Search settings" value={query} spellCheck={false}
            onChange={(e) => setQuery(e.target.value)} />
          <button className="icon-btn" onClick={onClose} aria-label="Close settings" title="Close (Esc)"><Icon name="close" /></button>
        </div>
        <div className="settings-main">
          <nav className="settings-nav" aria-label="Settings sections">
            {SECTIONS.filter(([id]) => shown.includes(id)).map(([id, title]) => (
              <button key={id} className={current === id ? 'on' : ''} onClick={() => jump(id)}>{title}</button>
            ))}
          </nav>
          <div className="settings settings-body" ref={bodyRef} onScroll={onScroll}>
            <Query.Provider value={query}><SettingsBody /></Query.Provider>
            {!shown.length && <p className="panel-empty">No settings match “{query}”.</p>}
            <div ref={spacerRef} aria-hidden="true" />
          </div>
        </div>
      </div>
    </div>
  );
}
