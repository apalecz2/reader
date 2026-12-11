/* Two pages, in the URL so a reload (or another device) lands in the same place:
 *
 *   /                                   the library
 *   /read/<docId>?c=<cleanup>&r=<rec>   the workspace on one document, with the clean-up and
 *                                       recording to load ('none' = without; absent = what
 *                                       was used last)
 *
 * A tiny history router: no dependency, one store. */
import { create } from 'zustand';

export type Route =
  | { page: 'library' }
  /** cleanupId / recordingId: null = none, undefined = what was used last. */
  | { page: 'read'; docId: string; cleanupId?: string | null; recordingId?: string | null };

const opt = (v: string | null) => (v == null ? undefined : v === 'none' || v === '' ? null : v);

export function parseRoute(path: string, search: string): Route {
  const m = /^\/read\/([^/?#]+)\/?$/.exec(path);
  if (!m) return { page: 'library' };
  const q = new URLSearchParams(search);
  return { page: 'read', docId: decodeURIComponent(m[1]), cleanupId: opt(q.get('c')), recordingId: opt(q.get('r')) };
}

export function routeUrl(r: Route): string {
  if (r.page === 'library') return '/';
  const q = new URLSearchParams();
  if (r.cleanupId !== undefined) q.set('c', r.cleanupId ?? 'none');
  if (r.recordingId !== undefined) q.set('r', r.recordingId ?? 'none');
  const s = q.toString();
  return `/read/${encodeURIComponent(r.docId)}${s ? '?' + s : ''}`;
}

const current = (): Route => typeof location === 'undefined' ? { page: 'library' } : parseRoute(location.pathname, location.search);

export const useRoute = create<{ route: Route }>(() => ({ route: current() }));

/** Go to a page (a new history entry), or replace the current one (choices within a page). */
export function navigate(r: Route, replace = false): void {
  const url = routeUrl(r);
  if (url !== location.pathname + location.search) {
    if (replace) history.replaceState(null, '', url); else history.pushState(null, '', url);
  }
  useRoute.setState({ route: r });
}

export const readRoute = (docId: string, cleanupId?: string | null, recordingId?: string | null): Route =>
  ({ page: 'read', docId, cleanupId, recordingId });

if (typeof window !== 'undefined') {
  window.addEventListener('popstate', () => useRoute.setState({ route: current() }));
}
