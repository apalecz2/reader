/* Opening a document in the workspace: its file from this device's cache or the server,
 * read here, resumed at the newest position (this device's or the server's). Also the
 * built-in sample, which is never stored. */
import { configurePdf, loadFile, loadText, type Book } from '@reader/core';
import { pause, savePosition } from '../player/player';
import { setBookState, toast, toastError, useReader } from '../state/reader';
import { api, why } from './api';
import { positions } from './db';
import { documentFile, flushPosition, refreshDoc, updateDoc } from './library';
import { SAMPLE_TEXT } from './sample';

// pdf.js (~1 MB with its worker) is only fetched when a PDF is opened
configurePdf(async () => {
  const [lib, worker] = await Promise.all([import('pdfjs-dist'), import('pdfjs-dist/build/pdf.worker.min.mjs?url')]);
  lib.GlobalWorkerOptions.workerSrc = worker.default;
  return lib as any;
});

export const SAMPLE_ID = 'sample';

function setBook(book: Book, id: string, start: number) {
  const prev = useReader.getState().book;
  if (prev && prev.kind === 'pdf' && prev !== book) { try { prev.pdf.destroy(); } catch { /* ignore */ } }
  setBookState(book, id, start < book.words.length ? start : 0);
  document.title = `${book.title || 'Untitled'} · Reader`;
  if (start > 0) toast('Resumed where you left off', 1600);
}

/** Leave the open document (back to the library): stop and save where we were. */
export function closeDocument() {
  pause();
  savePosition();
  flushPosition();
  document.title = 'Reader';
}

/** Open a document by id. Returns false when it couldn't be opened (a toast says why). */
export async function openDocument(id: string): Promise<boolean> {
  if (useReader.getState().bookId === id && useReader.getState().book) return true;
  closeDocument();
  if (id === SAMPLE_ID) {
    const book = await loadText(SAMPLE_TEXT, 'Welcome to Reader');
    book.author = 'Sample';
    setBook(book, SAMPLE_ID, positions.get(SAMPLE_ID)?.index ?? 0);
    return true;
  }
  // fresh from the server: the cached list may predate reading on another device (refreshDoc falls back to it offline)
  const meta = await refreshDoc(id);
  const name = meta?.name ?? 'book';
  useReader.setState({ loading: { text: `Opening “${meta?.title || name}”…`, fraction: 0 } });
  try {
    const blob = await documentFile(id);
    const file = blob instanceof File ? blob : new File([blob], name, { type: blob.type });
    const book = await loadFile(file, (f) => useReader.setState({ loading: { text: `Opening “${meta?.title || name}”…`, fraction: f } }));
    const pos = positions.newest(id, meta?.position);
    // read here while the server was away: let other devices resume there too
    if (pos && meta && pos.at > (meta.position?.at ?? -1)) void api.patchDocument(id, { position: pos }).then(updateDoc).catch(() => {});
    setBook(book, id, pos?.index ?? 0);
    return true;
  } catch (err) {
    toastError(`Couldn’t open this book: ${why(err, 'This file couldn’t be read. It may be damaged, or in a format Reader doesn’t support.')}`, 6000);
    return false;
  } finally {
    useReader.setState({ loading: null });
  }
}
