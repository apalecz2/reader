/* What gets rendered: a file opened here, or the built-in sample. Cut into the same segments
 * with the same spoken words as the player's natural voice (KokoroVoice), so the player's
 * requests find the stored audio by key.
 *
 * The app's library isn't offered: this page runs on its own port, and so its own origin,
 * which can't see the app's IndexedDB. Clean-up marks aren't applied for the same reason.
 * Segment keys hash the spoken words, so they work the same with a reading plan applied. */
import { configurePdf, FLAG_SKIP, loadFile, loadText, sha256Hex, spokenForm, unitsPerWord, type Book } from '@reader/core';
import { segmentEnds, type VoiceSource } from '@reader/voice';
import { SAMPLE_TEXT } from './sample';
import { segmentKey } from './store';

configurePdf(async () => {
  const [lib, worker] = await Promise.all([import('pdfjs-dist'), import('pdfjs-dist/build/pdf.worker.min.mjs?url')]);
  lib.GlobalWorkerOptions.workerSrc = worker.default;
  return lib as any;
});

export interface Segment {
  s: number;
  e: number;
  /** Spoken words ('' = silent). */
  words: string[];
  key: string;
  /** Nothing to say (every word skipped or silent): never rendered. */
  silent: boolean;
}

export interface LoadedBook {
  id: string;
  title: string;
  book: Book;
  source: VoiceSource;
  segments: Segment[];
  /** Words that are read aloud (not skipped). */
  spokenWords: number;
}

function prepare(book: Book, id: string, title: string): LoadedBook {
  const flags = book.flags;
  const spoken = (k: number) => spokenForm(book.words[k]);
  const source: VoiceSource = { words: book.words, flags, lang: book.lang, unitsPerWord: unitsPerWord(book) };
  const ends = segmentEnds(book.words, flags);
  const segments: Segment[] = [];
  let s = 0, spokenWords = 0;
  for (const e of ends) {
    const words: string[] = [];
    for (let k = s; k <= e; k++) words.push(spoken(k));
    let silent = true;
    for (let k = s; k <= e; k++) if (!(flags[k] & FLAG_SKIP)) { spokenWords++; }
    if (words.some(Boolean)) silent = false;
    segments.push({ s, e, words, key: segmentKey(words), silent });
    s = e + 1;
  }
  return { id, title, book, source, segments, spokenWords };
}

export async function loadSample(): Promise<LoadedBook> {
  const book = await loadText(SAMPLE_TEXT, 'Welcome to Reader');
  return prepare(book, 'sample', 'Welcome to Reader (sample)');
}

export async function loadFromFile(file: File, onProgress?: (f: number) => void): Promise<LoadedBook> {
  const [book, id] = await Promise.all([loadFile(file, onProgress), sha256Hex(file)]);
  if (!book.words.length) throw new Error('No readable text was found in this file.');
  return prepare(book, id, book.title || file.name);
}
