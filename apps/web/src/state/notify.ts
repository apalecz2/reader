/* The app's popups, behind one interface so nothing that raises one knows where or how it shows:
 *  - notify(): a notification, kept in the header's notification area (app/Notifications.tsx): a new
 *    one peeks out of it for `ms`, and all of them stay there until dismissed. Give an `id` to update
 *    one in place (a progress card), and `ms: 0` to keep it peeking until dismiss(id).
 *  - hud(): the value you just changed (text size, wpm, zoom), big and centred, replacing the last
 *    one, like the system volume overlay. */
import { create } from 'zustand';

export interface Notice {
  id: string;
  text: string;
  /** Smaller lines under the text (newlines kept). */
  detail?: string;
  /** 0–1 shows a bar; null an indeterminate one; undefined none. */
  progress?: number | null;
  /** How long it shows; 0 = until dismissed. */
  ms: number;
}

interface NoticeState {
  /** The new ones, peeking out of the closed area. */
  items: Notice[];
  /** Every notification, oldest first, for the opened area. */
  log: Notice[];
  open: boolean;
  hud: { text: string; seq: number } | null;
}

export const useNotices = create<NoticeState>(() => ({ items: [], log: [], open: false, hud: null }));

const MAX = 4; // older ones stop peeking
const LOG_MAX = 50;
const timers = new Map<string, ReturnType<typeof setTimeout>>();
const expires = new Map<string, number>();
let seq = 0;

export function notify(n: Omit<Notice, 'id' | 'ms'> & { id?: string; ms?: number }): string {
  const { items, log, open } = useNotices.getState();
  // the same message again (two callers hitting one failure) is one notification, not two
  const id = n.id ?? items.find((x) => !x.progress && x.text === n.text && x.detail === n.detail)?.id ?? `n${++seq}`;
  const item: Notice = { ...n, id, ms: n.ms ?? 2500 };
  clearTimeout(timers.get(id));
  timers.delete(id);
  const kept = items.filter((x) => x.id !== id);
  if (item.ms > 0) {
    // first in, first out: never leave before one shown earlier (a short message waits for a long one above it)
    const at = Math.max(Date.now() + item.ms, ...kept.map((x) => expires.get(x.id) ?? 0));
    expires.set(id, at);
    timers.set(id, setTimeout(() => unpeek(id), at - Date.now()));
  }
  // an update in place keeps its spot; a new or repeated message goes to the end
  const nextLog = log.some((x) => x.id === id) ? log.map((x) => (x.id === id ? item : x)) : [...log, item].slice(-LOG_MAX);
  // peek only if it's new or already peeking: an update to one already seen in the open area stays put
  if (open || (!items.some((x) => x.id === id) && log.some((x) => x.id === id))) {
    useNotices.setState({ log: nextLog });
    return id;
  }
  const next = n.id && items.some((x) => x.id === id) ? items.map((x) => (x.id === id ? item : x)) : [...kept, item];
  for (const x of next.slice(0, Math.max(0, next.length - MAX))) { clearTimeout(timers.get(x.id)); expires.delete(x.id); }
  useNotices.setState({ items: next.slice(-MAX), log: nextLog });
  return id;
}

/** Stop showing it as new; it stays in the area. */
function unpeek(id: string) {
  clearTimeout(timers.get(id));
  timers.delete(id);
  expires.delete(id);
  useNotices.setState((s) => ({ items: s.items.filter((x) => x.id !== id) }));
}

/** Open the area to every notification, or close it (what was peeking has been seen). */
export function setNoticesOpen(open: boolean) {
  for (const x of useNotices.getState().items) unpeek(x.id);
  useNotices.setState({ open });
}

export function dismiss(id: string) {
  clearTimeout(timers.get(id));
  timers.delete(id);
  expires.delete(id);
  useNotices.setState((s) => ({ items: s.items.filter((x) => x.id !== id), log: s.log.filter((x) => x.id !== id) }));
}

let hudTimer: ReturnType<typeof setTimeout> | undefined;
export function hud(text: string, ms = 900) {
  clearTimeout(hudTimer);
  useNotices.setState({ hud: { text, seq: ++seq } });
  hudTimer = setTimeout(() => useNotices.setState({ hud: null }), ms);
}
