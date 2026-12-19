/* The reader server's API (apps/server plugins/library.ts, account.ts): on the same origin when
 * self-hosted, at VITE_API_URL in the cloud build, where every request carries the signed-in
 * account's token. Every call reports whether the server answered, so the app can tell
 * "offline" apart from a refusal. */
import type {
  Cleanup, CleanupCreate, CleanupInfo, Companion, CompanionCreate, CompanionInfo, DocumentCreate, DocumentInfo, DocumentPatch, FileUploadTarget, Me,
  RecordingCreate, RecordingIndex, RecordingInfo,
} from '@reader/shared';
import { create } from 'zustand';
import { accessToken, currentToken, sessionLost } from '../auth/auth';

export const API = ((import.meta.env as Record<string, string | undefined>).VITE_API_URL || '/api').replace(/\/+$/, '');
const V1 = API + '/v1';

const withToken = (headers: HeadersInit | undefined, t: string | null): Headers => {
  const h = new Headers(headers);
  if (t && !h.has('Authorization')) h.set('Authorization', `Bearer ${t}`);
  return h;
};

/** fetch, with the account's token when signed in (also for packages/ai's ServerTransport). */
export const apiFetch: typeof fetch = async (input, init = {}) => fetch(input, { ...init, headers: withToken(init.headers, await accessToken()) });

/** A request that must outlive the page (keepalive: at most 64 KB), with the token as it is now. */
function beacon(path: string, init: RequestInit) {
  try {
    void fetch(V1 + path, { ...init, keepalive: true, headers: withToken(init.headers, currentToken()) }).catch(() => {});
  } catch { /* unloading */ }
}

/** Gzip a large JSON body (clean-up maps run to megabytes); small ones go as they are. */
async function jsonBody(body: string): Promise<{ body: BodyInit; headers: Record<string, string> }> {
  if (body.length < 64 * 1024 || typeof CompressionStream === 'undefined') return { body, headers: { 'Content-Type': 'application/json' } };
  const gz = await new Response(new Blob([body]).stream().pipeThrough(new CompressionStream('gzip'))).arrayBuffer();
  return { body: gz, headers: { 'Content-Type': 'application/json', 'Content-Encoding': 'gzip' } };
}

/** A failed call to the server. Its message is worded for people (see friendly), so it can follow
 *  “Couldn’t …: ”; what the server said is in `body`, and in the console. */
export class ApiError extends Error {
  constructor(message: string, readonly status: number, readonly body?: unknown) { super(message); this.name = 'ApiError'; }
  /** The server couldn't be reached (as opposed to refusing). */
  get offline() { return this.status === 0; }
}

/** A failure the app explains in words people can act on: shown as it is (see why). */
export class UserError extends Error {}

/** What a refused call means, for people. The server's own words are for developers ("expected the
 *  marks (SkipMapJSON)"), except a full storage quota (413), which it words for people. */
function friendly(status: number, said: string | undefined): string {
  if (status === 413 && said) return said;
  if (status === 401) return 'You’ve been signed out. Sign in again to continue.';
  if (status === 403) return 'You don’t have access to that.';
  if (status === 404) return 'It wasn’t found. It may have been deleted on another device.';
  if (status === 409) return 'It was changed on another device.';
  if (status >= 500) return 'Something went wrong on the server. Try again in a moment.';
  return 'The server couldn’t accept that. Try again, or reload the page.';
}

/** Why something failed, worded for people, to follow “Couldn’t …: ”. The server's and the app's own
 *  explanations show as they are; anything else (a bug, the browser's or a library's message) is
 *  logged and shown as `fallback`. */
export function why(e: unknown, fallback = 'Something went wrong. Try again, or reload the page.'): string {
  if (e instanceof ApiError || e instanceof UserError) return e.message;
  console.error(e);
  return fallback;
}

/** Is the server reachable? Updated by every call. */
export const useServer = create<{ online: boolean; checked: boolean }>(() => ({ online: true, checked: false }));
const mark = (online: boolean) => {
  const s = useServer.getState();
  if (s.online !== online || !s.checked) useServer.setState({ online, checked: true });
};

async function call(path: string, init: RequestInit = {}): Promise<Response> {
  let r: Response;
  try {
    r = await apiFetch(V1 + path, init);
  } catch (e) {
    mark(false);
    throw new ApiError('The server can’t be reached.', 0);
  }
  // a proxy in front of a stopped server answers 502/503/504
  if (r.status === 502 || r.status === 504) { mark(false); throw new ApiError('The server can’t be reached.', 0); }
  mark(true);
  if (r.status === 401) sessionLost();
  if (!r.ok) {
    let body: { error?: string } | undefined;
    try { body = await r.json(); } catch { /* not JSON */ }
    console.warn(`${init.method || 'GET'} ${path}: HTTP ${r.status}${body?.error ? ` · ${body.error}` : ''}`);
    throw new ApiError(friendly(r.status, body?.error), r.status, body);
  }
  return r;
}

const json = async <T>(path: string, method = 'GET', body?: unknown, headers: Record<string, string> = {}): Promise<T> => {
  const b = body !== undefined ? await jsonBody(JSON.stringify(body)) : null;
  const r = await call(path, { method, headers: { ...b?.headers, ...headers }, body: b?.body });
  return (r.status === 204 ? undefined : await r.json()) as T;
};

const bytes = (path: string, data: Blob | ArrayBuffer | Uint8Array) =>
  call(path, { method: 'PUT', headers: { 'Content-Type': 'application/octet-stream' }, body: data as BodyInit });

const enc = encodeURIComponent;

export const api = {
  documents: async () => (await json<{ documents: DocumentInfo[] }>('/documents')).documents,
  document: (id: string) => json<DocumentInfo>(`/documents/${enc(id)}`),
  /** Store a file: ask where, send it there (the server, or straight to the blob store), commit. */
  putFile: async (sha: string, file: Blob) => {
    const t = await json<FileUploadTarget>(`/files/${enc(sha)}/upload`, 'POST', { size: file.size });
    if (!t) return; // stored already
    let r: Response;
    try { r = await fetch(new URL(t.url, new URL(V1, location.href)).toString(), { method: t.method, headers: t.headers, body: file }); } catch {
      throw new ApiError('The upload couldn’t reach the storage.', 0);
    }
    if (!r.ok) { console.warn(`Upload: HTTP ${r.status}`); throw new ApiError('The upload didn’t finish. Check your connection, then try again.', r.status); }
    await json<void>(`/files/${enc(sha)}/commit`, 'POST');
  },
  file: async (id: string) => (await call(`/documents/${enc(id)}/file`)).blob(),
  /** Add a document for an uploaded file (or get the one already made from it). */
  createDocument: (m: DocumentCreate) => json<DocumentInfo>('/documents', 'POST', m),
  patchDocument: (id: string, p: DocumentPatch) => json<DocumentInfo>(`/documents/${enc(id)}`, 'PATCH', p),
  /** Reading state on page close: keepalive so it survives the unload. */
  patchDocumentBeacon: (id: string, p: DocumentPatch) =>
    beacon(`/documents/${enc(id)}`, { method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(p) }),
  removeDocument: (id: string) => json<void>(`/documents/${enc(id)}`, 'DELETE'),

  createCleanup: (docId: string, c: CleanupCreate) => json<Cleanup>(`/documents/${enc(docId)}/cleanups`, 'POST', c),
  cleanup: (cid: string) => json<Cleanup>(`/cleanups/${enc(cid)}`),
  saveCleanup: (cid: string, rev: number, map: unknown) => json<CleanupInfo>(`/cleanups/${enc(cid)}`, 'PUT', map, { 'If-Match': String(rev) }),
  /** Save marks on page close: keepalive so it survives the unload (body at most 64 KB). */
  saveCleanupBeacon: (cid: string, rev: number, body: string) =>
    beacon(`/cleanups/${enc(cid)}`, { method: 'PUT', headers: { 'Content-Type': 'application/json', 'If-Match': String(rev) }, body }),
  renameCleanup: (cid: string, name: string) => json<CleanupInfo>(`/cleanups/${enc(cid)}`, 'PATCH', { name }),
  removeCleanup: (cid: string) => json<void>(`/cleanups/${enc(cid)}`, 'DELETE'),

  createCompanion: (docId: string, c: CompanionCreate) => json<Companion>(`/documents/${enc(docId)}/companions`, 'POST', c),
  companion: (mid: string) => json<Companion>(`/companions/${enc(mid)}`),
  saveCompanion: (mid: string, rev: number, body: string) => json<CompanionInfo>(`/companions/${enc(mid)}`, 'PUT', { body }, { 'If-Match': String(rev) }),
  renameCompanion: (mid: string, title: string) => json<CompanionInfo>(`/companions/${enc(mid)}`, 'PATCH', { title }),
  companionFile: async (mid: string) => (await call(`/companions/${enc(mid)}/file`)).blob(),
  /** Save a companion's body on page close (keepalive). */
  saveCompanionBeacon: (mid: string, rev: number, body: string) =>
    beacon(`/companions/${enc(mid)}`, { method: 'PUT', headers: { 'Content-Type': 'application/json', 'If-Match': String(rev) }, body: JSON.stringify({ body }) }),
  removeCompanion: (mid: string) => json<void>(`/companions/${enc(mid)}`, 'DELETE'),

  createRecording: (docId: string, c: RecordingCreate) => json<RecordingInfo>(`/documents/${enc(docId)}/recordings`, 'POST', c),
  recording: (rid: string) => json<RecordingIndex>(`/recordings/${enc(rid)}`),
  saveRecordingMeta: async (rid: string, meta: unknown, keepalive = false) => {
    if (keepalive) beacon(`/recordings/${enc(rid)}/meta`, { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(meta) });
    else await json<RecordingInfo>(`/recordings/${enc(rid)}/meta`, 'PUT', meta);
  },
  putSegment: (rid: string, key: string, data: Uint8Array) => bytes(`/recordings/${enc(rid)}/seg/${enc(key)}`, data).then(() => undefined),
  segment: async (rid: string, key: string) => {
    try { return new Uint8Array(await (await call(`/recordings/${enc(rid)}/seg/${enc(key)}`)).arrayBuffer()); } catch (e) {
      if (e instanceof ApiError && e.status === 404) return null;
      throw e;
    }
  },
  pruneRecording: (rid: string, keep: string[]) => json<{ removed: number }>(`/recordings/${enc(rid)}/prune`, 'POST', { keep }),
  removeRecording: (rid: string) => json<void>(`/recordings/${enc(rid)}`, 'DELETE'),

  /** The account: what it may do (store files?) and its storage. Self-hosted: one owner, no limits. */
  me: () => json<Me>('/me'),
  settings: async () => {
    try { return await json<{ settings: unknown; updatedAt: number }>('/settings'); } catch (e) {
      if (e instanceof ApiError && e.status === 404) return null;
      throw e;
    }
  },
  saveSettings: (settings: unknown) => json<{ updatedAt: number }>('/settings', 'PUT', settings),
  exportAll: async () => (await call('/me/export')).blob(),
  removeAccount: () => json<void>('/me', 'DELETE'),
};
