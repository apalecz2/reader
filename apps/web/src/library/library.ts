/* The library as the app sees it: documents on the reader server, each with its clean-ups
 * and recordings, cached on this device for when the server can't be reached. Adding a
 * document reads it here (title, chapters, cover) and uploads the file. */
import { Doc, rules } from '@reader/ai';
import { buildBlocks, loadFile, sha256Hex, SkipMap, type Book } from '@reader/core';
import type { BookKind, DocumentInfo, DocumentUpload, ReadingPosition } from '@reader/shared';
import { OpfsSegmentCache } from '@reader/voice';
import { create } from 'zustand';
import { toast, useReader } from '../state/reader';
import { getSettings } from '../state/settings';
import { api, ApiError, useServer } from './api';
import { makeCover } from './covers';
import { cache, positions } from './db';

export interface LibraryState {
  /** null until first loaded. */
  docs: DocumentInfo[] | null;
  /** The list came from this device's cache (server unreachable). */
  cached: boolean;
  /** Adding files: what is happening. */
  adding: { name: string; fraction: number } | null;
  /** Books in this browser's old local-only library, not on the server yet. */
  legacy: number;
}

export const useLibrary = create<LibraryState>(() => ({ docs: null, cached: false, adding: null, legacy: 0 }));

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
    const docs = await api.documents();
    useLibrary.setState({ docs, cached: false });
    void cache.setDocs(docs);
  } catch (e) {
    if (!(e instanceof ApiError) || !e.offline) toast(`Couldn’t load the library: ${(e as Error).message}`, 5000);
    useLibrary.setState({ docs: await cache.docs(), cached: true });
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

/** Upload a file and its details. Returns the document id. */
async function upload(file: File, book: Book, id: string): Promise<DocumentInfo> {
  if (!(await api.hasFile(id))) await api.putFile(id, file);
  let d = await api.putDocument(id, await describe(file, book));
  void cache.putFile(id, file);
  if (!d.cleanups.length && getSettings().clean.autoRules) d = await rulesCleanup(book, d);
  updateDoc(d);
  return d;
}

/** The free rules over a new book, saved as its first clean-up (loaded when it's opened). */
async function rulesCleanup(book: Book, d: DocumentInfo): Promise<DocumentInfo> {
  try {
    const s = getSettings().clean;
    const prefs = { categories: s.categories, instructions: s.instructions };
    const blocks = await buildBlocks(book, d.id);
    const doc = Doc.fromJSON(blocks as never);
    const found = rules.run(doc, prefs).map((p) => p.toJSON(doc));
    if (!found.length) return d;
    const map = new SkipMap(book, d.id);
    map.prefs = prefs;
    map.finishRun('rules', found as never);
    const c = await api.createCleanup(d.id, { name: 'Rules', origin: 'rules' });
    await api.saveCleanup(c.id, c.rev, map.toJSON());
    return await api.patchDocument(d.id, { lastCleanupId: c.id });
  } catch (e) {
    console.warn('the rules pass failed', e);
    return d;
  }
}

/** Add a book to the library (read it, upload it). Returns its id, or null if it failed. */
export async function addFile(file: File): Promise<string | null> {
  if (!useServer.getState().online) {
    toast('Adding books needs the server, which can’t be reached right now.', 4000);
    return null;
  }
  useLibrary.setState({ adding: { name: file.name, fraction: 0 } });
  try {
    const [book, id] = await Promise.all([
      loadFile(file, (f) => useLibrary.setState({ adding: { name: file.name, fraction: f * 0.8 } })),
      sha256Hex(file),
    ]);
    if (!book.words.length) throw new Error('No readable text was found in this file. (Scanned PDFs without a text layer are not supported.)');
    useLibrary.setState({ adding: { name: file.name, fraction: 0.85 } });
    await upload(file, book, id);
    if (book.kind === 'pdf') { try { book.pdf.destroy(); } catch { /* ignore */ } }
    cache.persist();
    return id;
  } catch (err) {
    console.error(err);
    toast(`Couldn’t add “${file.name}”: ${(err as Error)?.message || err}`, 6000);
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
    toast(e instanceof ApiError && e.offline ? `${what} needs the server, which can’t be reached right now.` : `${what} failed: ${(e as Error).message}`, 5000);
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
      const d = await upload(file, book, b.id);
      const map = await cache.legacySkipMap(b.id);
      if (map?.marks?.length && !d.cleanups.length) {
        const c = await api.createCleanup(b.id, { name: 'From this browser', origin: 'manual' });
        await api.saveCleanup(c.id, c.rev, map);
      }
      const pos = positions.get(b.id);
      if (pos) await api.patchDocument(b.id, { position: pos });
      await cache.removeLegacy(b.id);
      moved++;
    } catch (e) {
      toast(`Couldn’t move “${b.title || b.name}”: ${(e as Error).message}`, 5000);
      break;
    }
  }
  useLibrary.setState({ adding: null });
  await refreshLibrary();
  if (moved) toast(`Moved ${moved} book${moved === 1 ? '' : 's'} to the server`, 2500);
}
