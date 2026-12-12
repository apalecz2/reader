/* PDF loader (text layer only; scanned PDFs have no words). pdf.js is injected with
 * configurePdf() so the host decides how its worker is loaded. */
import { wordRects, type PdfBook, type PdfDocument, type Progress, type TocEntry } from '../book';
import { cleanLabel, yieldUI } from './paths';

export interface PdfjsLike {
  getDocument(src: { data: Uint8Array }): { promise: Promise<PdfDocument> };
}

let pdfjs: PdfjsLike | (() => Promise<PdfjsLike>) | null = null;
/** Provide the pdf.js module (with GlobalWorkerOptions already set by the host), or an
 *  async loader for it so the library is only fetched when a PDF is opened. */
export function configurePdf(lib: PdfjsLike | (() => Promise<PdfjsLike>)): void { pdfjs = lib; }

/** Text width measurer: a 2D canvas context, or anything with the same two members. */
export interface Measure { font: string; measureText(s: string): { width: number } }

function defaultMeasure(): Measure {
  if (typeof OffscreenCanvas !== 'undefined') {
    const ctx = new OffscreenCanvas(1, 1).getContext('2d');
    if (ctx) return ctx as unknown as Measure;
  }
  const ctx = document.createElement('canvas').getContext('2d');
  if (!ctx) throw new Error('Canvas 2D is unavailable');
  return ctx;
}

export async function loadPdf(file: Blob & { name: string }, onProgress?: Progress): Promise<PdfBook> {
  if (!pdfjs) throw new Error('PDF support is not configured (call configurePdf).');
  if (typeof pdfjs === 'function') pdfjs = await pdfjs();
  const data = new Uint8Array(await file.arrayBuffer());
  const pdf = await pdfjs.getDocument({ data }).promise;
  let title = file.name.replace(/\.pdf$/i, '');
  let author = '';
  try {
    const meta = await pdf.getMetadata();
    if (meta && meta.info) {
      if (cleanLabel(meta.info.Title)) title = cleanLabel(meta.info.Title);
      author = cleanLabel(meta.info.Author);
    }
  } catch { /* no metadata */ }

  const measure = defaultMeasure();
  const words: string[] = [];
  const flags: number[] = [];
  // boxes go straight into one flat list (an array per word costs ~5× the memory)
  const flat: number[] = [];
  const offs: number[] = [0];
  const pages: { start: number; count: number }[] = [];

  for (let p = 1; p <= pdf.numPages; p++) {
    const page = await pdf.getPage(p);
    const tc = await page.getTextContent();
    const start = words.length;
    const pageRects: number[][] = [];
    extractPdfWords(tc, measure, words, flags, pageRects);
    for (const r of pageRects) { for (const v of r) flat.push(v); offs.push(flat.length); }
    pages.push({ start, count: words.length - start });
    page.cleanup();
    onProgress?.(0.95 * p / pdf.numPages);
    if (p % 5 === 0) await yieldUI();
  }

  const book: PdfBook = {
    kind: 'pdf', title, author, words, flags: Uint8Array.from(flags),
    rects: Float32Array.from(flat), rectStart: Uint32Array.from(offs), pages, pdf, toc: [],
    pageOfWord: (i: number) => pageOfWordIn(pages, i),
  };

  try {
    const outline = await pdf.getOutline();
    if (outline && outline.length) book.toc = await flattenOutline(pdf, book, outline, 0);
  } catch (e) { console.warn('Outline failed', e); }
  if (!book.toc.length) {
    book.toc = pages.map((pg, i) => ({ label: `Page ${i + 1}`, depth: 0, wordIndex: pg.start, page: i }))
      .filter((_e, i) => pages[i].count > 0);
    book.tocIsPages = true;
  }
  onProgress?.(1);
  return book;
}

/** The page word i is on. Empty pages (images) share the next page's start, so the page with the
 *  word wins; a PDF with no words at all (scanned) is on its first page, not its last. */
export function pageOfWordIn(pages: { start: number; count: number }[], i: number): number {
  let lo = 0, hi = pages.length - 1;
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    if (pages[mid].start <= i) lo = mid; else hi = mid - 1;
  }
  while (lo > 0 && pages[lo].count === 0) lo--;
  return lo;
}

async function flattenOutline(pdf: PdfDocument, book: PdfBook, items: any[], depth: number): Promise<TocEntry[]> {
  const out: TocEntry[] = [];
  for (const it of items) {
    try {
      let dest = it.dest;
      if (typeof dest === 'string') dest = await pdf.getDestination(dest);
      if (Array.isArray(dest) && dest.length) {
        const ref = dest[0];
        const pageIndex = typeof ref === 'object' && ref !== null ? await pdf.getPageIndex(ref) : +ref;
        const pg = book.pages[pageIndex];
        if (pg) {
          let wi = pg.start;
          // XYZ destinations carry a top coordinate: start at first word below it
          if (dest[1] && dest[1].name === 'XYZ' && typeof dest[3] === 'number') {
            for (let k = pg.start; k < pg.start + pg.count; k++) {
              const r = wordRects(book, k);
              if (r.length && r[1] <= dest[3]) { wi = k; break; } // word's bottom is below the target top
            }
          }
          if (pg.count === 0) { // empty page (e.g. image): next page with words
            let n = pageIndex;
            while (n < book.pages.length - 1 && book.pages[n].count === 0) n++;
            wi = book.pages[n].start;
          }
          out.push({ label: cleanLabel(it.title), depth, wordIndex: Math.min(wi, book.words.length - 1), page: pageIndex });
        }
      }
    } catch { /* unresolved destination; skip */ }
    if (it.items && it.items.length) out.push(...(await flattenOutline(pdf, book, it.items, depth + 1)));
  }
  return out;
}

interface TextItem { str?: string; transform: number[]; width?: number; hasEOL?: boolean; fontName: string }
interface TextContent { items: TextItem[]; styles: Record<string, { fontFamily?: string }> }

/** Turn pdf.js text items into words + bounding boxes (PDF user space). */
export function extractPdfWords(tc: TextContent, measure: Measure, words: string[], flags: number[], rects: number[][]): void {
  let prev: { x1: number; y: number; fh: number; eol: boolean; lastWasWord: boolean } | null = null;
  for (const item of tc.items) {
    const str = item.str;
    if (str === undefined) continue; // marked-content
    const [, , c, d, e, f] = item.transform;
    const fh = Math.hypot(c, d) || Math.hypot(item.transform[0], item.transform[1]) || 10;
    const width = item.width || 0;
    if (!str.length) {
      if (item.hasEOL && prev) prev.eol = true;
      continue;
    }
    const style = tc.styles[item.fontName] || {};
    measure.font = `100px ${style.fontFamily || 'sans-serif'}`;
    const total = measure.measureText(str).width || 1;
    const xAt = (i: number) => e + width * (measure.measureText(str.slice(0, i)).width / total);

    const re = /(\s+)|(\S+)/g;
    let m: RegExpExecArray | null;
    let first = true;
    let lastWasWord = false;
    while ((m = re.exec(str))) {
      if (m[1]) { lastWasWord = false; first = false; continue; }
      const tok = m[2];
      const x0 = xAt(m.index);
      const x1 = xAt(m.index + tok.length);
      const rect = [x0, f - fh * 0.25, x1, f + fh * 0.85];
      let merged = false;
      if (first && prev && prev.lastWasWord && words.length) {
        const sameLine = Math.abs(prev.y - f) < prev.fh * 0.5;
        const gap = x0 - prev.x1;
        const lastWord = words[words.length - 1];
        if (sameLine && !prev.eol && gap < Math.max(fh, prev.fh) * 0.18 && gap > -fh) {
          words[words.length - 1] = lastWord + tok; // split glyph runs of one word
          merged = true;
        } else if ((prev.eol || !sameLine) && /[-­]$/.test(lastWord) && /^[a-z]/.test(tok)) {
          words[words.length - 1] = lastWord.replace(/[-­]$/, '') + tok; // de-hyphenate line break
          merged = true;
        }
        if (merged) rects[rects.length - 1].push(...rect);
      }
      if (!merged) {
        words.push(tok);
        flags.push(0);
        rects.push(rect);
      }
      first = false;
      lastWasWord = true;
    }
    // pdf.js item width covers the whole string; use real end for gap checks
    prev = { x1: e + width, y: f, fh, eol: !!item.hasEOL, lastWasWord: lastWasWord && !/\s$/.test(str) };
  }
}
