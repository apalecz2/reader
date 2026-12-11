/* The common Book shape every loader returns. Word indices are the identity of a
 * position in the book: RSVP, the page view, speech, skip maps and (later)
 * summaries all refer to words by index into `words`. */
import type JSZip from 'jszip';
import type { SizeRule } from './words';

export interface TocEntry {
  label: string;
  depth: number;
  wordIndex: number;
  /** EPUB: target section path and fragment (lets the page view browse to it). */
  path?: string;
  frag?: string;
  /** PDF page-list TOC: page index. */
  page?: number;
}

export interface HtmlSection {
  start: number;
  count: number;
  html: string;
  path: string;
  anchors: Record<string, number>;
  firstHeading: string;
  cssPaths: string[];
  sizeRules: SizeRule[];
  inlineCss: string;
  /** A long file is split into parts (loaders/html MAX_SECTION_WORDS): 0 or absent for the
   *  first, 1, 2… for the parts after it, which share its path, stylesheets and heading. */
  part?: number;
}

export interface BookBase {
  title: string;
  author: string;
  lang?: string;
  /** The reading stream. */
  words: string[];
  /** Per-word flag bits: FLAG_PARA_END, FLAG_SKIP, … */
  flags: Uint8Array;
  toc: TocEntry[];
  /** Cached average syllable units per word (speech pacing). */
  unitsPerWord?: number;
}

export interface HtmlBook extends BookBase {
  kind: 'html';
  sections: HtmlSection[];
  zip?: JSZip;
  coverPath?: string | null;
  /** EPUB: word index an internal link points at (-1 if unknown). */
  resolveHref?: (fromPath: string, href: string) => number;
}

/** Minimal surface of pdf.js's PDFDocumentProxy that the app uses. */
export interface PdfDocument {
  numPages: number;
  getPage(n: number): Promise<any>;
  getMetadata(): Promise<any>;
  getOutline(): Promise<any[] | null>;
  getDestination(id: string): Promise<any[] | null>;
  getPageIndex(ref: any): Promise<number>;
  destroy(): Promise<void> | void;
}

/** Word boxes, [x0, y0, x1, y1] in PDF user space, packed flat: word i's boxes are
 *  rects[rectStart[i] … rectStart[i + 1]), four numbers each (a word split across glyph
 *  runs or a line break has more than one). About 20 bytes a word, against ~100 for an
 *  array per word: a 300,000-word PDF keeps ~6 MB of boxes instead of ~30 MB. */
export interface WordBoxes {
  rects: Float32Array;
  rectStart: Uint32Array;
}

/** Pack per-word box lists into WordBoxes. */
export function packRects(list: ArrayLike<number>[]): WordBoxes {
  let total = 0;
  for (const r of list) total += r.length;
  const rects = new Float32Array(total);
  const rectStart = new Uint32Array(list.length + 1);
  let o = 0;
  for (let i = 0; i < list.length; i++) {
    const r = list[i];
    for (let j = 0; j < r.length; j++) rects[o++] = r[j];
    rectStart[i + 1] = o;
  }
  return { rects, rectStart };
}

/** Word i's boxes (a view, four numbers per box; empty when out of range). */
export function wordRects(b: WordBoxes, i: number): Float32Array {
  if (!(i >= 0 && i < b.rectStart.length - 1)) return b.rects.subarray(0, 0);
  return b.rects.subarray(b.rectStart[i], b.rectStart[i + 1]);
}

export interface PdfBook extends BookBase, WordBoxes {
  kind: 'pdf';
  pages: { start: number; count: number }[];
  pdf: PdfDocument;
  tocIsPages?: boolean;
  pageOfWord(i: number): number;
}

export type Book = HtmlBook | PdfBook;

export type Progress = (fraction: number) => void;

/** Section containing word i (html books), skipping empty sections that share a start. */
export function sectionOf(book: HtmlBook, i: number): number {
  const secs = book.sections;
  let lo = 0, hi = secs.length - 1;
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    if (secs[mid].start <= i) lo = mid; else hi = mid - 1;
  }
  while (lo < secs.length - 1 && secs[lo].count === 0 && secs[lo + 1].start <= i) lo++;
  return lo;
}

/** Section holding anchor `frag` of the file at `path` (its first part when the anchor is
 *  missing or not given; -1 when no section has that path). */
export function sectionOfAnchor(book: HtmlBook, path: string, frag?: string): number {
  const first = book.sections.findIndex((s) => s.path === path);
  if (first < 0 || !frag) return first;
  for (let k = first; k < book.sections.length && book.sections[k].path === path; k++) {
    if (book.sections[k].anchors[frag] !== undefined) return k;
  }
  return first;
}
