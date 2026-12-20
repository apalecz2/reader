/* Building blocks for settings wherever they live: the Settings overlay, a panel's options popover,
 * the Voice view. Rows hide when a search (the overlay's) doesn't match them; outside the overlay
 * there is no search and every row shows.
 *
 * Options popovers: a panel's own settings sit behind a ⚙ button on the panel, the way an editor
 * keeps view options next to the view. One popover is open at a time; others (Settings' "moved
 * to…" links, commands) open one by id with openOptions. */
import { createContext, useContext, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { create } from 'zustand';
import { Icon } from '../panels/icons';
import { useSettings } from '../state/settings';

/** Whether explanations and diagnostic details are shown (Settings › Show explanations; off by default). */
export const useDetails = () => useSettings((s) => s.settings.reader.showDetails);
export const toggleDetails = () => useSettings.getState().set('reader', { showDetails: !useSettings.getState().settings.reader.showDetails });

/** Explanations and diagnostics: shown only while "Show explanations" is on. */
export function Details({ children }: { children: React.ReactNode }) {
  return useDetails() ? <>{children}</> : null;
}

/** The ⓘ button that shows or hides explanations everywhere. */
export function DetailsToggle() {
  const on = useDetails();
  return (
    <button className={'icon-btn small' + (on ? ' active' : '')} aria-pressed={on} onClick={toggleDetails}
      title={on ? 'Hide explanations' : 'Show explanations'} aria-label="Show explanations">
      <Icon name="info" />
    </button>
  );
}

/** The search: rows and blocks whose words don't match it are left out. */
export const Query = createContext('');
export function useMatch(text: string): boolean {
  const q = useContext(Query).trim().toLowerCase();
  if (!q) return true;
  const hay = text.toLowerCase();
  return q.split(/\s+/).every((w) => hay.includes(w));
}

/** A block that isn't a plain row (status, buttons): shown when its words match the search. */
export function Find({ text, children }: { text: string; children: React.ReactNode }) {
  return useMatch(text) ? <>{children}</> : null;
}

/** A labelled control, the label beside it (or above it, `col`, for sliders). `note` explains it (shown
 *  with explanations on) and `status` reports something the user needs to know now (always shown):
 *  both go under the label and control, so the label stays short enough to share their line. */
export function Row({ label, note, status, children, col, keywords = '' }: { label: string; note?: React.ReactNode; status?: React.ReactNode; children: React.ReactNode; col?: boolean; keywords?: string }) {
  const details = useDetails();
  if (!useMatch(`${label} ${typeof note === 'string' ? note : ''} ${keywords}`)) return null;
  return (
    <label className={'row' + (col ? ' col' : '')}>
      <span>{label}</span>
      {children}
      {status && <small className="row-note">{status}</small>}
      {details && note && <small className="row-note">{note}</small>}
    </label>
  );
}

/* ------------------------------------------------------------ popovers */
/** A key pressed in a dropdown list or options popover: theirs (Escape closes them, not the dialog under them). */
export const inPopover = (e: Event) => !!(e.target as Element | null)?.closest?.('.select-list, .options-pop');

/** While `active`: a press outside `refs` or Escape calls `onClose` (Escape then focuses refs[0], the
 *  button that opened it). Popovers and dropdown lists share this. */
export function useDismiss(active: boolean, refs: React.RefObject<HTMLElement | null>[], onClose: () => void) {
  const close = useRef(onClose);
  close.current = onClose;
  useEffect(() => {
    if (!active) return;
    const outside = (e: PointerEvent) => {
      const t = e.target as Node;
      if (!refs.some((r) => r.current?.contains(t))) close.current();
    };
    const key = (e: KeyboardEvent) => {
      if (e.key !== 'Escape') return;
      e.stopPropagation();
      close.current();
      refs[0].current?.focus();
    };
    document.addEventListener('pointerdown', outside, true);
    document.addEventListener('keydown', key, true);
    return () => { document.removeEventListener('pointerdown', outside, true); document.removeEventListener('keydown', key, true); };
  }, [active]); // refs are stable
}

/* ------------------------------------------------------------ options popovers */
export type OptionsId = 'focal' | 'pacing';

const useOptions = create<{ open: OptionsId | null; anchored: boolean }>(() => ({ open: null, anchored: false }));

/** Open (or close, with null) a panel's options popover. It opens once its button is on screen
 *  (the panel may be opening); if no button shows up soon, the request is dropped. */
export function openOptions(id: OptionsId | null) {
  if (id && useOptions.getState().open === id) return; // already open (and placed)
  useOptions.setState({ open: id, anchored: false });
  if (id) setTimeout(() => { const st = useOptions.getState(); if (st.open === id && !st.anchored) useOptions.setState({ open: null }); }, 1500);
}

/** A ⚙ button that opens the panel's options beside it. `place`: open below the button (a panel
 *  header) or above it (the controls bar at the bottom). Rendered in a portal, so no panel clips it. */
export function OptionsPopover({ id, title, place = 'below', children }: { id: OptionsId; title: string; place?: 'below' | 'above'; children: React.ReactNode }) {
  const open = useOptions((s) => s.open === id);
  const btn = useRef<HTMLButtonElement>(null);
  const pop = useRef<HTMLDivElement>(null);
  const [pos, setPos] = useState<React.CSSProperties | null>(null);
  const shown = open && pos != null;

  useLayoutEffect(() => {
    if (!open) { setPos(null); return; }
    let timer: ReturnType<typeof setTimeout> | undefined;
    let tries = 0;
    const anchor = () => {
      const r = btn.current?.getBoundingClientRect();
      // the button is in a hidden panel or still mounting: wait for it a moment
      if (!r || (!r.width && !r.height)) { if (++tries < 30) timer = setTimeout(anchor, 50); return; }
      const right = Math.max(8, window.innerWidth - r.right);
      setPos(place === 'below' ? { top: r.bottom + 6, right } : { bottom: window.innerHeight - r.top + 6, right });
      useOptions.setState({ anchored: true });
    };
    anchor();
    window.addEventListener('resize', anchor);
    return () => { clearTimeout(timer); window.removeEventListener('resize', anchor); };
  }, [open, place]);

  useDismiss(shown, [btn, pop], () => openOptions(null));
  // focus the first control, for keyboard users
  useEffect(() => { if (shown) requestAnimationFrame(() => pop.current?.querySelector<HTMLElement>('.select, input, button')?.focus()); }, [shown]);

  return (
    <>
      <button ref={btn} className={'icon-btn small' + (shown ? ' active' : '')} title={title} aria-label={title}
        aria-expanded={shown} aria-haspopup="dialog" onClick={() => openOptions(shown ? null : id)}>
        <Icon name="settings" />
      </button>
      {shown && createPortal(
        <div ref={pop} className="options-pop settings" role="dialog" aria-label={title} style={pos}>
          <h3>{title}</h3>
          {children}
        </div>,
        document.body,
      )}
    </>
  );
}
