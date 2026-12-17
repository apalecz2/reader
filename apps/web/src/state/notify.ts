/* The app's messages, behind one interface so nothing that raises one knows where or how it shows.
 * They all show in one place: the status island under the page's header (app/Notifications.tsx), and
 * the kept ones in the side bar's Notifications view (the bell at the foot of the activity bar).
 *  - notify(): a message. Only what's worth finding again is kept in the bell's list: problems
 *    (`error`) and background work (`progress`). Everything else (a confirmation, a refusal) shows
 *    for `ms` and is gone. Give an `id` to update one in place, and `ms: 0` to keep it until dismiss(id).
 *  - hud(): the value you just changed (text size, wpm, zoom), replacing the last one. */
import { create } from 'zustand';

export interface Notice {
  id: string;
  text: string;
  /** Smaller lines under the text (newlines kept). */
  detail?: string;
  /** 0–1 shows a bar; null an indeterminate one; undefined none. */
  progress?: number | null;
  /** Something went wrong: shown in the danger colour, kept in the list, marked on the bell until seen. */
  error?: boolean;
  /** How long it shows; 0 = until dismissed. */
  ms: number;
}

interface NoticeState {
  /** Showing in the island now, oldest first: the newest is the one on show. */
  items: Notice[];
  /** The kept ones (problems, background work), oldest first, for the opened list. */
  log: Notice[];
  open: boolean;
  /** Problems not yet seen in the opened list. */
  unseen: number;
}

export const useNotices = create<NoticeState>(() => ({ items: [], log: [], open: false, unseen: 0 }));

const MAX = 4; // older ones stop showing
const LOG_MAX = 50;
const timers = new Map<string, ReturnType<typeof setTimeout>>();
let seq = 0;

const kept = (n: Notice) => !!n.error || n.progress !== undefined;

export function notify(n: Omit<Notice, 'id' | 'ms'> & { id?: string; ms?: number }): string {
  const { items, log, unseen, open } = useNotices.getState();
  // the same message again (two callers hitting one failure) is one message, not two
  const id = n.id ?? items.find((x) => x.progress === undefined && x.text === n.text && x.detail === n.detail)?.id ?? `n${++seq}`;
  const item: Notice = { ...n, id, ms: n.ms ?? (n.error ? 8000 : 2500) };
  clearTimeout(timers.get(id));
  timers.delete(id);
  // while the list is open, what arrives stays in it until the list closes
  if (item.ms > 0 && !open) timers.set(id, setTimeout(() => unpeek(id), item.ms));
  const inLog = log.some((x) => x.id === id);
  const nextLog = inLog ? log.map((x) => (x.id === id ? item : x)) : kept(item) ? [...log, item].slice(-LOG_MAX) : log;
  const nextUnseen = unseen + (item.error && !open && !inLog ? 1 : 0);
  // a progress update to one already seen (and put away) stays in the list instead of showing again
  if (inLog && item.progress !== undefined && !items.some((x) => x.id === id)) {
    useNotices.setState({ log: nextLog, unseen: nextUnseen });
    return id;
  }
  const next = items.some((x) => x.id === id) ? items.map((x) => (x.id === id ? item : x)) : [...items, item];
  for (const x of next.slice(0, Math.max(0, next.length - MAX))) { clearTimeout(timers.get(x.id)); timers.delete(x.id); }
  useNotices.setState({ items: next.slice(-MAX), log: nextLog, unseen: nextUnseen });
  return id;
}

/** Stop showing it in the island; a kept one stays in the list. */
function unpeek(id: string) {
  clearTimeout(timers.get(id));
  timers.delete(id);
  useNotices.setState((s) => ({ items: s.items.filter((x) => x.id !== id) }));
}

/** Open the list, or close it (what was showing has been seen). */
export function setNoticesOpen(open: boolean) {
  if (open) {
    // what's showing stays in the opened list instead of timing out of it
    for (const t of timers.values()) clearTimeout(t);
    timers.clear();
    useNotices.setState({ open, unseen: 0 });
  }
  else {
    for (const x of useNotices.getState().items) unpeek(x.id);
    useNotices.setState({ open });
  }
}

export function dismiss(id: string) {
  clearTimeout(timers.get(id));
  timers.delete(id);
  useNotices.setState((s) => ({ items: s.items.filter((x) => x.id !== id), log: s.log.filter((x) => x.id !== id) }));
}

export function hud(text: string, ms = 900) {
  notify({ id: 'hud', text, ms });
}
