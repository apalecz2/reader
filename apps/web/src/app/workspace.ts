/* Workspace layout: VS Code–style splits and tab groups (dockview), presets, and
 * persistence. Panels are registered by id (see panels.tsx); presets are data, so
 * users can save their own and new panels (Summary, Clean-up Review…) slot in.
 *
 * Kept hard to break:
 *   - every panel keeps its content alive when it's hidden behind another tab or moved
 *     (renderer 'always'); the page view's frame would otherwise reload blank;
 *   - each panel has a minimum size, so a split can't crush it until its content overlaps;
 *   - a stored layout is checked before it's loaded: panels that no longer exist are dropped,
 *     and current titles, renderer and minimum sizes are applied. If it still fails to load,
 *     the preset is used instead, with a notice;
 *   - when the workspace is narrow or short (a phone either way up, a small window) it switches to compact mode: every
 *     open panel as a tab in one group, with dragging into splits and floating off. The full
 *     layout is kept and comes back when there's room, with any panels opened or closed meanwhile;
 *   - choosing a preset always applies it, even the active one, so a changed layout can be reset;
 *   - the side views (Chapters, Clean-up, Voice, Recording, Voice Lab) each live in one of two places:
 *     the side bar left of the workspace (outside the layout, one view at a time, VS Code–style,
 *     toggled with ⌘/Ctrl+B), or as a tab in the layout. Never both; each remembers its place, and its
 *     activity bar icon always brings it to the side bar (from a tab too);
 *   - layout changes the user makes (panels opened, closed, moved) animate; a window resize, a split
 *     dragged, or the side bar's and controls bar's own slides don't (the layout follows those), and
 *     a preset (or any rebuild) snaps;
 *   - the playback controls are shown one of two ways, never both: the controls bar pinned under
 *     the workspace (outside the layout, no tab header; toggled like VS Code's panel), or the
 *     Controls panel, which opens as a split under the active page. Other panels don't open into
 *     its group, and compact mode keeps it under the tabs;
 *   - a book's companions (summaries, notes, attached files) open as tabs too, many at once: their
 *     panel id is `c:<companion id>`, all drawn by the 'companion' component. The layout is shared by
 *     every book, so tabs of another book's companions close when a book is opened.
 */
import type { DockviewApi, DockviewGroupPanel, SerializedDockview } from 'dockview-react';
import { create } from 'zustand';
import { toast, toastError } from '../state/reader';
import { setNoticesOpen, useNotices } from '../state/notify';
import { isSample, useSession } from '../state/session';

export type StaticPanelId = 'focal' | 'controls' | 'original' | 'chapters' | 'review' | 'lab' | 'speech' | 'voice';
/** A companion's tab. */
export type CompanionPanelId = `c:${string}`;
export type PanelId = StaticPanelId | CompanionPanelId;
export const COMPANION_COMPONENT = 'companion';
export const isCompanionPanel = (id: string): id is CompanionPanelId => id.startsWith('c:');
export const companionPanelId = (companionId: string): CompanionPanelId => `c:${companionId}`;

export interface PanelDef {
  id: StaticPanelId;
  title: string;
  /** Where it opens when added on its own. */
  defaultPosition: 'left' | 'right' | 'center' | 'below';
  /** Initial width/height hint in px. */
  size?: number;
  /** Smallest size it stays usable at (px). */
  minWidth?: number;
  minHeight?: number;
}

/** A preset places panels in a simple structure; dockview serializes the real layout. */
export interface PresetSpec {
  /** Columns left→right; each column is a list of tab-grouped panels (first is active). */
  columns: { panels: StaticPanelId[]; size?: number }[];
}

export interface Preset {
  name: string;
  builtIn: boolean;
  /** One line on what it's for (the layout picker's and Settings' tooltip). */
  description?: string;
  spec?: PresetSpec;
  layout?: SerializedDockview;
  /** The controls bar under the workspace: shown or hidden when the preset is applied (unset:
   *  left as it is). A layout holding the Controls panel never shows the bar. */
  controls?: 'bar' | 'hidden';
  /** The side bar: the view it opens on, or closed (unset: left as it is). */
  sidebar?: SideViewId | 'closed';
}

/** Views that can live in the side bar (or as tabs). */
export type SideViewId = 'chapters' | 'review' | 'speech' | 'voice' | 'lab';
export const SIDE_VIEWS: SideViewId[] = ['chapters', 'review', 'speech', 'voice', 'lab'];
/** The views under the activity bar's one Listen icon: tabs at the top of the side bar. */
export const LISTEN_VIEWS: SideViewId[] = ['voice', 'speech', 'lab'];
export const isSideView = (id: string): id is SideViewId => (SIDE_VIEWS as string[]).includes(id);
export interface SideBarState { open: boolean; view: SideViewId; width: number }
type Homes = Record<SideViewId, 'side' | 'tab'>;
const SIDE_KEY = 'reader:sidebar';
export const SIDE_MIN = 180;

/* The Focal Reader no longer holds the controls (the bar does), so it gets by narrower; Clean-up
 * and Recording now hold their own settings, so they get more room. */
export const BUILT_IN_PRESETS: Preset[] = [
  {
    name: 'Read', builtIn: true, controls: 'bar', sidebar: 'chapters', description: 'Chapters in the side bar, the Focal Reader and the page side by side',
    spec: { columns: [{ panels: ['focal'] }, { panels: ['original'], size: 500 }] },
  },
  {
    name: 'Listen', builtIn: true, controls: 'bar', sidebar: 'closed', description: 'Only the Focal Reader and the controls',
    spec: { columns: [{ panels: ['focal'] }] },
  },
  {
    name: 'Browse', builtIn: true, controls: 'bar', sidebar: 'chapters', description: 'The page in the middle, to follow along or look around',
    spec: { columns: [{ panels: ['original'] }, { panels: ['focal'], size: 360 }] },
  },
  {
    name: 'Process', builtIn: true, controls: 'bar', sidebar: 'review', description: 'Clean up and record the book (side bar), checked against the page',
    spec: { columns: [{ panels: ['original'] }, { panels: ['focal'], size: 340 }] },
  },
  {
    // the Lab plays its passages itself, on its own stage: no reader, no controls
    name: 'Lab', builtIn: true, controls: 'hidden', sidebar: 'closed', description: 'The Voice Lab on its own (it plays its passages itself)',
    spec: { columns: [{ panels: ['lab'] }] },
  },
];

/** Panels that sit in a split of their own, under a page, rather than as a tab among the others. */
const BARS: string[] = ['controls'];
const isBar = (id: string) => BARS.includes(id);

/** Below this workspace width (or height) the layout goes compact; at or above WIDE_FROM (and
 *  TALL_FROM) it comes back. */
export const COMPACT_BELOW = 760;
export const WIDE_FROM = 840;
export const COMPACT_BELOW_H = 480;
export const TALL_FROM = 540;
/** A panel opened beside others takes at most this share of the workspace width. */
const MAX_SHARE = 0.4;

const LAYOUT_KEY = 'reader:layout';
const CONTROLS_BAR_KEY = 'reader:controls-bar';
const CHANGED_KEY = 'reader:layout-changed';
const PRESETS_KEY = 'reader:presets';
const ACTIVE_KEY = 'reader:preset';

interface WorkspaceState {
  api: DockviewApi | null;
  presets: Preset[];
  activePreset: string | null;
  /** Panels were opened, closed or moved since the preset was applied. */
  modified: boolean;
  /** Narrow workspace: one tab group (see fitToWidth). */
  compact: boolean;
  /** The controls bar under the workspace is shown (off while the Controls panel is open). */
  controlsBar: boolean;
  /** The side bar: open or not, the view it shows, its width. */
  side: SideBarState;
  /** Where each side view lives when it's shown: the side bar or a tab. */
  homes: Homes;
  /** Which one spans the window: the side bar (full height, the controls bar under the layout
   *  only) or the controls bar (full width, under the side bar too). */
  fullSpan: FullSpan;
}

export type FullSpan = 'side' | 'controls';
const SPAN_KEY = 'reader:full-span';

function loadSide(): { side: SideBarState; homes: Homes } {
  const homes: Homes = { chapters: 'side', review: 'side', speech: 'side', voice: 'side', lab: 'tab' };
  const side: SideBarState = { open: true, view: 'chapters', width: 280 };
  try {
    const j = JSON.parse(localStorage.getItem(SIDE_KEY) || 'null');
    if (j && typeof j === 'object') {
      if (typeof j.open === 'boolean') side.open = j.open;
      if (isSideView(j.view)) side.view = j.view;
      if (typeof j.width === 'number' && isFinite(j.width)) side.width = Math.max(SIDE_MIN, Math.round(j.width));
      for (const v of SIDE_VIEWS) if (j.homes?.[v] === 'side' || j.homes?.[v] === 'tab') homes[v] = j.homes[v];
    }
  } catch { /* defaults */ }
  return { side, homes };
}

function loadUserPresets(): Preset[] {
  try {
    const list = JSON.parse(localStorage.getItem(PRESETS_KEY) || '[]');
    return Array.isArray(list) ? (list as Preset[]).filter((p) => p && typeof p.name === 'string').map((p) => ({ ...p, builtIn: false })) : [];
  } catch { return []; }
}

export const useWorkspace = create<WorkspaceState>(() => ({
  api: null,
  presets: [...BUILT_IN_PRESETS, ...loadUserPresets()],
  activePreset: localStorage.getItem(ACTIVE_KEY) ?? 'Read',
  modified: localStorage.getItem(CHANGED_KEY) === '1',
  compact: false,
  controlsBar: localStorage.getItem(CONTROLS_BAR_KEY) !== '0',
  ...loadSide(),
  fullSpan: localStorage.getItem(SPAN_KEY) === 'controls' ? 'controls' : 'side',
}));
useWorkspace.subscribe((s, prev) => {
  if (s.modified !== prev.modified) { try { localStorage.setItem(CHANGED_KEY, s.modified ? '1' : ''); } catch { /* storage full */ } }
  if (s.controlsBar !== prev.controlsBar) { try { localStorage.setItem(CONTROLS_BAR_KEY, s.controlsBar ? '1' : '0'); } catch { /* storage full */ } }
  if (s.fullSpan !== prev.fullSpan) { try { localStorage.setItem(SPAN_KEY, s.fullSpan); } catch { /* storage full */ } }
  if (s.side !== prev.side || s.homes !== prev.homes) { try { localStorage.setItem(SIDE_KEY, JSON.stringify({ ...s.side, homes: s.homes })); } catch { /* storage full */ } }
});

let panelDefs: Record<string, PanelDef> = {};
export function setPanelDefs(defs: PanelDef[]) { panelDefs = Object.fromEntries(defs.map((d) => [d.id, d])); }
const ORDER = (): string[] => Object.keys(panelDefs);

const companionTitle = (id: CompanionPanelId) => useSession.getState().doc?.companions?.find((c) => `c:${c.id}` === id)?.title ?? 'Companion';
/** A panel's definition: registered, or made up for a companion's tab. */
function def(id: string): { title: string; minWidth?: number; minHeight?: number; size?: number } | undefined {
  if (panelDefs[id]) return panelDefs[id];
  if (isCompanionPanel(id)) return { title: companionTitle(id), minWidth: 260, minHeight: 200 };
  return undefined;
}

/* ------------------------------------------------------------ panel options */
function panelOptions(id: PanelId) {
  const d = def(id);
  return {
    id, component: isCompanionPanel(id) ? COMPANION_COMPONENT : id, title: d?.title ?? id,
    renderer: 'always' as const,
    minimumWidth: d?.minWidth ?? 200,
    minimumHeight: d?.minHeight ?? 140,
  };
}

type Position = NonNullable<Parameters<DockviewApi['addPanel']>[0]['position']>;

function addPanel(api: DockviewApi, id: PanelId, position?: Position) {
  return api.addPanel({ ...panelOptions(id), position });
}



/* ------------------------------------------------------------ our own changes vs the user's */
let quiet = 0;
/** Run layout changes the user didn't make (they don't mark the layout as changed). */
function quietly<T>(fn: () => T): T {
  quiet++;
  try { return fn(); } finally { quiet--; }
}

function markModified() {
  if (quiet) return;
  if (!useWorkspace.getState().modified) useWorkspace.setState({ modified: true });
}

/* ------------------------------------------------------------ stored layouts */
type Json = any; // dockview's serialized grid, walked loosely

/** Make a stored layout safe to load with today's panels: drop unknown panels (and groups
 *  left empty), and apply current titles, renderer and minimum sizes. Null if nothing is left. */
export function prepareLayout(layout: SerializedDockview, known: string[] = ORDER()): SerializedDockview | null {
  let json: Json;
  try { json = JSON.parse(JSON.stringify(layout)); } catch { return null; }
  if (!json || typeof json !== 'object' || !json.grid?.root || !json.panels || typeof json.panels !== 'object') return null;
  const ok = (id: string) => (known.includes(id) && json.panels[id]?.contentComponent === id)
    || (isCompanionPanel(id) && json.panels[id]?.contentComponent === COMPANION_COMPONENT);
  const fixGroup = (data: Json): boolean => {
    if (!data || !Array.isArray(data.views)) return false;
    data.views = data.views.filter((v: string) => ok(v));
    if (!data.views.length) return false;
    if (!data.views.includes(data.activeView)) data.activeView = data.views[0];
    return true;
  };
  const walk = (node: Json): boolean => {
    if (!node || typeof node !== 'object') return false;
    if (node.type === 'leaf') return fixGroup(node.data);
    if (node.type === 'branch' && Array.isArray(node.data)) {
      node.data = node.data.filter(walk);
      return node.data.length > 0;
    }
    return false;
  };
  const gridLeft = walk(json.grid.root);
  if (!gridLeft) json.grid.root = { type: 'branch', data: [], size: json.grid.root?.size ?? 0 };
  json.floatingGroups = Array.isArray(json.floatingGroups) ? json.floatingGroups.filter((f: Json) => fixGroup(f?.data)) : [];
  delete json.popoutGroups; // popouts aren't used: never restore one
  const used = new Set<string>();
  const collect = (node: Json) => {
    if (node?.type === 'leaf') for (const v of node.data.views) used.add(v);
    else if (node?.type === 'branch') node.data.forEach(collect);
  };
  collect(json.grid.root);
  for (const f of json.floatingGroups) for (const v of f.data.views) used.add(v);
  if (!used.size) return null;
  const panels: Json = {};
  for (const id of used) {
    const d = def(id);
    panels[id] = {
      ...json.panels[id],
      title: d?.title ?? json.panels[id].title,
      renderer: 'always',
      minimumWidth: d?.minWidth ?? 200,
      minimumHeight: d?.minHeight ?? 140,
    };
  }
  json.panels = panels;
  return json as SerializedDockview;
}

/** Load a stored layout. False if it couldn't be (the workspace is then left empty). */
function loadLayout(api: DockviewApi, layout: SerializedDockview | null | undefined): boolean {
  const ready = layout ? prepareLayout(layout) : null;
  if (!ready) return false;
  try {
    // panels open before and after keep their content (no remount, no flicker)
    quietly(() => api.fromJSON(ready, { reuseExistingPanels: true }));
    syncCompanionTabs();
    return api.panels.length > 0;
  } catch (e) {
    console.warn('Stored layout could not be loaded', e);
    try { quietly(() => api.clear()); } catch { /* already empty */ }
    return false;
  }
}

/** A preset's columns as a stored layout, so it loads like one: panels open in both layouts are
 *  kept (not re-created, which would blank them for a frame). */
export function specLayout(spec: PresetSpec, width: number, height: number): SerializedDockview {
  const cols = spec.columns.map((c) => ({ ...c, panels: c.panels.filter((p) => panelDefs[p]) })).filter((c) => c.panels.length);
  // a column's width hint, capped to a share of the workspace
  const sized = cols.map((c) => (c.size ? Math.round(Math.max(160, Math.min(c.size, width * MAX_SHARE))) : 0));
  const free = cols.length - sized.filter(Boolean).length;
  const rest = Math.max(0, width - sized.reduce((a, b) => a + b, 0));
  const panels: Json = {};
  for (const c of cols) for (const p of c.panels) panels[p] = { id: p, contentComponent: p, title: panelDefs[p].title };
  return {
    grid: {
      root: {
        type: 'branch', size: height,
        data: cols.map((c, i) => ({
          type: 'leaf', size: sized[i] || Math.floor(rest / free),
          data: { views: c.panels, activeView: c.panels[0], id: `preset-${i}` },
        })),
      },
      width, height, orientation: 'HORIZONTAL',
    },
    panels,
    activeGroup: 'preset-0',
  } as unknown as SerializedDockview;
}

function build(api: DockviewApi, spec: PresetSpec) {
  if (!loadLayout(api, specLayout(spec, api.width, api.height))) quietly(() => api.clear());
}

/* ------------------------------------------------------------ compact mode */
/** The full layout to return to when the workspace is wide again. */
let wideLayout: SerializedDockview | null = null;

function snapshot(api: DockviewApi): SerializedDockview | null {
  try { return api.toJSON(); } catch { return null; }
}

/** Every open panel as a tab in one docked group (moved, not re-created: content stays), with
 *  the bars in a row of their own under it. */
function foldIntoOneGroup(api: DockviewApi) {
  const all = [...api.panels];
  if (!all.length) return;
  const panels = all.filter((p) => !isBar(p.id));
  const bars = all.filter((p) => isBar(p.id));
  const active = api.activePanel && !isBar(api.activePanel.id) ? api.activePanel.id : undefined;
  const order = ORDER();
  // registered panels in their order, then companions as they were
  const rank = (id: string) => { const i = order.indexOf(id); return i < 0 ? order.length : i; };
  panels.sort((a, b) => rank(a.id) - rank(b.id));
  quietly(() => {
    const docked = panels.find((p) => p.group.api.location.type === 'grid');
    let target = (api.getPanel('focal')?.group.api.location.type === 'grid' ? api.getPanel('focal')!.group : docked?.group) ?? null;
    // everything floats: make a docked group to gather into
    if (!target && panels.length) target = api.addGroup();
    if (target) for (const p of panels) if (p.group !== target) p.api.moveTo({ group: target, position: 'center' });
    // the bars: one group, as a row under the tabs (when only bars are open, they stay put)
    const [bar, ...barTabs] = bars;
    if (bar && target) {
      bar.api.moveTo({ group: target, position: 'bottom' });
      for (const p of barTabs) if (p.group !== bar.group) p.api.moveTo({ group: bar.group, position: 'center' });
    }
    api.getPanel(active ?? 'focal')?.api.setActive();
  });
}

/** The side bar was open when the room for it went: it opens again when there's room. */
let sideWasOpen = false;
/** The width for the side bar and the layout together, and whether the side bar floated at that width. */
let room = Infinity;
let floated = false;
/** Beside the layout, the open side bar would squeeze it under its panes' minimum widths: it floats over it. */
export function sideFloats(): boolean {
  const { api, compact, side } = useWorkspace.getState();
  return compact || (!!api && room - side.width < api.minimumWidth);
}

function enterCompact(api: DockviewApi) {
  wideLayout = snapshot(api);
  api.updateOptions({ disableFloatingGroups: true, disableDnd: true });
  // compact, the side bar floats over the page: it waits to be asked for, not open on top of it
  const { side } = useWorkspace.getState();
  sideWasOpen ||= side.open;
  useWorkspace.setState({ compact: true, side: { ...side, open: false } });
  try { foldIntoOneGroup(api); } catch (e) { console.warn('Compact layout failed', e); }
}

function leaveCompact(api: DockviewApi) {
  const open = api.panels.map((p) => p.id as PanelId);
  const active = api.activePanel?.id;
  api.updateOptions({ disableFloatingGroups: false, disableDnd: false });
  useWorkspace.setState({ compact: false });
  if (sideWasOpen && !useWorkspace.getState().side.open) setSideOpen(true);
  sideWasOpen = false;
  const back = wideLayout;
  wideLayout = null;
  quietly(() => {
    if (!loadLayout(api, back)) buildPreset(api, useWorkspace.getState().activePreset);
    // panels opened or closed while compact
    for (const p of [...api.panels]) if (!open.includes(p.id as PanelId)) p.api.close();
    for (const id of open) if (!api.getPanel(id)) showPanel(id);
    if (active) api.getPanel(active)?.api.setActive();
  });
  persistLayout();
}

/** Switch between compact and full layout for the workspace's size (with hysteresis). A short
 *  window (a phone on its side) is compact too: there's no height for a split under the bars. */
export function fitToWidth(width: number, height = Infinity) {
  const { api, compact } = useWorkspace.getState();
  if (!api || !width || !height) return;
  room = width;
  if (!compact && (width < COMPACT_BELOW || height < COMPACT_BELOW_H)) enterCompact(api);
  else if (compact && width >= WIDE_FROM && height >= TALL_FROM) leaveCompact(api);
  if (useWorkspace.getState().compact) { floated = false; return; }
  // a tablet: the side bar would cover the page, so it waits to be asked for, as in compact mode
  const floats = sideFloats();
  const { side } = useWorkspace.getState();
  if (floats && !floated && side.open) { sideWasOpen = true; useWorkspace.setState({ side: { ...side, open: false } }); }
  if (!floats && floated && sideWasOpen) { sideWasOpen = false; if (!side.open) setSideOpen(true); }
  floated = floats;
}

/* ------------------------------------------------------------ presets */
function buildPreset(api: DockviewApi, name: string | null) {
  const p = useWorkspace.getState().presets.find((x) => x.name === name) ?? BUILT_IN_PRESETS[0];
  if (p.layout && loadLayout(api, p.layout)) return;
  build(api, p.spec ?? BUILT_IN_PRESETS[0].spec!);
}

export function applyPreset(name: string) {
  const { api, presets, compact } = useWorkspace.getState();
  const p = presets.find((x) => x.name === name);
  if (!api || !p) return;
  try {
    if (p.layout) {
      if (!loadLayout(api, p.layout)) {
        toastError(`The “${name}” layout couldn’t be loaded; using Read instead.`, 3000);
        build(api, BUILT_IN_PRESETS[0].spec!);
      }
    } else build(api, p.spec!);
  } catch (e) {
    console.warn('Preset failed; using Read', e);
    build(api, BUILT_IN_PRESETS[0].spec!);
  }
  // the controls: as the preset has them (the Controls panel, if the layout holds it, wins)
  if (p.controls && !api.getPanel('controls')) useWorkspace.setState({ controlsBar: p.controls === 'bar' });
  // the side bar: as the preset has it; side views the layout holds are tabs, the rest live in the side bar
  syncHomes(api, p.sidebar ? (p.sidebar === 'closed' ? null : p.sidebar) : undefined);
  // unless it would cover the layout: then it's there for when there's room
  const { side } = useWorkspace.getState();
  sideWasOpen = p.sidebar ? side.open && sideFloats() : sideWasOpen;
  if (p.sidebar && side.open && sideWasOpen) useWorkspace.setState({ side: { ...side, open: false } });
  if (compact) {
    // keep the preset as the full layout, show it folded
    wideLayout = snapshot(api);
    api.updateOptions({ disableFloatingGroups: true, disableDnd: true });
    foldIntoOneGroup(api);
  }
  // the new layout snaps in (panes don't glide: see animateLayout), softened by a fade: opacity
  // only, so nothing dockview measures moves
  if (!matchMedia('(prefers-reduced-motion: reduce)').matches) {
    document.querySelector('.workspace')?.animate([{ opacity: 0 }, { opacity: 1 }], { duration: 160, easing: 'ease-out' });
  }
  localStorage.setItem(ACTIVE_KEY, name);
  useWorkspace.setState({ activePreset: name, modified: false });
  persistLayout();
}

/** The preset picker. Choosing the active preset just as it was applied does nothing (re-applying
 *  would only fade the same layout in again); changed in any way, it resets it. */
export function choosePreset(name: string) {
  const { api, presets, activePreset, modified, side, controlsBar } = useWorkspace.getState();
  const p = presets.find((x) => x.name === name);
  const unchanged = !!api?.panels.length && !!p && name === activePreset && !modified
    // where it would cover the layout, the side bar stays closed until asked for, whatever the preset says
    && (sideFloats() || !p.sidebar || (p.sidebar === 'closed' ? !side.open : side.open && side.view === p.sidebar))
    && (!p.controls || !!api.getPanel('controls') || controlsBar === (p.controls === 'bar'));
  if (!unchanged) applyPreset(name);
}

/** Back to the active preset (or Read). */
export function resetLayout() {
  applyPreset(useWorkspace.getState().activePreset && useWorkspace.getState().presets.some((p) => p.name === useWorkspace.getState().activePreset)
    ? useWorkspace.getState().activePreset!
    : 'Read');
}

export function saveCurrentAsPreset(name: string) {
  const { api, presets, compact, controlsBar } = useWorkspace.getState();
  if (!api || !name.trim()) return;
  // in compact mode, save the full layout, not the folded one
  const layout = (compact ? wideLayout : null) ?? snapshot(api);
  if (!layout) return;
  const user = presets.filter((p) => !p.builtIn && p.name !== name);
  const { side } = useWorkspace.getState();
  const next: Preset[] = [...user, { name, builtIn: false, layout, controls: controlsBar ? 'bar' : 'hidden', sidebar: side.open ? side.view : 'closed' }];
  localStorage.setItem(PRESETS_KEY, JSON.stringify(next));
  localStorage.setItem(ACTIVE_KEY, name);
  useWorkspace.setState({ presets: [...BUILT_IN_PRESETS.filter((b) => b.name !== name), ...next], activePreset: name, modified: false });
}

export function deletePreset(name: string) {
  const user = useWorkspace.getState().presets.filter((p) => !p.builtIn && p.name !== name);
  localStorage.setItem(PRESETS_KEY, JSON.stringify(user));
  useWorkspace.setState({ presets: [...BUILT_IN_PRESETS, ...user] });
}

/* ------------------------------------------------------------ start-up and persistence */
let sashWatched = false;
/** The grid when a split's handle was pressed (null: none is). */
let sashFrom: string | null = null;
/** Restore the last layout, or the active/default preset, and watch for the user's changes. */
export function restoreLayout(api: DockviewApi) {
  useWorkspace.setState({ api, compact: false });
  wideLayout = null;
  floated = sideWasOpen = false;
  let saved: SerializedDockview | null = null;
  try { saved = JSON.parse(localStorage.getItem(LAYOUT_KEY) || 'null'); } catch { saved = null; }
  if (!loadLayout(api, saved)) {
    if (saved) console.warn('Saved layout invalid; using the preset');
    applyPreset(useWorkspace.getState().activePreset || 'Read');
    if (!api.panels.length) build(api, BUILT_IN_PRESETS[0].spec!);
  } else syncHomes(api);
  // the panel and the bar are never both shown
  if (api.getPanel('controls')) useWorkspace.setState({ controlsBar: false });
  api.onDidAddPanel((p) => { if (p.id === 'controls') useWorkspace.setState({ controlsBar: false }); });
  // a side view opened as a tab (dragged, a preset, a command) lives there now, not in the side bar
  api.onDidAddPanel((p) => { if (isSideView(p.id)) setHome(p.id, 'tab'); });
  api.onDidAddPanel(markModified);
  api.onDidRemovePanel(markModified);
  api.onDidMovePanel(markModified);
  // a split dragged changes the layout too (sizes the app sets, a window resize, don't)
  if (!sashWatched) {
    sashWatched = true;
    const grid = () => JSON.stringify(useWorkspace.getState().api?.toJSON().grid);
    window.addEventListener('pointerdown', (e) => { sashFrom = (e.target as Element).closest?.('.workspace .dv-sash') ? grid() : null; }, true);
    window.addEventListener('pointerup', () => { if (sashFrom !== null && grid() !== sashFrom) markModified(); sashFrom = null; }, true);
  }
  api.onDidAddPanel(animateLayout);
  api.onDidRemovePanel(animateLayout);
  api.onDidMovePanel(animateLayout);
}

/** The panes glide to their new places for a moment (.workspace.motion in the CSS). Only around a
 *  change to the layout: on all the time, they'd trail a window resize or a split being dragged.
 *  Called in the same task as the change, before the browser restyles, so the change animates.
 *  Dockview draws each panel's content in an overlay placed over its pane's on-screen box, which it
 *  measures right after a change: mid-glide, so wrong. A glide can also start late (a preset's side
 *  bar slide resizes the workspace for 0.2s), so no timer catches them all: when a pane's glide
 *  really ends (or is cut short), every overlay is placed again. */
let motionTimer: ReturnType<typeof setTimeout> | undefined;
let settleFrame = 0;
const watched = new WeakSet<Element>();
function settled(e: Event) {
  if (!(e.target as Element).classList?.contains('dv-view')) return;
  cancelAnimationFrame(settleFrame);
  // a forced layout makes every panel report its size, which re-measures its overlay
  settleFrame = requestAnimationFrame(() => {
    const { api } = useWorkspace.getState();
    api?.layout(api.width, api.height, true);
  });
}
export function animateLayout() {
  // a rebuild (a preset, a stored layout, compact mode) re-creates the panels: there's no old place
  // to glide from, only dockview's half-built one, so it snaps
  if (quiet) return;
  const el = document.querySelector('.workspace');
  if (!el) return;
  if (!watched.has(el)) {
    watched.add(el);
    el.addEventListener('transitionend', settled);
    el.addEventListener('transitioncancel', settled);
  }
  el.classList.add('motion');
  clearTimeout(motionTimer);
  motionTimer = setTimeout(() => el.classList.remove('motion'), 260);
}

export function persistLayout() {
  const { api, compact } = useWorkspace.getState();
  if (!api) return;
  // compact mode is a view of the full layout: store the full one
  const layout = compact ? wideLayout ?? snapshot(api) : snapshot(api);
  if (!layout) return;
  try { localStorage.setItem(LAYOUT_KEY, JSON.stringify(layout)); } catch { /* storage full */ }
}

/* ------------------------------------------------------------ opening panels */
/** Open a panel (or focus it if open). With `toggle`, close it when it's already the active tab.
 *  With `into`, it opens as a tab in that group (one open elsewhere moves there), a side view too. */
export function showPanel(id: PanelId, toggle = false, into?: DockviewGroupPanel) {
  const { api, homes } = useWorkspace.getState();
  if (!api || !def(id)) return;
  if (into && !isBar(id)) {
    try {
      if (isSideView(id)) setHome(id, 'tab');
      const existing = api.getPanel(id);
      if (existing && existing.group !== into) existing.api.moveTo({ group: into, position: 'center' });
      else if (!existing) addPanel(api, id, { referenceGroup: into, direction: 'within' });
      api.getPanel(id)?.api.setActive();
    } catch (e) {
      console.warn('Could not open panel', id, e);
      toast('That couldn’t be opened there.', 2500);
    }
    return;
  }
  // a side view that lives in the side bar opens there
  if (isSideView(id) && homes[id] === 'side' && !api.getPanel(id)) { showSide(id, toggle); return; }
  try {
    const existing = api.getPanel(id);
    if (existing) {
      if (toggle && existing.api.isActive && existing.api.isVisible) { existing.api.close(); return; }
      existing.api.setActive();
      return;
    }
    type G = NonNullable<typeof api.activeGroup>;
    const ok = (g: G | undefined): g is G => !!g && g.api.location.type === 'grid' && !g.panels.some((p) => isBar(p.id));
    const active = api.activeGroup ?? undefined;
    const focalGroup = api.getPanel('focal')?.group;
    // the controls: a split under the active page (else the reader's), sized to fit
    if (isBar(id)) {
      const under = ok(active) ? active : ok(focalGroup) ? focalGroup : api.panels.find((p) => ok(p.group))?.group;
      const p = addPanel(api, id, under ? { referenceGroup: under, direction: 'below' } : undefined);
      const h = def(id)?.size;
      if (h && under) p.group.api.setSize({ height: h });
      if (useWorkspace.getState().compact) foldIntoOneGroup(api);
      return;
    }
    // as a tab in the active pane (if docked), else the reader's pane, else any docked pane:
    // opening a panel never splits or reshapes the layout (and never joins the controls' group)
    const group = ok(active) ? active : ok(focalGroup) ? focalGroup : api.panels.find((p) => ok(p.group))?.group;
    if (!group) {
      // nothing to join: above the bars if there are any, else anywhere
      const bar = api.panels.find((p) => isBar(p.id) && p.group.api.location.type === 'grid');
      addPanel(api, id, bar ? { referenceGroup: bar.group, direction: 'above' } : undefined);
      return;
    }
    addPanel(api, id, { referenceGroup: group, direction: 'within' });
  } catch (e) {
    console.warn('Could not open panel', id, e);
    toastError('That panel couldn’t be placed; the layout was reset.', 2500);
    resetLayout();
  }
}

export function isPanelOpen(id: PanelId): boolean {
  return !!useWorkspace.getState().api?.getPanel(id);
}

/* ------------------------------------------------------------ companions' tabs */
/** Companion tabs follow the open book: another book's close (quietly: the user didn't close them),
 *  and the rest take their current titles. Not while the book is still loading (its companions
 *  aren't known yet), and not for a cached copy listed before companions existed. */
export function syncCompanionTabs() {
  const { api } = useWorkspace.getState();
  const { docId, doc } = useSession.getState();
  if (!api || !docId) return;
  const list = doc?.companions;
  if (doc && !list) return;
  if (!doc && !isSample()) return;
  const titles = new Map((list ?? []).map((c) => [companionPanelId(c.id), c.title]));
  quietly(() => {
    for (const p of [...api.panels]) {
      if (!isCompanionPanel(p.id)) continue;
      const title = titles.get(p.id);
      if (title === undefined) p.api.close();
      else if (p.title !== title) p.api.setTitle(title);
    }
  });
}
useSession.subscribe((s, prev) => { if (s.doc !== prev.doc || s.docId !== prev.docId) syncCompanionTabs(); });

/* ------------------------------------------------------------ the controls: bar or panel */
/** Show or hide the controls bar under the workspace. Showing it closes the Controls panel. */
export function setControlsBar(on: boolean) {
  if (on) {
    const panel = useWorkspace.getState().api?.getPanel('controls');
    if (panel) quietly(() => panel.api.close());
  }
  useWorkspace.setState({ controlsBar: on });
}

export function toggleControlsBar() {
  setControlsBar(!useWorkspace.getState().controlsBar);
}

/** Move the controls from the bar into the layout, as a split under the current page. */
export function openControlsPanel() {
  useWorkspace.setState({ controlsBar: false });
  showPanel('controls');
}

/* ------------------------------------------------------------ the side bar */
function setHome(id: SideViewId, home: 'side' | 'tab') {
  const { homes, side } = useWorkspace.getState();
  if (homes[id] === home) return;
  const next = { ...homes, [id]: home };
  // the view the side bar showed went to a tab: the side bar closes rather than show it twice
  useWorkspace.setState({ homes: next, ...(home === 'tab' && side.view === id ? { side: { ...side, open: false } } : {}) });
}

/** After a layout change: side views the layout holds are tabs, the others live in the side bar.
 *  With `view`, the side bar opens on it (null: closed). */
function syncHomes(api: DockviewApi, view?: SideViewId | null) {
  const homes = { ...useWorkspace.getState().homes };
  for (const v of SIDE_VIEWS) homes[v] = api.getPanel(v) ? 'tab' : 'side';
  let side = useWorkspace.getState().side;
  if (view !== undefined) side = view && homes[view] === 'side' ? { ...side, open: true, view } : { ...side, open: false };
  else if (homes[side.view] === 'tab') side = { ...side, open: false };
  useWorkspace.setState({ homes, side });
}

/** Show a view in the side bar (opening it). With `toggle`, close the side bar if it already shows it.
 *  A view open as a tab moves into the side bar. */
export function showSide(id: SideViewId, toggle = false) {
  const { side, api } = useWorkspace.getState();
  if (toggle && side.open && side.view === id) { setSideOpen(false); return; }
  const tab = api?.getPanel(id);
  if (tab) tab.api.close();
  const homes = { ...useWorkspace.getState().homes, [id]: 'side' as const };
  useWorkspace.setState({ homes, side: { ...side, open: true, view: id } });
}

export function setSideOpen(open: boolean) {
  if (!open) setNoticesOpen(false); // the notifications show in the side bar too
  const { side, homes } = useWorkspace.getState();
  // nothing to show in it: open on the first view that lives there
  const view = homes[side.view] === 'side' ? side.view : SIDE_VIEWS.find((v) => homes[v] === 'side');
  if (open && !view) { toast('Every side view is open as a tab. Move one to the side bar from its tab.', 2600); return; }
  useWorkspace.setState({ side: { ...side, open, view: view ?? side.view } });
}

export const toggleSidebar = () => setSideOpen(!(useWorkspace.getState().side.open || useNotices.getState().open));

export function setSideWidth(width: number) {
  const { side } = useWorkspace.getState();
  useWorkspace.setState({ side: { ...side, width: Math.max(SIDE_MIN, Math.round(width)) } });
}

/** The activity bar's button for a view: it shows in the side bar (a view open as a tab moves
 *  there, so it's never shown twice), or (when it already does) the side bar closes. The icons are
 *  the side bar's own controls, so they always do the same thing. */
export const activateView = (id: SideViewId) => showSide(id, true);

/** Move a view out of the side bar into the layout, as a tab. */
export function moveToTab(id: SideViewId) {
  setHome(id, 'tab');
  showPanel(id);
}

/** Which bar spans the window: the side bar (full height) or the controls bar (full width). */
export function setFullSpan(span: FullSpan) { useWorkspace.setState({ fullSpan: span }); }
export const toggleFullSpan = () => setFullSpan(useWorkspace.getState().fullSpan === 'side' ? 'controls' : 'side');
