/* Opening books: from a file, from the library, or the built-in sample. */
import { configurePdf, loadFile, loadText, sha256Hex, type Book } from '@reader/core';
import type { BookMeta } from '@reader/shared';
import { pause, savePosition } from '../player/player';
import { setBookState, toast, useReader } from '../state/reader';
import { library, positions } from './db';
import { makeCover } from './covers';
import { SAMPLE_TEXT } from './sample';
import { deleteBookSpeech } from '../voice/savedSpeech';

// pdf.js (~1 MB with its worker) is only fetched when a PDF is opened
configurePdf(async () => {
  const [lib, worker] = await Promise.all([import('pdfjs-dist'), import('pdfjs-dist/build/pdf.worker.min.mjs?url')]);
  lib.GlobalWorkerOptions.workerSrc = worker.default;
  return lib as any;
});

type LibraryListener = () => void;
const listeners = new Set<LibraryListener>();
/** Library contents changed (book added, removed, progress saved on close). */
export function onLibraryChange(fn: LibraryListener): () => void { listeners.add(fn); return () => listeners.delete(fn); }
const emit = () => { for (const fn of listeners) fn(); };

function kindOf(file: File, book: Book): BookMeta['kind'] {
  if (book.kind === 'pdf') return 'pdf';
  if (/\.epub$/i.test(file.name)) return 'epub';
  if (/\.(x?html?)$/i.test(file.name)) return 'html';
  return 'text';
}

function setBook(book: Book, id: string) {
  const prev = useReader.getState().book;
  if (prev && prev.kind === 'pdf' && prev !== book) { try { prev.pdf.destroy(); } catch { /* ignore */ } }
  const saved = positions.get(id);
  const start = saved && saved.index < book.words.length ? saved.index : 0;
  setBookState(book, id, start);
  document.title = `${book.title || 'Untitled'} · Reader`;
  if (start > 0) toast('Resumed where you left off', 1600);
}

export async function openFile(file: File): Promise<boolean> {
  pause();
  savePosition();
  useReader.setState({ loading: { text: `Reading “${file.name}”…`, fraction: 0 } });
  try {
    const [book, id] = await Promise.all([
      loadFile(file, (f) => useReader.setState({ loading: { text: `Reading “${file.name}”…`, fraction: f } })),
      sha256Hex(file),
    ]);
    if (!book.words.length) throw new Error('No readable text was found in this file. (Scanned PDFs without a text layer are not supported.)');
    setBook(book, id);
    void remember(file, book, id);
    return true;
  } catch (err) {
    console.error(err);
    toast('Could not open file: ' + ((err as Error)?.message || err), 5000);
    return false;
  } finally {
    useReader.setState({ loading: null });
  }
}

export async function openSample(): Promise<void> {
  pause();
  savePosition();
  const book = await loadText(SAMPLE_TEXT, 'Welcome to Reader');
  book.author = 'Sample';
  setBook(book, 'sample');
}

/** Save the file + metadata so the book can be reopened from the library. */
async function remember(file: File, book: Book, id: string) {
  try {
    const prev = await library.get(id);
    const now = Date.now();
    const meta: BookMeta = {
      ...(prev ?? { cover: null, stored: false, finishedAt: null, localOnly: false, addedAt: now }),
      id,
      name: file.name,
      size: file.size,
      kind: kindOf(file, book),
      title: book.title || file.name,
      author: book.author || '',
      words: book.words.length,
      toc: book.kind === 'pdf' && book.tocIsPages ? [] : book.toc.slice(0, 500).map((t) => ({ l: t.label, w: t.wordIndex })),
      lastOpened: now,
    };
    if (!prev || !prev.stored) {
      try {
        await library.putFile(id, file);
        meta.stored = true;
        library.persist();
      } catch (err) {
        console.warn('Could not store book file', err);
        meta.stored = false;
        toast('Couldn’t keep a copy in your library (browser storage may be full). You can still read it now.', 4500);
      }
    }
    if (!prev || !prev.cover) meta.cover = await makeCover(book);
    await library.put(meta);
    emit();
  } catch (err) {
    console.warn('Library unavailable', err);
  }
}

/** Reopen a stored book. Returns false when no copy was kept (the user must pick the file again). */
export async function openFromLibrary(id: string): Promise<boolean> {
  if (useReader.getState().bookId === id) return true;
  const meta = await library.get(id).catch(() => undefined);
  const blob = meta?.stored ? await library.getFile(id).catch(() => undefined) : undefined;
  if (!meta || !blob) {
    toast(`Choose “${meta ? meta.name : 'the file'}” again to keep reading — no copy was saved.`, 4000);
    return false;
  }
  const file = blob instanceof File ? blob : new File([blob], meta.name, { type: blob.type });
  return openFile(file);
}

export async function removeBook(id: string): Promise<void> {
  await library.remove(id).catch((e) => console.warn(e));
  await deleteBookSpeech(id);
  if (useReader.getState().bookId === id) useReader.setState({ bookId: null });
  emit();
}

export { emit as libraryChanged };
