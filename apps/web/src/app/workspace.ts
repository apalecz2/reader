/* Workspace layout: VS Code–style splits and tab groups (dockview), presets, and
 * persistence. Panels are registered by id (see panels.tsx); presets are data, so
 * users can save their own and new panels (Summary, Clean-up Review…) slot in. */
import type { DockviewApi, SerializedDockview } from 'dockview-react';
import { create } from 'zustand';

export type PanelId = 'focal' | 'original' | 'library' | 'chapters' | 'settings' | 'review' | 'lab';

export interface PanelDef {
  id: PanelId;
  title: string;
  /** Where it opens when added on its own. */
  defaultPosition: 'left' | 'right' | 'center' | 'below';
  /** Initial width/height hint in px. */
  size?: number;
}

/** A preset places panels in a simple structure; dockview serializes the real layout. */
export interface PresetSpec {
  /** Columns left→right; each column is a list of tab-grouped panels (first is active). */
  columns: { panels: PanelId[]; size?: number }[];
}

export interface Preset { name: string; builtIn: boolean; spec?: PresetSpec; layout?: SerializedDockview }

export const BUILT_IN_PRESETS: Preset[] = [
  { name: 'Read', builtIn: true, spec: { columns: [{ panels: ['chapters'], size: 240 }, { panels: ['focal'] }, { panels: ['original', 'library'], size: 520 }] } },
  { name: 'Listen', builtIn: true, spec: { columns: [{ panels: ['focal'] }] } },
  { name: 'Library', builtIn: true, spec: { columns: [{ panels: ['library'] }, { panels: ['focal'], size: 520 }] } },
  { name: 'Process', builtIn: true, spec: { columns: [{ panels: ['review', 'library'], size: 380 }, { panels: ['original'] }, { panels: ['focal'], size: 380 }] } },
  { name: 'Lab', builtIn: true, spec: { columns: [{ panels: ['lab', 'settings'], size: 440 }, { panels: ['focal'] }] } },
  { name: 'Browse', builtIn: true, spec: { columns: [{ panels: ['chapters'], size: 260 }, { panels: ['original'] }, { panels: ['focal'], size: 420 }] } },
];

const LAYOUT_KEY = 'reader:layout';
const PRESETS_KEY = 'reader:presets';
const ACTIVE_KEY = 'reader:preset';

interface WorkspaceState {
  api: DockviewApi | null;
  presets: Preset[];
  activePreset: string | null;
}

function loadUserPresets(): Preset[] {
  try { return (JSON.parse(localStorage.getItem(PRESETS_KEY) || '[]') as Preset[]).map((p) => ({ ...p, builtIn: false })); } catch { return []; }
}

export const useWorkspace = create<WorkspaceState>(() => ({
  api: null,
  presets: [...BUILT_IN_PRESETS, ...loadUserPresets()],
  activePreset: localStorage.getItem(ACTIVE_KEY),
}));

let panelDefs: Record<string, PanelDef> = {};
export function setPanelDefs(defs: PanelDef[]) { panelDefs = Object.fromEntries(defs.map((d) => [d.id, d])); }

function addPanel(api: DockviewApi, id: PanelId, position?: Parameters<DockviewApi['addPanel']>[0]['position']) {
  const def = panelDefs[id];
  return api.addPanel({ id, component: id, title: def?.title ?? id, position });
}

function build(api: DockviewApi, spec: PresetSpec) {
  api.clear();
  let prevColumnFirst: string | null = null;
  const sized: { id: string; size: number }[] = [];
  for (const col of spec.columns) {
    const [first, ...rest] = col.panels;
    addPanel(api, first, prevColumnFirst ? { referencePanel: prevColumnFirst, direction: 'right' } : undefined);
    for (const p of rest) addPanel(api, p, { referencePanel: first, direction: 'within' });
    if (rest.length) api.getPanel(first)?.api.setActive();
    if (col.size) sized.push({ id: first, size: col.size });
    prevColumnFirst = first;
  }
  for (const s of sized) api.getPanel(s.id)?.group.api.setSize({ width: s.size });
}

export function applyPreset(name: string) {
  const { api, presets } = useWorkspace.getState();
  const p = presets.find((x) => x.name === name);
  if (!api || !p) return;
  try {
    if (p.layout) api.fromJSON(p.layout);
    else if (p.spec) build(api, p.spec);
  } catch (e) {
    console.warn('Preset failed; using Read', e);
    build(api, BUILT_IN_PRESETS[0].spec!);
  }
  localStorage.setItem(ACTIVE_KEY, name);
  useWorkspace.setState({ activePreset: name });
}

export function saveCurrentAsPreset(name: string) {
  const { api, presets } = useWorkspace.getState();
  if (!api || !name.trim()) return;
  const layout = api.toJSON();
  const user = presets.filter((p) => !p.builtIn && p.name !== name);
  const next = [...user, { name, builtIn: false, layout }];
  localStorage.setItem(PRESETS_KEY, JSON.stringify(next));
  localStorage.setItem(ACTIVE_KEY, name);
  useWorkspace.setState({ presets: [...BUILT_IN_PRESETS.filter((b) => b.name !== name), ...next], activePreset: name });
}

export function deletePreset(name: string) {
  const user = useWorkspace.getState().presets.filter((p) => !p.builtIn && p.name !== name);
  localStorage.setItem(PRESETS_KEY, JSON.stringify(user));
  useWorkspace.setState({ presets: [...BUILT_IN_PRESETS, ...user] });
}

/** Restore the last layout, or the active/default preset. */
export function restoreLayout(api: DockviewApi) {
  useWorkspace.setState({ api });
  const saved = localStorage.getItem(LAYOUT_KEY);
  if (saved) {
    try {
      api.fromJSON(JSON.parse(saved));
      if (api.panels.length) return;
    } catch (e) { console.warn('Saved layout invalid', e); }
  }
  applyPreset(useWorkspace.getState().activePreset || 'Read');
}

export function persistLayout() {
  const api = useWorkspace.getState().api;
  if (!api) return;
  try { localStorage.setItem(LAYOUT_KEY, JSON.stringify(api.toJSON())); } catch { /* storage full */ }
}

/** Open a panel (or focus it if open). With `toggle`, close it when it's already the active tab. */
export function showPanel(id: PanelId, toggle = false) {
  const api = useWorkspace.getState().api;
  if (!api) return;
  const existing = api.getPanel(id);
  if (existing) {
    if (toggle && existing.api.isActive && existing.api.isVisible) { existing.api.close(); return; }
    existing.api.setActive();
    return;
  }
  const def = panelDefs[id];
  const ref = api.getPanel('focal') ? 'focal' : api.panels[0]?.id;
  if (!ref) { addPanel(api, id); return; }
  const direction = def?.defaultPosition === 'center' ? 'within' : def?.defaultPosition ?? 'right';
  const p = addPanel(api, id, { referencePanel: ref, direction: direction as any });
  if (def?.size && direction !== 'within') p.group.api.setSize(direction === 'below' ? { height: def.size } : { width: def.size });
}

export function isPanelOpen(id: PanelId): boolean {
  return !!useWorkspace.getState().api?.getPanel(id);
}
