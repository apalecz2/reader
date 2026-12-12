/* The side bar, VS Code–style: an activity bar of view icons at the far left, and beside it the side
 * bar showing one view at a time (Chapters, Clean-up, Recording, Voice, Voice Lab), resizable, toggled with
 * ⌘/Ctrl+B. Each view lives either here or as a tab in the layout (moved with the buttons in either
 * place, or back here with its icon). Views stay mounted once shown, so switching keeps their state.
 * It slides open and shut (its width); the layout beside it follows. */
import { useEffect, useRef, useState } from 'react';
import type { IDockviewHeaderActionsProps } from 'dockview-react';
import { Icon } from '../panels/icons';
import { PANEL_DEFS, SIDE_COMPONENTS, SIDE_ICONS } from './panels';
import { DetailsToggle } from './settingsUi';
import {
  activateView, isSideView, moveToTab, setSideOpen, setSideWidth, showSide, SIDE_MIN, SIDE_VIEWS, useWorkspace, type SideViewId,
} from './workspace';

const titleOf = (id: string) => PANEL_DEFS.find((d) => d.id === id)?.title ?? id;
const KEY_HINT: Partial<Record<SideViewId, string>> = { chapters: ' (T)', lab: ' (L)' };

export function ActivityBar() {
  const side = useWorkspace((s) => s.side);
  const homes = useWorkspace((s) => s.homes);
  return (
    <nav className="activity-bar" aria-label="Side views">
      {SIDE_VIEWS.map((id) => {
        const shown = side.open && side.view === id && homes[id] === 'side';
        const inTab = homes[id] === 'tab';
        return (
          <button key={id} className={'activity' + (shown ? ' on' : '') + (inTab ? ' in-tab' : '')} aria-pressed={shown}
            title={`${titleOf(id)}${KEY_HINT[id] ?? ''}${inTab ? ' · open as a tab (click to move it here)' : ''}`} aria-label={titleOf(id)}
            onClick={() => activateView(id)}>
            <Icon name={SIDE_ICONS[id]} />
          </button>
        );
      })}
    </nav>
  );
}

export function SideBar({ overlay }: { overlay: boolean }) {
  const side = useWorkspace((s) => s.side);
  const homes = useWorkspace((s) => s.homes);
  const ref = useRef<HTMLElement>(null);
  // views shown at least once stay mounted (hidden), as long as they live here
  const [mounted, setMounted] = useState<SideViewId[]>([]);
  useEffect(() => {
    if (side.open && !mounted.includes(side.view)) setMounted((m) => [...m, side.view]);
  }, [side.open, side.view, mounted]);
  const show = side.open && homes[side.view] === 'side';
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
    <aside ref={ref} className={'sidebar' + (overlay ? ' overlay' : '') + (show ? ' open' : '')} inert={!show} aria-label={titleOf(side.view)}
      style={{ width: show ? width : 0 }}>
      <div className="side-inner" style={{ width }}>
      <div className="side-head">
        <span className="side-title">{titleOf(side.view)}</span>
        <DetailsToggle />
        <button className="icon-btn small" title="Open as a tab" aria-label="Open as a tab" onClick={() => moveToTab(side.view)}><Icon name="toTab" /></button>
        <button className="icon-btn small" title="Close side bar (⌘/Ctrl+B)" aria-label="Close side bar" onClick={() => setSideOpen(false)}><Icon name="close" /></button>
      </div>
      <div className="side-body">
        {live.map((id) => {
          const C = SIDE_COMPONENTS[id];
          return <div key={id} className="panel-root side-view" hidden={id !== side.view} data-view={id}><C /></div>;
        })}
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
