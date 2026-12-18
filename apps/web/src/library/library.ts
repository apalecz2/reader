/* The library as the app sees it: documents on the reader server, each with its clean-ups
 * and recordings, cached on this device for when the server can't be reached. Adding a
 * document reads it here (title, chapters, cover) and uploads the file, if the account keeps
 * files on the server (self-hosted always; in the cloud only with that entitlement). Otherwise
 * the file stays on the devices: one that hasn't got it asks for it once (chooseLocalFile). */
import { loadFile, sha256Hex, type Book } from '@reader/core';
import type { BookKind, Companion, CompanionCreate, DocumentInfo, DocumentUpload, Me, ReadingPosition } from '@reader/shared';
import { OpfsSegmentCache } from '@reader/voice';
import { create } from 'zustand';
import { onUserChange } from '../auth/auth';
import { toast, toastError, useReader } from '../state/reader';
import { api, ApiError, useServer } from './api';
import { makeCover } from './covers';
import { cache, clearUserCache, positions, setCacheUser } from './db';
import { ACCEPT } from './pick';

export interface LibraryState {
  /** null until first loaded. */
  docs: DocumentInfo[] | null;
  /** The list came from this device's cache (server unreachable). */
  cached: boolean;
  /** Adding files: what is happening. */
  adding: { name: string; fraction: number } | null;
  /** Books in this browser's old local-only library, not on the server yet. */
  legacy: number;
  /** Documents whose file this device keeps. */
  local: Set<string>;
  /** The account (null until loaded). */
  me: Me | null;
}

export const useLibrary = create<LibraryState>(() => ({ docs: null, cached: false, adding: null, legacy: 0, local: new Set(), me: null }));

/* the signed-in account changed (cloud): its own cache, nothing of the last one's left in view */
let cacheUser: string | null = null;
onUserChange((id) => {
  const was = cacheUser;
  cacheUser = id;
  setCacheUser(id);
  if (was && !id) void clearUserCache(was);
  useLibrary.setState({ docs: null, cached: false, local: new Set(), me: null });
});

/** The account (cached for the session). */
async function account(): Promise<Me> {
  const me = useLibrary.getState().me ?? await api.me();
  useLibrary.setState({ me });
  return me;
}

/** The document's file isn't on the server, nor on this device: chooseLocalFile first. */
export const needsLocalFile = (d: DocumentInfo): boolean => d.fileStored === false && !useLibrary.getState().local.has(d.id);

export class NeedsLocalFile extends Error {
  constructor(readonly doc: DocumentInfo | undefined) { super('This book’s file is kept on your devices: open it from the library to choose it on this one.'); }
}

/** Ask for a document's file on this device (call it straight from a click: it opens the file
 *  picker). Checks it is the same file, by its hash, and keeps it here. */
export function chooseLocalFile(d: DocumentInfo): Promise<boolean> {
  return new Promise((resolve) => {
    const input = document.createElement('input');
    input.type = 'file';
    input.accept = ACCEPT;
    input.onchange = async () => {
      const f = input.files?.[0];
      if (!f) return resolve(false);
      if ((await sha256Hex(f)) !== d.sha256) {
        toastError(`That isn’t the file “${d.title || d.name}” was added from (${d.name}, ${(d.size / 1e6).toFixed(1)} MB).`, 6000);
        return resolve(false);
      }
      await cache.putFile(d.id, f);
      useLibrary.setState((s) => ({ local: new Set(s.local).add(d.id) }));
      resolve(true);
    };
    input.oncancel = () => resolve(false);
    input.click();
  });
}

export const docById = (id: string | null | undefined): DocumentInfo | undefined =>
  id ? useLibrary.getState().docs?.find((d) => d.id === id) : undefined;

/** Put one document's fresh state into the list (and the cache). */
export function updateDoc(d: DocumentInfo) {
  const docs = useLibrary.getState().docs ?? [];
  const i = docs.findIndex((x) => x.id === d.id);
  useLibrary.setState({ docs: i < 0 ? [d, ...docs] : docs.map((x) => (x.id === d.id ? d : x)) });
  void cache.putDoc(d);
}

export async function refreshLibrary(): Promise<void> {
  try {
    const [docs, me] = await Promise.all([api.documents(), account()]);
    useLibrary.setState({ docs, cached: false, me, local: new Set(await cache.fileIds()) });
    void cache.setDocs(docs);
    void OpfsSegmentCache.prune(docs.flatMap((d) => d.recordings.map((r) => r.id)));
  } catch (e) {
    if (!(e instanceof ApiError) || !e.offline) toastError(`Couldn’t load the library: ${(e as Error).message}`, 5000);
    useLibrary.setState({ docs: await cache.docs(), cached: true, local: new Set(await cache.fileIds()) });
  }
  void cache.legacyBooks().then((b) => useLibrary.setState({ legacy: b.filter((x) => x.stored !== false).length }));
}

/** Refresh one document from the server (after a change). */
export async function refreshDoc(id: string): Promise<DocumentInfo | undefined> {
  try {
    const d = await api.document(id);
    updateDoc(d);
    return d;
  } catch {
    return docById(id);
  }
}

/** A document's file: from this device's cache, else the server (then cached). */
export async function documentFile(id: string): Promise<Blob> {
  const hit = await cache.file(id);
  if (hit) return hit;
  const d = docById(id);
  if (d && d.fileStored === false) throw new NeedsLocalFile(d);
  const blob = await api.file(id);
  void cache.putFile(id, blob);
  return blob;
}

function kindOf(name: string, book: Book): BookKind {
  if (book.kind === 'pdf') return 'pdf';
  if (/\.epub$/i.test(name)) return 'epub';
  if (/\.(x?html?)$/i.test(name)) return 'html';
  return 'text';
}

/** What the library keeps about a book (read here; the server never parses books). */
export async function describe(file: File, book: Book): Promise<DocumentUpload> {
  return {
    name: file.name, size: file.size, kind: kindOf(file.name, book), title: book.title || file.name, author: book.author || '',
    words: book.words.length,
    toc: book.kind === 'pdf' && book.tocIsPages ? [] : book.toc.slice(0, 500).map((t) => ({ l: t.label, w: t.wordIndex })),
    cover: await makeCover(book),
  };
}

/** Upload a file (by its SHA-256) and its details. Returns the document. */
async function upload(file: File, book: Book, sha256: string): Promise<DocumentInfo> {
  if ((await account()).storeFiles) await api.putFile(sha256, file);
  const d = await api.createDocument({ ...(await describe(file, book)), sha256 });
  await cache.putFile(d.id, file);
  useLibrary.setState((s) => ({ local: new Set(s.local).add(d.id) }));
  updateDoc(d);
  return d;
}

/** Add a book to the library (read it, upload it). Returns its id, or null if it failed. */
export async function addFile(file: File): Promise<string | null> {
  if (!useServer.getState().online) {
    toast('Adding books needs the server, which can’t be reached right now.', 4000);
    return null;
  }
  useLibrary.setState({ adding: { name: file.name, fraction: 0 } });
  try {
    const [book, sha] = await Promise.all([
      loadFile(file, (f) => useLibrary.setState({ adding: { name: file.name, fraction: f * 0.8 } })),
      sha256Hex(file),
    ]);
    if (!book.words.length) throw new Error('No readable text was found in this file. (Scanned PDFs without a text layer are not supported.)');
    useLibrary.setState({ adding: { name: file.name, fraction: 0.85 } });
    const { id } = await upload(file, book, sha);
    if (book.kind === 'pdf') { try { book.pdf.destroy(); } catch { /* ignore */ } }
    cache.persist();
    return id;
  } catch (err) {
    console.error(err);
    toastError(`Couldn’t add “${file.name}”: ${(err as Error)?.message || err}`, 6000);
    return null;
  } finally {
    useLibrary.setState({ adding: null });
  }
}

/* ------------------------------------------------------------ changes */

async function guarded<T>(what: string, fn: () => Promise<T>): Promise<T | undefined> {
  try {
    return await fn();
  } catch (e) {
    if (e instanceof ApiError && e.offline) toast(`${what} needs the server, which can’t be reached right now.`, 5000);
    else toastError(`${what} failed: ${(e as Error).message}`, 5000);
    return undefined;
  }
}

export async function removeDocument(id: string): Promise<void> {
  const d = docById(id);
  await guarded('Removing a book', async () => {
    await api.removeDocument(id);
    await cache.removeDoc(id);
    for (const r of d?.recordings ?? []) void OpfsSegmentCache.remove(r.id);
    useLibrary.setState({ docs: (useLibrary.getState().docs ?? []).filter((x) => x.id !== id) });
    if (useReader.getState().bookId === id) useReader.setState({ bookId: null });
  });
}

export async function renameCleanup(docId: string, cid: string, name: string) {
  await guarded('Renaming', async () => { await api.renameCleanup(cid, name); await refreshDoc(docId); });
}

export async function copyCleanup(docId: string, cid: string, name: string) {
  return guarded('Copying a clean-up', async () => {
    const c = await api.createCleanup(docId, { name, from: cid, origin: 'copy' });
    await refreshDoc(docId);
    return c;
  });
}

export async function removeCleanup(docId: string, cid: string) {
  const d = docById(docId);
  await guarded('Deleting a clean-up', async () => {
    await api.removeCleanup(cid);
    await cache.removeCleanup(cid);
    for (const r of d?.recordings ?? []) if (r.cleanupId === cid) void OpfsSegmentCache.remove(r.id);
    await refreshDoc(docId);
  });
}

export async function removeRecording(docId: string, rid: string) {
  await guarded('Deleting a recording', async () => {
    await api.removeRecording(rid);
    void OpfsSegmentCache.remove(rid);
    await refreshDoc(docId);
  });
}

/* ------------------------------------------------------------ companions */

export async function createCompanion(docId: string, c: CompanionCreate): Promise<Companion | undefined> {
  return guarded('Adding that', async () => {
    const m = await api.createCompanion(docId, c);
    await refreshDoc(docId);
    return m;
  });
}

/** Attach a file to a book: read just enough to know its kind, upload it by its hash. */
export async function attachFile(docId: string, file: File): Promise<Companion | undefined> {
  return guarded(`Attaching “${file.name}”`, async () => {
    const sha = await sha256Hex(file);
    await api.putFile(sha, file); // nothing to send if it is stored already
    const fileKind: BookKind = /\.pdf$/i.test(file.name) || file.type === 'application/pdf' ? 'pdf'
      : /\.epub$/i.test(file.name) ? 'epub' : /\.(x?html?)$/i.test(file.name) ? 'html' : 'text';
    const m = await api.createCompanion(docId, { kind: 'file', title: file.name.replace(/\.[^.]+$/, '').slice(0, 200) || file.name, sha256: sha, fileKind });
    await refreshDoc(docId);
    return m;
  });
}

export async function renameCompanion(docId: string, mid: string, title: string) {
  await guarded('Renaming', async () => { await api.renameCompanion(mid, title); await refreshDoc(docId); });
}

export async function removeCompanion(docId: string, mid: string) {
  await guarded('Deleting', async () => { await api.removeCompanion(mid); await refreshDoc(docId); });
}

/* ------------------------------------------------------------ reading position */

let pending: { id: string; position: ReadingPosition } | null = null;
let posTimer: ReturnType<typeof setTimeout> | undefined;

function flush(beacon = false) {
  clearTimeout(posTimer);
  if (!pending) return;
  const { id, position } = pending;
  pending = null;
  if (beacon) { api.patchDocumentBeacon(id, { position }); return; }
  void api.patchDocument(id, { position }).then(updateDoc).catch(() => { /* offline: the local copy is newer next time */ });
}

/** The reading position moved: keep it here at once, and on the server shortly. */
export function syncPosition(id: string, index: number) {
  const position = positions.set(id, index);
  if (id === 'sample') return;
  pending = { id, position };
  clearTimeout(posTimer);
  posTimer = setTimeout(() => flush(), 5000);
}

if (typeof window !== 'undefined') window.addEventListener('pagehide', () => flush(true));
/** Send a waiting position now (leaving the document). */
export const flushPosition = () => flush();

/* ------------------------------------------------------------ the old local library */

/** Move books from this browser's old local-only library to the server, with their marks. */
export async function moveLegacyLibrary(): Promise<void> {
  const books = (await cache.legacyBooks()).filter((b) => b.stored !== false);
  let moved = 0;
  for (const b of books) {
    const blob = await cache.file(b.id);
    if (!blob) { await cache.removeLegacy(b.id); continue; }
    const file = blob instanceof File ? blob : new File([blob], b.name, { type: blob.type });
    useLibrary.setState({ adding: { name: file.name, fraction: moved / books.length } });
    try {
      const book = await loadFile(file);
      const d = await upload(file, book, await sha256Hex(file)); // the old local id was the hash; the server gives a new id
      const map = await cache.legacySkipMap(b.id);
      if (map?.marks?.length && !d.cleanups.length) {
        const c = await api.createCleanup(d.id, { name: 'From this browser', origin: 'manual' });
        await api.saveCleanup(c.id, c.rev, map);
      }
      const pos = positions.get(b.id);
      if (pos) await api.patchDocument(d.id, { position: pos });
      await cache.removeLegacy(b.id);
      moved++;
    } catch (e) {
      toastError(`Couldn’t move “${b.title || b.name}”: ${(e as Error).message}`, 5000);
      break;
    }
  }
  useLibrary.setState({ adding: null });
  await refreshLibrary();
  if (moved) toast(`Moved ${moved} book${moved === 1 ? '' : 's'} to the server`, 2500);
}
