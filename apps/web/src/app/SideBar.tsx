/* The side bar, VS Code–style: an activity bar of labelled icons at the far left (Chapters, Clean-up,
 * Listen), and beside it the side bar showing one view at a time, resizable, toggled with ⌘/Ctrl+B.
 * Listen holds three views (Voice, Recording, Voice Lab) as tabs at the side bar's top. Each view lives
 * either here or as a tab in the layout (moved with the buttons in either place, or back here with its
 * icon). Views stay mounted once shown, so switching keeps their state.
 * It slides open and shut (its width); the layout beside it follows. On a phone it's a sheet over the
 * page, opened from the top bar's menu (MoreSheet). */
import { useEffect, useRef, useState } from 'react';
import type { IDockviewHeaderActionsProps } from 'dockview-react';
import { Icon } from '../panels/icons';
import { PANEL_DEFS, SIDE_COMPONENTS } from './panels';
import { DetailsToggle } from './settingsUi';
import { NoticeBell, NoticeList } from './Notifications';
import { setNoticesOpen, useNotices } from '../state/notify';
import { Select } from './Select';
import { attach, newNote, openCompanion, summarize } from '../state/companions';
import { isSample, useSession } from '../state/session';
import {
  activateView, companionPanelId, isSideView, LISTEN_VIEWS, moveToTab, setSideOpen, setSideWidth, showPanel, showSide, SIDE_MIN, useWorkspace, type SideViewId,
} from './workspace';

const titleOf = (id: string) => PANEL_DEFS.find((d) => d.id === id)?.title ?? id;
const ACTIVITIES: { label: string; icon: string; views: SideViewId[]; hint?: string }[] = [
  { label: 'Chapters', icon: 'toc', views: ['chapters'], hint: ' (T)' },
  { label: 'Clean-up', icon: 'clean', views: ['review'] },
  { label: 'Listen', icon: 'listen', views: LISTEN_VIEWS, hint: ': voice, recording and Voice Lab' },
];

/** Show a side view, from an icon or tab: leaves the notifications if they're showing. */
export function openView(id: SideViewId, toggle = false) {
  const notes = useNotices.getState().open;
  if (notes) setNoticesOpen(false);
  if (toggle && !notes) activateView(id); else showSide(id);
}

export function ActivityBar() {
  const side = useWorkspace((s) => s.side);
  const homes = useWorkspace((s) => s.homes);
  const notes = useNotices((s) => s.open);
  return (
    <nav className="activity-bar" aria-label="Side views">
      {ACTIVITIES.map(({ label, icon, views, hint = '' }) => {
        // Listen opens on the view last shown, else its first
        const id = views.includes(side.view) ? side.view : views[0];
        const shown = !notes && side.open && side.view === id && homes[id] === 'side';
        const inTab = homes[id] === 'tab';
        return (
          <button key={label} className={'activity' + (shown ? ' on' : '') + (inTab ? ' in-tab' : '')} aria-pressed={shown}
            title={`${label}${hint}${inTab ? ' · open as a tab (click to move it here)' : ''}`} onClick={() => openView(id, true)}>
            <Icon name={icon} /><span>{label}</span>
          </button>
        );
      })}
      <NoticeBell />
    </nav>
  );
}

export function SideBar({ overlay }: { overlay: boolean }) {
  const side = useWorkspace((s) => s.side);
  const homes = useWorkspace((s) => s.homes);
  const notes = useNotices((s) => s.open);
  const ref = useRef<HTMLElement>(null);
  // views shown at least once stay mounted (hidden), as long as they live here
  const [mounted, setMounted] = useState<SideViewId[]>([]);
  useEffect(() => {
    if (side.open && !mounted.includes(side.view)) setMounted((m) => [...m, side.view]);
  }, [side.open, side.view, mounted]);
  const show = notes || (side.open && homes[side.view] === 'side');
  const listen = !notes && LISTEN_VIEWS.includes(side.view);
  const title = notes ? 'Alerts' : listen ? 'Listen' : titleOf(side.view);
  // the shown view mounts in this render, not after it
  const live = [...mounted, ...(show && !mounted.includes(side.view) ? [side.view] : [])].filter((v) => homes[v] === 'side');

  // drag the right edge to resize (at most half the window); double-click resets
  const startResize = (e: React.PointerEvent) => {
    e.preventDefault();
    e.currentTarget.setPointerCapture(e.pointerId); // keep the drag over the page's frame
    const el = ref.current!;
    const left = el.getBoundingClientRect().left;
    const move = (ev: PointerEvent) => setSideWidth(Math.min(window.innerWidth * 0.5, ev.clientX - left));
    const up = () => { window.removeEventListener('pointermove', move); window.removeEventListener('pointerup', up); document.body.classList.remove('resizing'); };
    document.body.classList.add('resizing');
    window.addEventListener('pointermove', move);
    window.addEventListener('pointerup', up);
  };

  const width = Math.min(side.width, Math.max(SIDE_MIN, window.innerWidth * 0.5));
  // shut, it stays in the page at no width (so it can slide), out of reach of keys and screen readers
  return (
    <aside ref={ref} className={'sidebar' + (overlay ? ' overlay' : '') + (show ? ' open' : '')} inert={!show} aria-label={title}
      style={{ width: show ? width : 0 }}>
      <div className="side-inner" style={{ width }}>
      <div className="side-head">
        <span className="side-title">{title}</span>
        {!notes && <DetailsToggle />}
        {!notes && <button className="icon-btn small side-to-tab" title="Open as a tab" aria-label="Open as a tab" onClick={() => moveToTab(side.view)}><Icon name="toTab" /></button>}
        <button className="icon-btn small" title="Close side bar (⌘/Ctrl+B)" aria-label="Close side bar" onClick={() => setSideOpen(false)}><Icon name="close" /></button>
      </div>
      {listen && (
        <div className="side-tabs" role="group" aria-label="Listen">
          {LISTEN_VIEWS.map((id) => (
            <button key={id} className={side.view === id ? 'on' : ''} aria-pressed={side.view === id}
              title={homes[id] === 'tab' ? 'Open as a tab (click to move it here)' : undefined} onClick={() => openView(id)}>{titleOf(id)}</button>
          ))}
        </div>
      )}
      <div className="side-body">
        {live.map((id) => {
          const C = SIDE_COMPONENTS[id];
          return <div key={id} className="panel-root side-view" hidden={notes || id !== side.view} data-view={id}><C /></div>;
        })}
        {notes && <div className="panel-root side-view" data-view="notifications"><NoticeList /></div>}
      </div>
      </div>
      <div className="side-resize" onPointerDown={startResize} onDoubleClick={() => setSideWidth(280)} title="Drag to resize" />
    </aside>
  );
}

/** On a tab group's header: move the active side view (Chapters, Clean-up…) into the side bar. */
export function TabActions({ activePanel }: IDockviewHeaderActionsProps) {
  if (!activePanel || !isSideView(activePanel.id)) return null;
  const id = activePanel.id;
  return (
    <div className="tab-actions">
      <button className="icon-btn small" title="Move to the side bar" aria-label="Move to the side bar" onClick={() => showSide(id)}><Icon name="toSide" /></button>
    </div>
  );
}

const KIND_ICON = { summary: 'Summary', note: 'Note', file: 'File' } as const;
const NEW: Record<string, (g: IDockviewHeaderActionsProps['group']) => void> = {
  'new:note': (g) => void newNote(g),
  'new:chapter': (g) => void summarize('chapter', g),
  'new:book': (g) => void summarize('book', g),
  'new:file': (g) => attach(g),
};

/** After a group's last tab: open any tab here. A view or companion open elsewhere moves here; one
 *  in the side bar comes out of it as a tab. */
export function AddTab({ group, containerApi }: IDockviewHeaderActionsProps) {
  const companions = useSession((s) => (isSample() ? null : s.doc?.companions ?? null));
  // the "open" marks follow panels opened, closed and moved anywhere
  const [, bump] = useState(0);
  useEffect(() => {
    const subs = [containerApi.onDidAddPanel, containerApi.onDidRemovePanel, containerApi.onDidMovePanel].map((on) => on(() => bump((n) => n + 1)));
    return () => subs.forEach((d) => d.dispose());
  }, [containerApi]);
  // the Controls panel is a bar under a page, not a tab
  if (group.panels.some((p) => p.id === 'controls')) return null;
  const open = (id: string) => !!containerApi.getPanel(id);
  const mark = (id: string) => (group.panels.some((p) => p.id === id) ? ' · here' : open(id) ? ' · open' : '');
  return (
    <div className="tab-actions add-tab-wrap">
      <Select icon="plus" className="add-tab" value="" title="Open a tab here" aria-label="Open a tab here"
        onChange={(e) => {
          const v = e.target.value;
          if (NEW[v]) NEW[v](group);
          else if (v.startsWith('c:')) openCompanion(v.slice(2), group);
          else if (v) showPanel(v as Parameters<typeof showPanel>[0], false, group);
        }}>
        <option value="" hidden>{''}</option>
        <optgroup label="Views">
          {PANEL_DEFS.filter((d) => d.id !== 'controls').map((d) => <option key={d.id} value={d.id}>{d.title + mark(d.id)}</option>)}
        </optgroup>
        {companions && companions.length > 0 && (
          <optgroup label="This book">
            {companions.map((c) => <option key={c.id} value={companionPanelId(c.id)}>{`${c.title} (${KIND_ICON[c.kind]})` + mark(companionPanelId(c.id))}</option>)}
          </optgroup>
        )}
        {companions && (
          <optgroup label="New">
            <option value="new:note">Note</option>
            <option value="new:chapter">Summary of this chapter (AI)</option>
            <option value="new:book">Summary of the book (AI)</option>
            <option value="new:file">Attach a file…</option>
          </optgroup>
        )}
      </Select>
    </div>
  );
}
