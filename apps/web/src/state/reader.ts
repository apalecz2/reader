/* The shared reading position and book. Every panel (focal reader, original page,
 * chapters, and later summary and clean-up review) reads from this one store, so
 * they always agree on where the reader is. */
import { create } from 'zustand';
import { chapterPosFor, sortToc, type Book, type TocEntry } from '@reader/core';
import { notify } from './notify';

export interface ReaderState {
  book: Book | null;
  /** The open document's id ('sample' for the built-in sample). */
  bookId: string | null;
  index: number;
  playing: boolean;
  tocSorted: { entry: TocEntry; i: number }[];
  /** Position in tocSorted of the current chapter (-1 before the first). */
  chapterPos: number;
  /** Bumped when the reader jumps (user navigation), so views re-center instead of smooth-following. */
  jumpSeq: number;
  loading: { text: string; fraction: number } | null;
}

export const useReader = create<ReaderState>(() => ({
  book: null,
  bookId: null,
  index: 0,
  playing: false,
  tocSorted: [],
  chapterPos: -1,
  jumpSeq: 0,
  loading: null,
}));

export function setBookState(book: Book | null, bookId: string | null, index: number) {
  const tocSorted = book ? sortToc(book.toc) : [];
  useReader.setState({
    book, bookId, index, playing: false, tocSorted,
    chapterPos: chapterPosFor(tocSorted, index), jumpSeq: useReader.getState().jumpSeq + 1,
  });
}

/** Move the position (called on every word while playing: keep it cheap). */
export function setIndexState(index: number, jump = false) {
  const s = useReader.getState();
  const chapterPos = chapterPosFor(s.tocSorted, index);
  useReader.setState(jump ? { index, chapterPos, jumpSeq: s.jumpSeq + 1 } : { index, chapterPos });
}

/** A notification (see state/notify.ts). */
export function toast(text: string, ms = 1200) {
  notify({ text, ms });
}

/** A problem: stands out, and stays in the notification list. */
export function toastError(text: string, ms?: number) {
  notify({ text, ms, error: true });
}
