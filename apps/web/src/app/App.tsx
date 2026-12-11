/* App shell: two pages. The library (LibraryPage), and the workspace on one document: top bar
 * (back to the library, the clean-up and recording loaded), the dockable panels, global keys,
 * drag & drop, overlays. */
import { DockviewReact, themeDark, themeLight, type DockviewReadyEvent, type IWatermarkPanelProps } from 'dockview-react';
import { kokoroVoiceLabel } from '@reader/voice';
import { useCallback, useEffect, useRef, useState } from 'react';
import { handleKey } from '../commands/commands';
import { useServer } from '../library/api';
import { LibraryPage } from '../library/LibraryPage';
import { addFiles, pickFile } from '../library/pick';
import { installPlayerLifecycle } from '../player/player';
import { installClean, useClean } from '../state/clean';
import { Icon } from '../panels/icons';
import { useReader } from '../state/reader';
import { chooseCleanup, chooseRecording, installSession, isSample, useSession } from '../state/session';
import { useSettings } from '../state/settings';
import { LoadBar, useVoiceStatus } from '../voice/voiceStatus';
import { registerAppCommands, ui } from './appCommands';
import { CommandPalette, ShortcutsSheet } from './CommandPalette';
import { ChatCleanDialog } from '../panels/ChatCleanDialog';
import { PANEL_COMPONENTS, PANEL_DEFS } from './panels';
import { navigate, readRoute, useRoute } from './route';
import { ControlsBar } from '../panels/ControlsPanel';
import { applyPreset, fitToWidth, persistLayout, resetLayout, restoreLayout, setPanelDefs, showPanel, toggleControlsBar, useWorkspace } from './workspace';

setPanelDefs(PANEL_DEFS);
registerAppCommands();
installPlayerLifecycle();
installClean();
installSession();

function useDarkMode(): boolean {
  const theme = useSettings((s) => s.settings.reader.theme);
  const [sysDark, setSysDark] = useState(() => matchMedia('(prefers-color-scheme: dark)').matches);
  useEffect(() => {
    const mq = matchMedia('(prefers-color-scheme: dark)');
    const fn = () => setSysDark(mq.matches);
    mq.addEventListener('change', fn);
    return () => mq.removeEventListener('change', fn);
  }, []);
  return theme === 'system' ? sysDark : theme === 'dark';
}

/** The natural voice's state, always in view: loading progress, ready, unloaded. Opens Settings. */
function VoiceChip() {
  const v = useVoiceStatus();
  if (v.phase === 'none' || (!v.enabled && v.phase !== 'loading')) return null;
  return (
    <button className="voice-chip" data-phase={v.phase} title={`${v.line} ${v.detail}`.trim()} aria-label={`Natural voice: ${v.line}`}
      onClick={() => showPanel('settings', true)}>
      <i className="dot" />
      <span>{v.short}</span>
      {v.phase === 'loading' && <LoadBar value={v.progress} />}
    </button>
  );
}

/** What the workspace has loaded: the clean-up and the recording (a recording belongs to one clean-up). */
function SessionPickers() {
  const doc = useSession((s) => s.doc);
  const docId = useSession((s) => s.docId);
  const cleanupId = useSession((s) => s.cleanupId);
  const recordingId = useSession((s) => s.recordingId);
  const save = useClean((s) => s.save);
  if (!docId || isSample() || !doc) return null;
  const recs = doc.recordings.filter((r) => r.cleanupId === cleanupId);
  return (
    <div className="session-pickers">
      <label title="The clean-up read with (skip and reword marks)">
        <Icon name="page" />
        <select aria-label="Clean-up" value={cleanupId ?? ''} onChange={(e) => {
          if (e.target.value === '+') { showPanel('review'); e.target.value = cleanupId ?? ''; return; }
          chooseCleanup(e.target.value || null);
        }}>
          <option value="">No clean-up</option>
          {doc.cleanups.map((c) => <option key={c.id} value={c.id}>{c.name}{c.id === cleanupId && save === 'unsaved' ? ' •' : ''}</option>)}
          <option value="+">New clean-up…</option>
        </select>
      </label>
      <label title="The recording listened from">
        <Icon name="voice" />
        <select aria-label="Recording" value={recordingId ?? ''} onChange={(e) => {
          if (e.target.value === '+') { showPanel('speech'); e.target.value = recordingId ?? ''; return; }
          chooseRecording(e.target.value || null);
        }}>
          <option value="">No recording</option>
          {recs.map((r) => <option key={r.id} value={r.id}>{kokoroVoiceLabel(r.voice)} ×{r.ks.toFixed(2)}{r.segments ? ` · ${Math.min(100, Math.round((r.stored / r.segments) * 100))}%` : ''}</option>)}
          <option value="+">New recording…</option>
        </select>
      </label>
    </div>
  );
}

/** Shown when every panel is closed: a way back, not a blank page. */
function EmptyWorkspace(_: IWatermarkPanelProps) {
  const active = useWorkspace((s) => s.activePreset);
  return (
    <div className="ws-empty">
      <p>No panels are open.</p>
      <div className="ws-empty-btns">
        <button className="btn primary" onClick={() => showPanel('focal')}>Open the Focal Reader</button>
        <button className="btn" onClick={resetLayout}>Reset to the {active || 'Read'} layout</button>
      </div>
    </div>
  );
}

/** Layout presets. Always applies the choice, even the active preset (to undo changes to it). */
function PresetPicker() {
  const presets = useWorkspace((s) => s.presets);
  const active = useWorkspace((s) => s.activePreset);
  const modified = useWorkspace((s) => s.modified);
  const compact = useWorkspace((s) => s.compact);
  const label = active ? `${active}${modified ? ' (changed)' : ''}` : 'Layout';
  return (
    <label className="preset-picker" title={compact ? 'Workspace layout: compact while the window is narrow (it comes back when there’s room)' : 'Workspace layout preset'}>
      <Icon name="layout" />
      <select value="" aria-label="Workspace layout" onChange={(e) => { if (e.target.value) applyPreset(e.target.value); e.target.blur(); }}>
        <option value="" hidden>{label}</option>
        {presets.map((p) => <option key={p.name} value={p.name}>{p.name}{p.name === active ? (modified ? ' · reset' : ' ✓') : ''}</option>)}
      </select>
    </label>
  );
}

/** The two pages. */
export function App() {
  const route = useRoute((s) => s.route);
  const dark = useDarkMode();
  const font = useSettings((s) => s.settings.reader.font);
  useEffect(() => {
    document.documentElement.dataset.theme = dark ? 'dark' : 'light';
    document.documentElement.dataset.font = font;
  }, [dark, font]);
  return route.page === 'library' ? <LibraryPage /> : <Workspace dark={dark} />;
}

function Workspace({ dark }: { dark: boolean }) {
  const loading = useReader((s) => s.loading);
  const title = useReader((s) => s.book?.title);
  const online = useServer((s) => s.online);
  const compact = useWorkspace((s) => s.compact);
  const controlsBar = useWorkspace((s) => s.controlsBar);
  const mainRef = useRef<HTMLElement>(null);
  const [palette, setPalette] = useState(false);
  const [shortcuts, setShortcuts] = useState(false);
  const [chatClean, setChatClean] = useState(false);
  const [dragging, setDragging] = useState(false);

  ui.openPalette = () => setPalette(true);
  ui.openShortcuts = () => setShortcuts((v) => !v);
  ui.openChatClean = () => setChatClean(true);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => { if (!palette) handleKey(e); };
    document.addEventListener('keydown', onKey);
    return () => document.removeEventListener('keydown', onKey);
  }, [palette]);

  // drag & drop a book anywhere
  useEffect(() => {
    let depth = 0;
    const hasFiles = (e: DragEvent) => !!e.dataTransfer && [...e.dataTransfer.types].includes('Files');
    const enter = (e: DragEvent) => { if (hasFiles(e)) { depth++; setDragging(true); e.preventDefault(); } };
    const over = (e: DragEvent) => { if (hasFiles(e)) e.preventDefault(); };
    const leave = (e: DragEvent) => { if (hasFiles(e)) { depth = Math.max(0, depth - 1); if (!depth) setDragging(false); } };
    const drop = async (e: DragEvent) => {
      if (!hasFiles(e)) return;
      e.preventDefault();
      depth = 0;
      setDragging(false);
      const ids = await addFiles([...e.dataTransfer!.files]);
      if (ids.length === 1) { navigate(readRoute(ids[0])); showPanel('focal'); }
    };
    window.addEventListener('dragenter', enter);
    window.addEventListener('dragover', over);
    window.addEventListener('dragleave', leave);
    window.addEventListener('drop', drop);
    return () => {
      window.removeEventListener('dragenter', enter);
      window.removeEventListener('dragover', over);
      window.removeEventListener('dragleave', leave);
      window.removeEventListener('drop', drop);
    };
  }, []);

  // keep mouse clicks from leaving focus on buttons (so Space stays play/pause)
  useEffect(() => {
    const fn = (e: MouseEvent) => { if ((e.target as Element).closest?.('.topbar button, .controls button')) e.preventDefault(); };
    document.addEventListener('mousedown', fn);
    return () => document.removeEventListener('mousedown', fn);
  }, []);

  const onReady = useCallback((e: DockviewReadyEvent) => {
    restoreLayout(e.api);
    fitToWidth(mainRef.current?.clientWidth ?? 0);
    let t: ReturnType<typeof setTimeout> | undefined;
    e.api.onDidLayoutChange(() => { clearTimeout(t); t = setTimeout(persistLayout, 300); });
  }, []);

  // compact layout on narrow windows; and keep the last layout if the tab closes mid-change
  useEffect(() => {
    const el = mainRef.current;
    if (!el) return;
    let raf = 0;
    const ro = new ResizeObserver(() => { cancelAnimationFrame(raf); raf = requestAnimationFrame(() => fitToWidth(el.clientWidth)); });
    ro.observe(el);
    window.addEventListener('pagehide', persistLayout);
    return () => { ro.disconnect(); cancelAnimationFrame(raf); window.removeEventListener('pagehide', persistLayout); };
  }, []);

  return (
    <div className="app">
      <header className="topbar">
        <button className="btn" title="Library (H)" onClick={() => navigate({ page: 'library' })}><Icon name="library" /><span>Library</span></button>
        <div className="top-title" title={title}>{title || ''}</div>
        <SessionPickers />
        {!online && <span className="offline-chip" title="Changes, new books and recording wait until the server is back">Server unreachable</span>}
        <div className="top-panels">
          <button className="icon-btn" title="Add a book (O)" aria-label="Add a book" onClick={() => pickFile().then((ok) => ok && showPanel('focal'))}><Icon name="open" /></button>
          <button className="icon-btn" title="Chapters (T)" aria-label="Chapters" onClick={() => showPanel('chapters', true)}><Icon name="toc" /></button>
          <button className="icon-btn" title="Original page (P)" aria-label="Original page" onClick={() => showPanel('original', true)}><Icon name="page" /></button>
          <button className="icon-btn" title="Settings" aria-label="Settings" onClick={() => showPanel('settings', true)}><Icon name="settings" /></button>
          <button className={'icon-btn' + (controlsBar ? ' active' : '')} title="Controls bar (⌘/Ctrl+J)" aria-label="Controls bar" aria-pressed={controlsBar} onClick={toggleControlsBar}><Icon name="panelBottom" /></button>
        </div>
        <div className="spacer" />
        <VoiceChip />
        <PresetPicker />
        <button className="icon-btn" title="Command palette (Ctrl/⌘ K)" aria-label="Command palette" onClick={() => setPalette(true)}><Icon name="command" /></button>
        <button className="icon-btn" title="Keyboard shortcuts (?)" aria-label="Keyboard shortcuts" onClick={() => setShortcuts(true)}>?</button>
      </header>
      <main className={'workspace' + (compact ? ' compact' : '')} ref={mainRef}>
        <DockviewReact
          components={PANEL_COMPONENTS}
          onReady={onReady}
          theme={dark ? themeDark : themeLight}
          watermarkComponent={EmptyWorkspace}
          defaultRenderer="always"
          floatingGroupBounds="boundedWithinViewport"
        />
      </main>
      {controlsBar && <ControlsBar />}
      {palette && <CommandPalette onClose={() => setPalette(false)} />}
      {shortcuts && <ShortcutsSheet onClose={() => setShortcuts(false)} />}
      {chatClean && <ChatCleanDialog onClose={() => setChatClean(false)} />}
      {loading && (
        <div className="loading"><div className="loading-card"><div>{loading.text}</div><div className="bar"><i style={{ width: Math.round(loading.fraction * 100) + '%' }} /></div></div></div>
      )}
      {dragging && <div className="drop"><div>Drop to add to the library and open</div></div>}
    </div>
  );
}
