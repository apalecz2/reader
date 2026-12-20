/* Voice: what the voice is doing, its settings, and tools to manage it. The top-bar voice chip
 * opens it. Sections, plain first, technical last:
 *  - a status card: the voice in use, its state (loading, ready, unloaded), turn it on, load it;
 *  - Voice: on or off, the voice, the quality preset (voiceOptions.tsx);
 *  - Pace: the set and measured pace, and a warning when this device can't keep up;
 *  - Recording: how far ahead of you the book is recorded, and whether listening at your pace
 *    would catch up with it;
 *  - Advanced (folded; Settings › Advanced opens it too): the engine, speed split, pauses, sync,
 *    what the voice may take from the device, speed and device diagnostics, and troubleshooting
 *    tools (unload, delete the download, reset, clear the replay cache, copy the log).
 * It refreshes once a second while it is in view. */
import { useEffect, useReducer, useRef, useState } from 'react';
import { KokoroVoice, RENDER_DUTY, renderProgress, type VoiceEngine } from '@reader/voice';
import { showPanel } from '../app/workspace';
import { Details, useDetails } from '../app/settingsUi';
import * as player from '../player/player';
import { toast, useReader } from '../state/reader';
import { useSettings } from '../state/settings';
import {
  autoThreads, deleteDownloadedModel, deviceProfile, modelSynths, probeDevice, serverSynth,
} from '../voice/engines';
import { pauseSaving, startSaving, useSavedSpeech } from '../voice/savedSpeech';
import { RENDER_LOAD_OPTIONS, useCpuPressure } from '../voice/systemLoad';
import { VoiceAdvancedOptions, VoiceOptions, VoicePerformance } from './voiceOptions';
import { Icon } from './icons';
import { activeEngine, describe, LoadBar } from '../voice/voiceStatus';
import { catchUp, LIVE_MARGIN, makingSpeed, maxListenWpm, recordedAhead } from '../voice/voiceStats';
import { fmtBytes, fmtDur } from './SpeechPanel';

const round5 = (n: number) => Math.max(5, Math.round(n / 5) * 5);
const minutes = (m: number) => fmtDur(m * 60);

/** Label, value, tooltip, and whether the value is measured as it happens. */
type Row = [string, React.ReactNode, string?, boolean?];

/** Label/value rows. While `live`, measured rows carry a dot and their value flashes when it changes. */
function Stats({ rows, live = false }: { rows: Row[]; live?: boolean }) {
  return (
    <dl className={'vp-stats' + (live ? ' live' : '')}>
      {rows.map(([k, v, tip, measured]) => (
        <div key={k} title={tip} className={measured ? 'measured' : undefined}>
          <dt>{k}</dt>
          {/* a new key remounts the value, replaying the flash */}
          <dd key={measured && live && typeof v === 'string' ? v : undefined}>{v}</dd>
        </div>
      ))}
    </dl>
  );
}

/** Heading badge: whether the section's numbers are updating right now. */
function LiveTag({ on, idle }: { on: boolean; idle: string }) {
  return (
    <span className="vp-live" data-on={on} title={on ? 'These numbers update as it happens' : 'Showing the last values: nothing is updating them now'}>
      <i className="dot" />{on ? 'Live' : idle}
    </span>
  );
}

/* ------------------------------------------------------------ status */
function Now({ engine }: { engine: VoiceEngine }) {
  const enabled = useSettings((s) => s.settings.voice.enabled);
  const unloadAfterMin = useSettings((s) => s.settings.voice.unloadAfterMin);
  const kokoro = engine instanceof KokoroVoice ? engine : null;
  const st = describe(engine, unloadAfterMin);
  const info = kokoro?.status();
  const device = st.where === 'device';
  return (
    <section className="vp-now" aria-label="Voice status">
      <span className="vp-state" data-phase={!enabled ? 'off' : st.phase === 'none' ? 'ready' : st.phase}><i className="dot" />{enabled ? engine.label : 'Read aloud is off'}</span>
      {enabled && <small>{kokoro ? st.line : 'Uses the voices built into your device.'}</small>}
      {enabled && kokoro && st.detail && <Details><small>{st.detail}</small></Details>}
      {st.phase === 'loading' && <LoadBar value={st.progress} />}
      <div className="row-btns">
        {!enabled && <button className="btn primary" onClick={() => player.setVoiceEnabled(true)}>Turn on read aloud</button>}
        {enabled && kokoro && device && st.phase === 'idle' && (
          <button className="btn small" onClick={() => void kokoro.prepare()}>{info?.cached ? 'Load now' : 'Download now (325 MB)'}</button>
        )}
        {enabled && (st.phase === 'error' || st.phase === 'offline' || !kokoro) && (
          <button className="btn small" title="Look again for the natural voice (after installing or starting it)"
            onClick={() => void player.recheckVoice()}>{kokoro ? 'Check again' : 'Look for a natural voice'}</button>
        )}
      </div>
    </section>
  );
}

/* ------------------------------------------------------------ pace */
function Speed({ engine }: { engine: VoiceEngine }) {
  const wpm = useSettings((s) => s.settings.reader.wpm);
  const recording = useSavedSpeech((s) => !!s.renderer?.active());
  const playing = useReader((s) => s.playing);
  const voiceOn = useSettings((s) => s.settings.voice.enabled);
  const reading = playing && voiceOn;
  const pace = engine.pace();
  const details = useDetails();
  // the set pace is what plays (auto-match trims the rate to the wall clock); this is the check
  const rows: Row[] = [
    ['Your pace', `${wpm} wpm`],
    ['Playing at', pace.actualWpm ? `${round5(pace.actualWpm)} wpm` : '—',
      'The pace you actually heard over the last 40 seconds or so, pauses included.', true],
  ];
  const kokoro = engine instanceof KokoroVoice && engine.id !== 'kokoro-saved' ? engine : null;
  const making = kokoro ? makingSpeed(kokoro.stats().recent) : null;
  const limit = making ? making.wpm * LIVE_MARGIN : 0;
  return (
    <section>
      <h3>Pace <LiveTag on={reading} idle="Not reading aloud" /></h3>
      <Stats rows={rows} live={reading} />
      {engine.id === 'kokoro-saved' && <small>Playing from this book’s recording, so any pace works.</small>}
      {limit > 0 && (
        wpm <= limit
          ? details && <small>This device can keep up with your pace.</small>
          : <small className="warn">
              This device can keep up to about {round5(limit)} wpm, so reading may pause at {wpm} wpm.
              Lower the pace, or record the book to listen at any pace.
            </small>
      )}
      {kokoro && recording && <small>A recording is running too, so the live voice is slower until it pauses.</small>}
    </section>
  );
}

/** Advanced: how fast this device makes speech, and the last passages it made. */
function SpeedDetails({ engine }: { engine: VoiceEngine }) {
  if (!(engine instanceof KokoroVoice) || engine.id === 'kokoro-saved') return null;
  const stats = engine.stats();
  const info = engine.status();
  const making = makingSpeed(stats.recent);
  const limit = making ? making.wpm * LIVE_MARGIN : 0;
  const recent = stats.recent.slice(-8).reverse();
  const rows: Row[] = [
    ['Voice makes speech at', making ? `${round5(making.wpm)} wpm · ${making.xrt.toFixed(1)}× faster than playback` : info.rtf ? `${info.rtf.toFixed(1)}× faster than playback` : 'not measured yet',
      making ? `From the last ${making.n} passages made (replays excluded).` : 'Read aloud for a moment to measure it.', true],
    ['Live reading keeps up to', limit ? `about ${round5(limit)} wpm` : '—', `${Math.round(LIVE_MARGIN * 100)}% of the making speed, leaving a margin for slow passages and seeks.`, true],
    ['Voice speed · sped up by', `${stats.ks.toFixed(2)}× · ${stats.pb.toFixed(2)}×`, 'The voice speaks at its own speed; playback is sped up the rest of the way, keeping the pitch.', true],
    ['Kept for replay', `${stats.cachedSegments} passage${stats.cachedSegments === 1 ? '' : 's'} · ${fmtDur(stats.cachedAudioS)} of audio`, undefined, true],
  ];
  return (
    <>
      <h4 className="vp-sub">Speech speed</h4>
      <Stats rows={rows} live={stats.active} />
      {stats.active && stats.targetAheadS > 0 && (
        <div className="row col stack">
          <span>Buffered ahead<small>{Math.round(stats.aheadS)} s of the {Math.round(stats.targetAheadS)} s it aims for · {stats.queued} passage{stats.queued === 1 ? '' : 's'} queued</small></span>
          <LoadBar value={Math.min(1, stats.aheadS / stats.targetAheadS)} />
        </div>
      )}
      {recent.length > 0 && (
        <table className={'vp-table' + (stats.active ? ' live' : '')}>
          <thead><tr><th>Words</th><th>Audio</th><th>Made in</th><th>Speed</th></tr></thead>
          <tbody>
            {recent.map((r) => (
              <tr key={`${r.at}-${r.s}`}>
                <td>{r.e - r.s + 1}</td>
                <td>{r.audioS.toFixed(1)} s</td>
                <td>{r.cached ? 'replay' : `${(r.synthMs / 1000).toFixed(2)} s`}</td>
                <td>{r.cached || !r.synthMs ? '—' : `${((r.audioS * 1000) / r.synthMs).toFixed(1)}×`}</td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
    </>
  );
}

/* ------------------------------------------------------------ recording */
function Recording() {
  const { store, segments, renderer, recording } = useSavedSpeech();
  const index = useReader((s) => s.index);
  const wpm = useSettings((s) => s.settings.reader.wpm);
  const load = useSettings((s) => s.settings.voice.renderLoad);
  const advanced = useSettings((s) => s.settings.reader.advanced);
  const [tryText, setTryText] = useState('');

  if (!recording || !store) {
    return (
      <section>
        <h3>Recording</h3>
        <small>Record the book to listen at any pace, on any of your devices.</small>
        <div className="row-btns"><button className="btn small" onClick={() => showPanel('speech')}>Open Recording</button></div>
      </section>
    );
  }

  const progress = renderProgress(segments, store);
  const ahead = recordedAhead(segments, (k) => store.has(k), index);
  const stats = store.meta.stats;
  const workWpm = stats && stats.renderMs > 0 ? stats.words / (stats.renderMs / 60000) : 0;
  const state = renderer?.state ?? (progress.total && progress.done === progress.total ? 'done' : 'idle');
  const running = state === 'rendering' || state === 'loading';
  // measured over this run once it has gone on a while (rests and slowdowns included); else estimated
  const elapsed = renderer && renderer.state === 'rendering' && renderer.runStart ? performance.now() - renderer.runStart : 0;
  const measured = elapsed > 45_000 && renderer!.runWords > 0;
  const recordWpm = measured ? renderer!.runWords / (elapsed / 60000) : workWpm * RENDER_DUTY[load];
  const tryWpm = +tryText > 0 && +tryText !== wpm ? +tryText : null;
  const listen = tryWpm ?? wpm;
  const leftWords = progress.wordsTotal - progress.wordsDone;
  const loadLabel = RENDER_LOAD_OPTIONS.find((o) => o.id === load)?.short ?? load;

  let stateLabel = 'Not recording';
  if (state === 'loading') stateLabel = 'Getting the voice ready…';
  else if (state === 'rendering') stateLabel = renderer!.resting ? (renderer!.strain ? 'Taking a longer break: the computer is busy' : `Taking a short break (${loadLabel} pace)`) : 'Recording';
  else if (state === 'paused') stateLabel = 'Paused';
  else if (state === 'done') stateLabel = 'The whole book is recorded';
  else if (state === 'error') stateLabel = 'Stopped by a problem';

  const rows: Row[] = [
    ['Status', stateLabel, undefined, true],
    ['Recorded', `${progress.wordsTotal ? Math.round((progress.wordsDone / progress.wordsTotal) * 100) : 0}% · ${fmtBytes(store.bytes())}`, undefined, true],
    ['Ready ahead of you', ahead.toEnd ? 'to the end of the book' : `${minutes(ahead.lead / listen)} of listening`,
      'Recorded without a gap from where you are.', true],
  ];
  if (workWpm) {
    if (advanced) rows.push(['Recording speed', `${round5(recordWpm)} wpm ${measured ? 'now' : `(est., ${loadLabel})`} · ${round5(workWpm)} wpm flat out`,
      'Now: measured over this run, including rests between passages. Flat out: the speed while the voice is working, which recording switches to when playback needs a passage.', true]);
    if (leftWords > 0) rows.push(['Time to finish', running || state === 'idle' || state === 'paused' ? `about ${minutes(leftWords / recordWpm)}` : '—', undefined, true]);
  }

  let outlook: React.ReactNode;
  if (ahead.toEnd) outlook = <small>Everything from here to the end is recorded: listen at any pace.</small>;
  else if (!workWpm) outlook = <small>Record for a minute to see how fast it goes on this device, and how fast you can listen without catching up.</small>;
  else if (!running) {
    outlook = (
      <small className={ahead.lead === 0 ? 'warn' : undefined}>
        {ahead.lead === 0 ? 'The next part isn’t recorded yet.' : `At ${listen} wpm you reach the unrecorded part in about ${minutes(ahead.lead / listen)}.`}
        {' '}Once recording runs, you could listen at up to about {round5(maxListenWpm(ahead.lead, ahead.remaining, recordWpm))} wpm without catching up.
      </small>
    );
  } else {
    const cu = catchUp(ahead.lead, ahead.remaining, listen, recordWpm);
    const max = maxListenWpm(ahead.lead, ahead.remaining, recordWpm);
    outlook = cu.never
      ? <small>At {listen} wpm you won’t catch up with the recording before the end of the book.</small>
      : (
        <small className="warn">
          At {listen} wpm you’d catch up with the recording in about {minutes(cu.inMin ?? 0)}. Wait about {minutes(cu.waitMin)} before listening,
          or listen at up to about {round5(max)} wpm, and you won’t.
        </small>
      );
  }

  return (
    <section>
      <h3>Recording <LiveTag on={running} idle={state === 'done' ? 'Finished' : 'Not recording'} /></h3>
      <Stats rows={rows} live={running} />
      {renderer?.state === 'rendering' && renderer.resting && <LoadBar value={null} />}
      {outlook}
      <Details>
        <label className="row">
          <span>Try another pace<small>{tryWpm == null ? 'Using your pace' : `Showing ${tryWpm} wpm`}</small></span>
          <input type="number" min={50} max={2000} step={10} value={tryText} placeholder={String(wpm)} aria-label="Pace to try, in words per minute"
            onChange={(e) => setTryText(e.target.value)} />
        </label>
      </Details>
      <div className="row-btns">
        {running
          ? <button className="btn small" onClick={pauseSaving}>Pause recording</button>
          : state !== 'done' && !store.readOnly && <button className="btn small" onClick={() => { const why = startSaving(); if (why) toast(why, 5000); }}>{progress.done ? 'Resume recording' : 'Start recording'}</button>}
        <button className="btn small" onClick={() => showPanel('speech')}>Open Recording</button>
      </div>
    </section>
  );
}

/* ------------------------------------------------------------ advanced */
const PRESSURE: Record<string, string> = { nominal: 'Light', fair: 'Moderate', serious: 'Heavy', critical: 'Critical' };

/** What the device offers the voice, and what the voice uses of it. */
function Device({ storage }: { storage: StorageEstimate | null }) {
  const v = useSettings((s) => s.settings.voice);
  const pressure = useCpuPressure();
  const p = deviceProfile();
  const loaded = modelSynths().filter((w) => w.loaded());
  const stored = modelSynths()[0].info().cached;
  const server = serverSynth().info();
  const isolated = (globalThis as { crossOriginIsolated?: boolean }).crossOriginIsolated;
  const threads = v.cpuThreads || autoThreads();
  const serverLine = server.status === 'ready' ? `Ready${server.device ? ` · ${server.device}` : ''}`
    : server.status === 'offline' ? 'Not reachable'
    : server.status === 'idle' ? (server.asleep ? 'Sleeping (starts on first use)' : 'Not checked yet')
    : server.status === 'loading' ? 'Getting ready…' : 'Not available';
  const rows: Row[] = [
    ['Graphics acceleration', p.webgpu == null ? 'Checking…' : p.webgpu ? `Available${p.adapter ? ` · ${p.adapter}` : ''}` : 'Not available'],
    ['Processor', `${p.cores} cores · the voice uses ${isolated ? threads : 1}${isolated ? '' : ' (this page can’t use more)'}`],
    ['System load', pressure ? PRESSURE[pressure] : 'Not reported by this browser', 'How busy your computer is (Chrome and Edge only).', !!pressure],
    ['Memory', p.memoryGB ? `${p.memoryGB} GB or more` : 'Not reported', 'Browsers report at most 8 GB.'],
    ['Voice models in memory', loaded.length ? `${loaded.length} loaded · about ${loaded.length * 2} GB` : 'None'],
    ['Voice downloaded', stored ? 'Yes (325 MB)' : 'No'],
    ['Storage used by the reader', storage?.usage != null ? `${fmtBytes(storage.usage)}${storage.quota ? ` of ${fmtBytes(storage.quota)} allowed` : ''}` : '—'],
    ['Voice server', serverLine],
  ];
  return (
    <>
      <h4 className="vp-sub">This device</h4>
      <Stats rows={rows} live={!!pressure} />
    </>
  );
}

function Tools({ engine, onStorageChanged }: { engine: VoiceEngine; onStorageChanged: () => void }) {
  const kokoro = engine instanceof KokoroVoice ? engine : null;
  const anyLoaded = modelSynths().some((w) => w.loaded());
  const stored = modelSynths()[0].info().cached;

  const deleteModel = async () => {
    if (!confirm('Delete the downloaded voice (325 MB) from this device? It downloads again the next time the natural voice is needed.')) return;
    player.pause();
    const res = await deleteDownloadedModel();
    toast(res === 'deleted' ? 'Voice deleted from this device'
      : res === 'in-use' ? 'The voice is in use (reading aloud or recording): stop it first'
      : 'No downloaded voice was found on this device', 2600);
    onStorageChanged();
  };
  const copyLog = async () => {
    const text = player.currentEngine().report();
    try { await navigator.clipboard.writeText(text); toast('Speech log copied to the clipboard', 1800); } catch { console.log(text); toast('Could not copy. See the browser console', 2500); }
  };

  return (
    <>
      <h4 className="vp-sub">Troubleshooting</h4>
      <div className="row col stack">
        <span>Memory and storage<small>A loaded voice uses about 2 GB of memory; the download takes 325 MB of disk.</small></span>
        <div className="row-btns">
          <button className="btn small" disabled={!anyLoaded} onClick={player.unloadVoice}>Unload voice</button>
          <button className="btn small" disabled={!stored} onClick={() => void deleteModel()}>Delete downloaded voice</button>
        </div>
      </div>
      <div className="row col stack">
        <span>If the voice misbehaves<small>Reset forgets the voice’s learned pace. Clearing saved passages makes them fresh instead of replaying them. The speech log helps when reporting a problem.</small></span>
        <div className="row-btns">
          <button className="btn small" onClick={player.resetVoice}>Reset voice</button>
          {kokoro && <button className="btn small" onClick={() => { player.pause(); kokoro.clearCache(); toast('Saved passages cleared', 1600); }}>Clear saved passages</button>}
          <button className="btn small" onClick={() => void copyLog()}>Copy speech log</button>
        </div>
      </div>
    </>
  );
}

/** Folded technical settings and details; open state is the app-wide "advanced" setting. */
function Advanced({ engine, storage, onStorageChanged }: { engine: VoiceEngine; storage: StorageEstimate | null; onStorageChanged: () => void }) {
  const open = useSettings((s) => s.settings.reader.advanced);
  const set = useSettings((s) => s.set);
  return (
    <section className="advanced">
      <button className="adv-toggle" aria-expanded={open} onClick={() => set('reader', { advanced: !open })}>
        <Icon name="chevronDown" />Advanced
      </button>
      {open && (
        <div className="adv-body">
          <h4 className="vp-sub">Voice</h4>
          <VoiceAdvancedOptions />
          <h4 className="vp-sub">Performance</h4>
          <VoicePerformance />
          <SpeedDetails engine={engine} />
          <Device storage={storage} />
          <BackupSources engine={engine} />
          <Tools engine={engine} onStorageChanged={onStorageChanged} />
        </div>
      )}
    </section>
  );
}

/** The natural voice's fallbacks, and why it isn't in use (no model on the server, no voice server…). */
function BackupSources({ engine }: { engine: VoiceEngine }) {
  const kokoro = engine instanceof KokoroVoice ? engine : null;
  const backups = kokoro?.sources().slice(1) ?? [];
  const { web, server } = player.engineSet();
  const reasons = kokoro ? [] : [...new Set([web, server].map((e) => e.capabilities().reason).filter((r): r is string => !!r && !/^(offline|error|unavailable|idle)$/.test(r)))];
  if (!backups.length && !reasons.length) return null;
  return (
    <>
      {backups.map((b) => <small key={b.label}>Backup: {b.label} · {b.info.status === 'ready' ? 'ready' : 'not available'}</small>)}
      {reasons.map((r) => <small key={r}>{r}</small>)}
    </>
  );
}

/** Bring the Voice view's settings into sight (opening the view if needed). */
export function scrollToVoiceSettings() {
  showPanel('voice');
  // the view may be mounting: try for a moment
  let tries = 0;
  const go = () => {
    const el = document.getElementById('vp-settings');
    if (el && el.offsetParent) { el.scrollIntoView({ block: 'start', behavior: 'smooth' }); el.querySelector<HTMLElement>('input, select')?.focus({ preventScroll: true }); }
    else if (++tries < 20) setTimeout(go, 50);
  };
  requestAnimationFrame(go);
}

export function VoicePanel() {
  const ref = useRef<HTMLDivElement>(null);
  const [, refresh] = useReducer((n: number) => n + 1, 0);
  const [storage, setStorage] = useState<StorageEstimate | null>(null);
  const readStorage = () => { void navigator.storage?.estimate?.().then(setStorage, () => {}); };
  // live numbers: refresh each second, only while in view (side views stay mounted when hidden)
  useEffect(() => {
    const t = setInterval(() => { if (document.visibilityState === 'visible' && ref.current?.offsetParent) refresh(); }, 1000);
    return () => clearInterval(t);
  }, []);
  useEffect(() => player.onPace(refresh), []);
  useEffect(() => { void probeDevice().then(refresh); readStorage(); }, []);
  const engine = activeEngine();
  useEffect(() => engine.onVoicesChanged(refresh), [engine]);
  useEffect(() => { const offs = modelSynths().map((w) => w.onInfo(() => { refresh(); })); return () => offs.forEach((off) => off()); }, []);

  return (
    <div ref={ref} className="settings voice-panel">
      <Now engine={engine} />
      <section id="vp-settings">
        <h3>Settings</h3>
        <VoiceOptions />
      </section>
      <Speed engine={engine} />
      <Recording />
      <Advanced engine={engine} storage={storage} onStorageChanged={readStorage} />
    </div>
  );
}
