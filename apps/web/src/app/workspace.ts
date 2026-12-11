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
 *   - when the workspace is narrow (a phone, a small window) it switches to compact mode: every
 *     open panel as a tab in one group, with dragging into splits and floating off. The full
 *     layout is kept and comes back when there's room, with any panels opened or closed meanwhile;
 *   - choosing a preset always applies it, even the active one, so a changed layout can be reset;
 *   - the playback controls are shown one of two ways, never both: the controls bar pinned under
 *     the workspace (outside the layout, no tab header; toggled like VS Code's panel), or the
 *     Controls panel, which opens as a split under the active page. Other panels don't open into
 *     its group, and compact mode keeps it under the tabs.
 */
import type { DockviewApi, SerializedDockview } from 'dockview-react';
import { create } from 'zustand';
import { toast } from '../state/reader';

export type PanelId = 'focal' | 'controls' | 'original' | 'chapters' | 'settings' | 'review' | 'lab' | 'speech';

export interface PanelDef {
  id: PanelId;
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
  columns: { panels: PanelId[]; size?: number }[];
}

export interface Preset { name: string; builtIn: boolean; spec?: PresetSpec; layout?: SerializedDockview }

export const BUILT_IN_PRESETS: Preset[] = [
  { name: 'Read', builtIn: true, spec: { columns: [{ panels: ['chapters'], size: 240 }, { panels: ['focal'] }, { panels: ['original'], size: 520 }] } },
  { name: 'Listen', builtIn: true, spec: { columns: [{ panels: ['focal'] }] } },
  { name: 'Process', builtIn: true, spec: { columns: [{ panels: ['review', 'speech'], size: 380 }, { panels: ['original'] }, { panels: ['focal'], size: 380 }] } },
  { name: 'Lab', builtIn: true, spec: { columns: [{ panels: ['lab', 'settings'], size: 440 }, { panels: ['focal'] }] } },
  { name: 'Browse', builtIn: true, spec: { columns: [{ panels: ['chapters'], size: 260 }, { panels: ['original'] }, { panels: ['focal'], size: 420 }] } },
];

/** Panels that sit in a split of their own, under a page, rather than as a tab among the others. */
const BARS: string[] = ['controls'];
const isBar = (id: string) => BARS.includes(id);

/** Below this workspace width the layout goes compact; at or above WIDE_FROM it comes back. */
export const COMPACT_BELOW = 760;
export const WIDE_FROM = 840;
/** A panel opened beside others takes at most this share of the workspace width. */
const MAX_SHARE = 0.4;

const LAYOUT_KEY = 'reader:layout';
/** Bumped when a stored layout needs fixing up (3: the controls moved out of the layout into the bar). */
const LAYOUT_VERSION_KEY = 'reader:layout-version';
const LAYOUT_VERSION = '3';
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
}));
useWorkspace.subscribe((s, prev) => {
  if (s.modified !== prev.modified) { try { localStorage.setItem(CHANGED_KEY, s.modified ? '1' : ''); } catch { /* storage full */ } }
  if (s.controlsBar !== prev.controlsBar) { try { localStorage.setItem(CONTROLS_BAR_KEY, s.controlsBar ? '1' : '0'); } catch { /* storage full */ } }
});

let panelDefs: Record<string, PanelDef> = {};
export function setPanelDefs(defs: PanelDef[]) { panelDefs = Object.fromEntries(defs.map((d) => [d.id, d])); }
const ORDER = (): string[] => Object.keys(panelDefs);

/* ------------------------------------------------------------ panel options */
function panelOptions(id: PanelId) {
  const d = panelDefs[id];
  return {
    id, component: id, title: d?.title ?? id,
    renderer: 'always' as const,
    minimumWidth: d?.minWidth ?? 200,
    minimumHeight: d?.minHeight ?? 140,
  };
}

type Position = NonNullable<Parameters<DockviewApi['addPanel']>[0]['position']>;

function addPanel(api: DockviewApi, id: PanelId, position?: Position) {
  return api.addPanel({ ...panelOptions(id), position });
}


/** A width hint, capped to a share of the workspace. */
function fitWidth(api: DockviewApi, px: number) {
  return Math.round(Math.max(160, Math.min(px, api.width * MAX_SHARE)));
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
  const ok = (id: string) => known.includes(id) && json.panels[id]?.contentComponent === id;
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
    const d = panelDefs[id];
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
    quietly(() => api.fromJSON(ready));
    return api.panels.length > 0;
  } catch (e) {
    console.warn('Stored layout could not be loaded', e);
    try { quietly(() => api.clear()); } catch { /* already empty */ }
    return false;
  }
}

function build(api: DockviewApi, spec: PresetSpec) {
  quietly(() => {
    api.clear();
    let prevColumnFirst: string | null = null;
    const sized: { id: string; size: number }[] = [];
    for (const col of spec.columns) {
      const [first, ...rest] = col.panels.filter((p) => panelDefs[p]);
      if (!first) continue;
      addPanel(api, first, prevColumnFirst ? { referencePanel: prevColumnFirst, direction: 'right' } : undefined);
      for (const p of rest) addPanel(api, p, { referencePanel: first, direction: 'within' });
      if (rest.length) api.getPanel(first)?.api.setActive();
      if (col.size) sized.push({ id: first, size: col.size });
      prevColumnFirst = first;
    }
    for (const s of sized) api.getPanel(s.id)?.group.api.setSize({ width: fitWidth(api, s.size) });
  });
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
  panels.sort((a, b) => order.indexOf(a.id) - order.indexOf(b.id));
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

function enterCompact(api: DockviewApi) {
  wideLayout = snapshot(api);
  api.updateOptions({ disableFloatingGroups: true, disableDnd: true });
  useWorkspace.setState({ compact: true });
  try { foldIntoOneGroup(api); } catch (e) { console.warn('Compact layout failed', e); }
}

function leaveCompact(api: DockviewApi) {
  const open = api.panels.map((p) => p.id as PanelId);
  const active = api.activePanel?.id;
  api.updateOptions({ disableFloatingGroups: false, disableDnd: false });
  useWorkspace.setState({ compact: false });
  const back = wideLayout;
  wideLayout = null;
  quietly(() => {
    if (!loadLayout(api, back)) buildPreset(api, useWorkspace.getState().activePreset);
    if (!back) setLayoutVersion();
    // panels opened or closed while compact
    for (const p of [...api.panels]) if (!open.includes(p.id as PanelId)) p.api.close();
    for (const id of open) if (!api.getPanel(id)) showPanel(id);
    if (active) api.getPanel(active)?.api.setActive();
  });
  persistLayout();
}

/** Switch between compact and full layout for the workspace's width (with hysteresis). */
export function fitToWidth(width: number) {
  const { api, compact } = useWorkspace.getState();
  if (!api || !width) return;
  if (!compact && width < COMPACT_BELOW) enterCompact(api);
  else if (compact && width >= WIDE_FROM) leaveCompact(api);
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
        toast(`The “${name}” layout couldn’t be loaded; using Read instead.`, 3000);
        build(api, BUILT_IN_PRESETS[0].spec!);
      }
    } else build(api, p.spec!);
  } catch (e) {
    console.warn('Preset failed; using Read', e);
    build(api, BUILT_IN_PRESETS[0].spec!);
  }
  if (compact) {
    // keep the preset as the full layout, show it folded
    wideLayout = snapshot(api);
    api.updateOptions({ disableFloatingGroups: true, disableDnd: true });
    foldIntoOneGroup(api);
  }
  localStorage.setItem(ACTIVE_KEY, name);
  useWorkspace.setState({ activePreset: name, modified: false });
  persistLayout();
}

/** Back to the active preset (or Read). */
export function resetLayout() {
  applyPreset(useWorkspace.getState().activePreset && useWorkspace.getState().presets.some((p) => p.name === useWorkspace.getState().activePreset)
    ? useWorkspace.getState().activePreset!
    : 'Read');
}

export function saveCurrentAsPreset(name: string) {
  const { api, presets, compact } = useWorkspace.getState();
  if (!api || !name.trim()) return;
  // in compact mode, save the full layout, not the folded one
  const layout = (compact ? wideLayout : null) ?? snapshot(api);
  if (!layout) return;
  const user = presets.filter((p) => !p.builtIn && p.name !== name);
  const next = [...user, { name, builtIn: false, layout }];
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
/** Restore the last layout, or the active/default preset, and watch for the user's changes. */
export function restoreLayout(api: DockviewApi) {
  useWorkspace.setState({ api, compact: false });
  wideLayout = null;
  let saved: SerializedDockview | null = null;
  try { saved = JSON.parse(localStorage.getItem(LAYOUT_KEY) || 'null'); } catch { saved = null; }
  if (!loadLayout(api, saved)) {
    if (saved) console.warn('Saved layout invalid; using the preset');
    applyPreset(useWorkspace.getState().activePreset || 'Read');
    if (!api.panels.length) build(api, BUILT_IN_PRESETS[0].spec!);
  } else if (localStorage.getItem(LAYOUT_VERSION_KEY) === '2') {
    // version 2 docked the Controls panel across the bottom: that's the bar's job now
    quietly(() => api.getPanel('controls')?.api.close());
    useWorkspace.setState({ controlsBar: true });
  }
  setLayoutVersion();
  // the panel and the bar are never both shown
  if (api.getPanel('controls')) useWorkspace.setState({ controlsBar: false });
  api.onDidAddPanel((p) => { if (p.id === 'controls') useWorkspace.setState({ controlsBar: false }); });
  api.onDidAddPanel(markModified);
  api.onDidRemovePanel(markModified);
  api.onDidMovePanel(markModified);
}

function setLayoutVersion() {
  try { localStorage.setItem(LAYOUT_VERSION_KEY, LAYOUT_VERSION); } catch { /* storage full */ }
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
/** Open a panel (or focus it if open). With `toggle`, close it when it's already the active tab. */
export function showPanel(id: PanelId, toggle = false) {
  const { api } = useWorkspace.getState();
  if (!api || !panelDefs[id]) return;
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
      const h = panelDefs[id]?.size;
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
    toast('That panel couldn’t be placed; the layout was reset.', 2500);
    resetLayout();
  }
}

export function isPanelOpen(id: PanelId): boolean {
  return !!useWorkspace.getState().api?.getPanel(id);
}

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
