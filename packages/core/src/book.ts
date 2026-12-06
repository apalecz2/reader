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

export interface PdfBook extends BookBase {
  kind: 'pdf';
  pages: { start: number; count: number }[];
  /** Per word: one or more [x0, y0, x1, y1] boxes in PDF user space, flattened. */
  rects: number[][];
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
