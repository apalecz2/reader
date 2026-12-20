/* App shell: two pages. The library (LibraryPage), and the workspace on one document: top bar
 * (back to the library, the clean-up and recording loaded), the dockable panels, global keys,
 * overlays. */
import { DockviewReact, themeDark, themeLight, type DockviewReadyEvent, type IWatermarkPanelProps } from 'dockview-react';
import { kokoroVoiceLabel } from '@reader/voice';
import { useCallback, useEffect, useRef, useState } from 'react';
import { handleKey } from '../commands/commands';
import { useServer } from '../library/api';
import { useAuth } from '../auth/auth';
import { SignInPage } from '../auth/SignIn';
import { LibraryPage } from '../library/LibraryPage';
import { installPlayerLifecycle, unloadVoice } from '../player/player';
import { installClean, useClean } from '../state/clean';
import { Icon } from '../panels/icons';
import { useReader } from '../state/reader';
import { chooseCleanup, chooseRecording, installSession, isSample, useSession } from '../state/session';
import { useSettings } from '../state/settings';
import { LoadBar, useVoiceStatus } from '../voice/voiceStatus';
import { registerAppCommands, ui } from './appCommands';
import { CommandPalette, ShortcutsSheet } from './CommandPalette';
import { ChatCleanDialog } from '../panels/ChatCleanDialog';
import { SettingsModal } from './SettingsModal';
import { Select } from './Select';
import { GlobalPopups, NoticeIsland } from './Notifications';
import { useNotices } from '../state/notify';
import { ActivityBar, AddTab, SideBar, TabActions } from './SideBar';
import { PANEL_COMPONENTS, PANEL_DEFS } from './panels';
import { navigate, useRoute } from './route';
import { ControlsBar } from '../panels/ControlsPanel';
import { useTheme } from './themes';
import { choosePreset, fitToWidth, persistLayout, resetLayout, restoreLayout, setPanelDefs, showPanel, toggleControlsBar, toggleSidebar, setSideOpen, useWorkspace } from './workspace';

setPanelDefs(PANEL_DEFS);
registerAppCommands();
installPlayerLifecycle();
installClean();
installSession();

/** The natural voice's state, always in view: loading progress, ready, unloaded. Opens the Voice
 *  view; while a model is loaded, its ⏏ unloads it. */
function VoiceChip() {
  const v = useVoiceStatus();
  if (v.phase === 'none' || (!v.enabled && v.phase !== 'loading')) return null;
  const canUnload = v.where === 'device' && (v.phase === 'ready' || v.phase === 'loading');
  return (
    <span className="voice-chip" data-phase={v.phase}>
      <button className="voice-chip-main" title={`${v.line} ${v.detail}`.trim()} aria-label={`Natural voice: ${v.line} Open the Voice view`}
        onClick={() => (useWorkspace.getState().api ? showPanel('voice') : ui.openSettings())}>
        <i className="dot" />
        <span className="voice-chip-label">{v.short}</span>
        {v.phase === 'loading' && <LoadBar value={v.progress} />}
      </button>
      {canUnload && <button className="voice-chip-unload" title="Unload the voice to free memory (about 2 GB)" aria-label="Unload voice" onClick={unloadVoice}><Icon name="eject" /></button>}
    </span>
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
    <div className="top-group session-pickers" role="group" aria-label="This book">
      <Select icon="page" title="The clean-up read with (skip and reword marks)" aria-label="Clean-up" value={cleanupId ?? ''} onChange={(e) => {
          if (e.target.value === '+') { showPanel('review'); return; }
          chooseCleanup(e.target.value || null);
        }}>
          <option value="">No clean-up</option>
          {doc.cleanups.map((c) => <option key={c.id} value={c.id}>{c.name}{c.id === cleanupId && save === 'unsaved' ? ' •' : ''}</option>)}
          <option value="+">New clean-up…</option>
      </Select>
      <Select icon="voice" title="The recording listened from" aria-label="Recording" value={recordingId ?? ''} onChange={(e) => {
          if (e.target.value === '+') { showPanel('speech'); return; }
          chooseRecording(e.target.value || null);
        }}>
          <option value="">No recording</option>
          {recs.map((r) => <option key={r.id} value={r.id}>{kokoroVoiceLabel(r.voice)} ×{r.ks.toFixed(2)}{r.segments ? ` · ${Math.min(100, Math.round((r.stored / r.segments) * 100))}%` : ''}</option>)}
          <option value="+">New recording…</option>
      </Select>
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

/** Layout presets. While the active one is changed, a dot on the box says so and the list offers to
 *  reset it (choosing the active preset again does the same). */
function PresetPicker() {
  const presets = useWorkspace((s) => s.presets);
  const active = useWorkspace((s) => s.activePreset);
  const modified = useWorkspace((s) => s.modified);
  const compact = useWorkspace((s) => s.compact);
  const label = active || 'Layout';
  const changed = !!active && modified;
  return (
    <div className="preset-picker">
      <Select icon="layout" className={changed ? 'modified' : undefined} value={active && !modified ? active : ''} aria-label={`Workspace layout${changed ? ' (changed)' : ''}`}
        title={`Layout: ${label}${changed ? ' (changed: reset it from this list)' : ''}` + (compact ? ' — compact while the window is narrow (it comes back when there’s room)' : '')}
        onChange={(e) => { if (e.target.value === RESET) resetLayout(); else if (e.target.value) choosePreset(e.target.value); }}>
        <option value="" hidden>{label}</option>
        {changed && <option value={RESET} className="action" title={`Undo your changes to the ${active} layout`}>Reset {active} layout</option>}
        {presets.map((p) => <option key={p.name} value={p.name} title={p.description}>{p.name}</option>)}
      </Select>
    </div>
  );
}
const RESET = '\u0000reset'; // can't clash with a preset's name

/** True while `on`, and for `ms` after it turns off: long enough for something to animate shut. */
function useLinger(on: boolean, ms = 250): boolean {
  const [lingering, setLingering] = useState(on);
  useEffect(() => {
    if (on) { setLingering(true); return; }
    const t = setTimeout(() => setLingering(false), ms);
    return () => clearTimeout(t);
  }, [on, ms]);
  return on || lingering;
}

/** The two pages. */
export function App() {
  const route = useRoute((s) => s.route);
  const dark = useTheme();
  const font = useSettings((s) => s.settings.reader.font);
  const auth = useAuth((s) => s.status);
  useEffect(() => { document.documentElement.dataset.font = font; }, [font]);
  // the cloud build: nothing of the library until signed in
  if (auth === 'loading' || auth === 'signedOut') return <><SignInPage /><GlobalPopups /></>;
  return <>{route.page === 'library' ? <LibraryPage /> : <Workspace dark={dark} />}<GlobalPopups /></>;
}

function Workspace({ dark }: { dark: boolean }) {
  const loading = useReader((s) => s.loading);
  const title = useReader((s) => s.book?.title);
  const author = useReader((s) => s.book?.author);
  const hasSession = useSession((s) => !!s.docId && !!s.doc) && !isSample();
  const online = useServer((s) => s.online);
  const compact = useWorkspace((s) => s.compact);
  const controlsBar = useWorkspace((s) => s.controlsBar);
  const barMounted = useLinger(controlsBar);
  const [settled, setSettled] = useState(false);
  useEffect(() => { const r = requestAnimationFrame(() => setSettled(true)); return () => cancelAnimationFrame(r); }, []);
  const notesOpen = useNotices((s) => s.open);
  const sideOpen = useWorkspace((s) => s.side.open) || notesOpen;
  const fullSpan = useWorkspace((s) => s.fullSpan);
  const mainRef = useRef<HTMLElement>(null);
  const bodyRef = useRef<HTMLDivElement>(null);
  /** The room for the side bar and the layout (compact mode goes by this, not the layout alone,
   *  so opening the side bar doesn't fold the layout). */
  const room = (): [number, number] => [(bodyRef.current?.clientWidth ?? 0) - (bodyRef.current?.querySelector<HTMLElement>('.activity-bar')?.offsetWidth ?? 0), bodyRef.current?.clientHeight ?? 0];
  // the open side bar would squeeze the layout under its panes' minimum widths: it floats over it instead
  const sideW = useWorkspace((s) => s.side.width);
  const [roomW, setRoomW] = useState(0);
  const [layoutMinW, setLayoutMinW] = useState(0);
  const floatSide = compact || roomW - sideW < layoutMinW;
  const [palette, setPalette] = useState(false);
  const [shortcuts, setShortcuts] = useState(false);
  const [chatClean, setChatClean] = useState(false);
  const [settingsOpen, setSettingsOpen] = useState(false);

  ui.openPalette = () => setPalette(true);
  ui.openShortcuts = () => setShortcuts((v) => !v);
  ui.openChatClean = () => setChatClean(true);
  ui.openSettings = () => setSettingsOpen(true);

  useEffect(() => {
    // an overlay takes the keys (⌘/Ctrl+, still closes Settings)
    const onKey = (e: KeyboardEvent) => {
      if (settingsOpen) { if ((e.metaKey || e.ctrlKey) && e.key === ',') { e.preventDefault(); setSettingsOpen(false); } return; }
      if (!palette) handleKey(e);
    };
    document.addEventListener('keydown', onKey);
    return () => document.removeEventListener('keydown', onKey);
  }, [palette, settingsOpen]);

  // books are added on the Library page: a file dropped here is ignored (not opened by the browser)
  useEffect(() => {
    const block = (e: DragEvent) => { if (e.dataTransfer && [...e.dataTransfer.types].includes('Files')) e.preventDefault(); };
    window.addEventListener('dragover', block);
    window.addEventListener('drop', block);
    return () => {
      window.removeEventListener('dragover', block);
      window.removeEventListener('drop', block);
    };
  }, []);

  // a mouse click must not leave focus on a button, or Space/Enter re-press it instead of running
  // shortcuts; keyboard activation (detail 0) keeps focus for keyboard users
  useEffect(() => {
    const fn = (e: MouseEvent) => {
      const a = document.activeElement as HTMLElement | null;
      if (e.detail > 0 && a?.matches('button, input[type="checkbox"], [role="tab"]')) a.blur();
    };
    document.addEventListener('click', fn);
    return () => document.removeEventListener('click', fn);
  }, []);

  const onReady = useCallback((e: DockviewReadyEvent) => {
    restoreLayout(e.api);
    fitToWidth(...room());
    setRoomW(room()[0]);
    setLayoutMinW(e.api.minimumWidth);
    let t: ReturnType<typeof setTimeout> | undefined;
    e.api.onDidLayoutChange(() => { setLayoutMinW(e.api.minimumWidth); clearTimeout(t); t = setTimeout(persistLayout, 300); });
  }, []);

  // compact layout on narrow windows; and keep the last layout if the tab closes mid-change
  useEffect(() => {
    const el = bodyRef.current;
    if (!el) return;
    let raf = 0;
    const ro = new ResizeObserver(() => { cancelAnimationFrame(raf); raf = requestAnimationFrame(() => { fitToWidth(...room()); setRoomW(room()[0]); }); });
    ro.observe(el);
    window.addEventListener('pagehide', persistLayout);
    return () => { ro.disconnect(); cancelAnimationFrame(raf); window.removeEventListener('pagehide', persistLayout); };
  }, []);

  return (
    <div className={'app' + (settled ? ' settled' : '')}>
      <header className={'topbar' + (hasSession ? ' has-session' : '')}>
        {/* where you are: the way out, and the book */}
        <button className="btn exit-btn top-exit" title="Close book and back to the library (H)" aria-label="Back to library" onClick={() => navigate({ page: 'library' })}><Icon name="exit" /><span>Library</span></button>
        <div className="top-book" title={author ? `${title} — ${author}` : title}>
          <h1 className="top-title">{title || (loading ? 'Opening…' : '')}</h1>
          {author && <div className="top-author">{author}</div>}
        </div>
        <div className="top-tools">
        {/* how this book is read: its clean-up and recording */}
        <SessionPickers />
        {/* the workspace: panels and layout */}
        <div className="top-group top-view" role="group" aria-label="Workspace">
          <button className={'icon-btn top-sidebar-toggle' + (sideOpen ? ' active' : '')} title="Side bar (⌘/Ctrl+B)" aria-label="Side bar" aria-pressed={sideOpen} onClick={toggleSidebar}><Icon name="sidebar" /></button>
          <button className={'icon-btn' + (controlsBar ? ' active' : '')} title="Controls bar (⌘/Ctrl+J)" aria-label="Controls bar" aria-pressed={controlsBar} onClick={toggleControlsBar}><Icon name="panelBottom" /></button>
          <PresetPicker />
        </div>
        </div>
        {/* the app: status, commands, settings, help */}
        <div className="top-group top-app" role="group" aria-label="App">
          {!online && <span className="offline-chip" title="Changes, new books and recording wait until the server is back"><i className="dot" /><span>Offline</span></span>}
          <VoiceChip />
          <button className="icon-btn" title="Command palette (Ctrl/⌘ K)" aria-label="Command palette" onClick={() => setPalette(true)}><Icon name="command" /></button>
          <button className={'icon-btn' + (settingsOpen ? ' active' : '')} title="Settings (⌘/Ctrl+,)" aria-label="Settings" onClick={() => setSettingsOpen(true)}><Icon name="settings" /></button>
          <button className="icon-btn top-help" title="Keyboard shortcuts (?)" aria-label="Keyboard shortcuts" onClick={() => setShortcuts(true)}>?</button>
        </div>
        <NoticeIsland openable />
      </header>
      <div className={'app-body' + (compact ? ' compact' : '')} ref={bodyRef}>
      <ActivityBar />
      <SideBar overlay={floatSide} />
      <div className="main-col">
      <main className={'workspace' + (compact ? ' compact' : '')} ref={mainRef}
        onPointerDown={() => { if (floatSide && sideOpen) setSideOpen(false); }}>
        <DockviewReact
          components={PANEL_COMPONENTS}
          onReady={onReady}
          theme={dark ? themeDark : themeLight}
          watermarkComponent={EmptyWorkspace}
          rightHeaderActionsComponent={TabActions}
          leftHeaderActionsComponent={AddTab}
          defaultRenderer="always"
          floatingGroupBounds="boundedWithinViewport"
        />
      </main>
      {/* side bar full height (default): the controls bar sits under the layout only */}
      {barMounted && fullSpan === 'side' && <ControlsBar open={controlsBar} />}
      </div>
      </div>
      {barMounted && fullSpan === 'controls' && <ControlsBar open={controlsBar} />}
      {palette && <CommandPalette onClose={() => setPalette(false)} />}
      {shortcuts && <ShortcutsSheet onClose={() => setShortcuts(false)} />}
      {chatClean && <ChatCleanDialog onClose={() => setChatClean(false)} />}
      {settingsOpen && <SettingsModal onClose={() => setSettingsOpen(false)} />}
      {loading && (
        <div className="loading"><div className="loading-card"><div>{loading.text}</div><div className="bar"><i style={{ width: Math.round(loading.fraction * 100) + '%' }} /></div></div></div>
      )}
    </div>
  );
}
