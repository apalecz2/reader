/* The reader server's library API (apps/server plugins/library.ts), on the same origin.
 * Every call reports whether the server answered, so the app can tell "offline" apart
 * from a refusal. */
import type {
  Cleanup, CleanupCreate, CleanupInfo, Companion, CompanionCreate, CompanionInfo, DocumentCreate, DocumentInfo, DocumentPatch, RecordingCreate, RecordingIndex, RecordingInfo,
} from '@reader/shared';
import { create } from 'zustand';

export const API = '/api';
const V1 = API + '/v1';

export class ApiError extends Error {
  constructor(message: string, readonly status: number, readonly body?: unknown) { super(message); this.name = 'ApiError'; }
  /** The server couldn't be reached (as opposed to refusing). */
  get offline() { return this.status === 0; }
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
    r = await fetch(V1 + path, init);
  } catch (e) {
    mark(false);
    throw new ApiError('The server can’t be reached.', 0);
  }
  // a proxy in front of a stopped server answers 502/503/504
  if (r.status === 502 || r.status === 504) { mark(false); throw new ApiError('The server can’t be reached.', 0); }
  mark(true);
  if (!r.ok) {
    let body: { error?: string } | undefined;
    try { body = await r.json(); } catch { /* not JSON */ }
    throw new ApiError(body?.error || `HTTP ${r.status}`, r.status, body);
  }
  return r;
}

const json = async <T>(path: string, method = 'GET', body?: unknown, headers: Record<string, string> = {}): Promise<T> => {
  const r = await call(path, {
    method, headers: body !== undefined ? { 'Content-Type': 'application/json', ...headers } : headers,
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  return (r.status === 204 ? undefined : await r.json()) as T;
};

const bytes = (path: string, data: Blob | ArrayBuffer | Uint8Array) =>
  call(path, { method: 'PUT', headers: { 'Content-Type': 'application/octet-stream' }, body: data as BodyInit });

const enc = encodeURIComponent;

export const api = {
  documents: async () => (await json<{ documents: DocumentInfo[] }>('/documents')).documents,
  document: (id: string) => json<DocumentInfo>(`/documents/${enc(id)}`),
  /** Files are stored once by their SHA-256 (hex). */
  hasFile: async (sha: string) => {
    try { await call(`/files/${enc(sha)}`, { method: 'HEAD' }); return true; } catch (e) {
      if (e instanceof ApiError && e.status === 404) return false;
      throw e;
    }
  },
  putFile: (sha: string, file: Blob) => bytes(`/files/${enc(sha)}`, file).then(() => undefined),
  file: async (id: string) => (await call(`/documents/${enc(id)}/file`)).blob(),
  /** Add a document for an uploaded file (or get the one already made from it). */
  createDocument: (m: DocumentCreate) => json<DocumentInfo>('/documents', 'POST', m),
  patchDocument: (id: string, p: DocumentPatch) => json<DocumentInfo>(`/documents/${enc(id)}`, 'PATCH', p),
  /** Reading state on page close: keepalive so it survives the unload. */
  patchDocumentBeacon: (id: string, p: DocumentPatch) => {
    try {
      void fetch(`${V1}/documents/${enc(id)}`, { method: 'PATCH', keepalive: true, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(p) }).catch(() => {});
    } catch { /* unloading */ }
  },
  removeDocument: (id: string) => json<void>(`/documents/${enc(id)}`, 'DELETE'),

  createCleanup: (docId: string, c: CleanupCreate) => json<Cleanup>(`/documents/${enc(docId)}/cleanups`, 'POST', c),
  cleanup: (cid: string) => json<Cleanup>(`/cleanups/${enc(cid)}`),
  saveCleanup: (cid: string, rev: number, map: unknown) => json<CleanupInfo>(`/cleanups/${enc(cid)}`, 'PUT', map, { 'If-Match': String(rev) }),
  /** Save marks on page close: keepalive so it survives the unload (body at most 64 KB). */
  saveCleanupBeacon: (cid: string, rev: number, body: string) => {
    try {
      void fetch(`${V1}/cleanups/${enc(cid)}`, { method: 'PUT', keepalive: true, headers: { 'Content-Type': 'application/json', 'If-Match': String(rev) }, body }).catch(() => {});
    } catch { /* unloading */ }
  },
  renameCleanup: (cid: string, name: string) => json<CleanupInfo>(`/cleanups/${enc(cid)}`, 'PATCH', { name }),
  removeCleanup: (cid: string) => json<void>(`/cleanups/${enc(cid)}`, 'DELETE'),

  createCompanion: (docId: string, c: CompanionCreate) => json<Companion>(`/documents/${enc(docId)}/companions`, 'POST', c),
  companion: (mid: string) => json<Companion>(`/companions/${enc(mid)}`),
  saveCompanion: (mid: string, rev: number, body: string) => json<CompanionInfo>(`/companions/${enc(mid)}`, 'PUT', { body }, { 'If-Match': String(rev) }),
  renameCompanion: (mid: string, title: string) => json<CompanionInfo>(`/companions/${enc(mid)}`, 'PATCH', { title }),
  companionFile: async (mid: string) => (await call(`/companions/${enc(mid)}/file`)).blob(),
  removeCompanion: (mid: string) => json<void>(`/companions/${enc(mid)}`, 'DELETE'),

  createRecording: (docId: string, c: RecordingCreate) => json<RecordingInfo>(`/documents/${enc(docId)}/recordings`, 'POST', c),
  recording: (rid: string) => json<RecordingIndex>(`/recordings/${enc(rid)}`),
  saveRecordingMeta: (rid: string, meta: unknown, keepalive = false) => keepalive
    ? fetch(`${V1}/recordings/${enc(rid)}/meta`, { method: 'PUT', keepalive: true, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(meta) }).then(() => undefined)
    : json<RecordingInfo>(`/recordings/${enc(rid)}/meta`, 'PUT', meta).then(() => undefined),
  putSegment: (rid: string, key: string, data: Uint8Array) => bytes(`/recordings/${enc(rid)}/seg/${enc(key)}`, data).then(() => undefined),
  segment: async (rid: string, key: string) => {
    try { return new Uint8Array(await (await call(`/recordings/${enc(rid)}/seg/${enc(key)}`)).arrayBuffer()); } catch (e) {
      if (e instanceof ApiError && e.status === 404) return null;
      throw e;
    }
  },
  pruneRecording: (rid: string, keep: string[]) => json<{ removed: number }>(`/recordings/${enc(rid)}/prune`, 'POST', { keep }),
  removeRecording: (rid: string) => json<void>(`/recordings/${enc(rid)}`, 'DELETE'),
};
