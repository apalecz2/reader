/* Loaders for HTML-backed books: shared section builder, plain text and single HTML files. */
import type { HtmlBook, HtmlSection, Progress, TocEntry } from '../book';
import { escapeHTML, extractSizeRules, prepareBody, processWords } from '../words';
import { cleanLabel, dirname, resolvePath, yieldUI } from './paths';

export interface RawSection { html: string; path?: string }

type HtmlBase = Partial<HtmlBook> & { title: string; author: string };

function firstHeading(body: Element): string {
  for (const t of ['h1', 'h2', 'h3']) {
    const h = body.getElementsByTagNameNS('*', t)[0];
    if (h && cleanLabel(h.textContent)) return cleanLabel(h.textContent).slice(0, 80);
  }
  return '';
}

/** Concatenate per-section results into one stream. */
export async function buildHtmlBook(base: HtmlBase, sectionsRaw: RawSection[], onProgress?: Progress): Promise<HtmlBook> {
  const words: string[] = [];
  const flagList: number[] = [];
  const sections: HtmlSection[] = [];
  for (let i = 0; i < sectionsRaw.length; i++) {
    const s = sectionsRaw[i];
    const body = prepareBody(s.html);
    const res = processWords(body, false);
    // stylesheets referenced from <head>: linked paths resolved later, inline parsed now
    const doc = body.ownerDocument;
    const cssPaths: string[] = [];
    const sizeRules = [];
    for (const l of Array.from(doc.getElementsByTagNameNS('*', 'link'))) {
      const href = l.getAttribute('href');
      if (href && /stylesheet/i.test(l.getAttribute('rel') || '')) cssPaths.push(resolvePath(dirname(s.path || ''), href));
    }
    let inlineCss = '';
    for (const st of Array.from(doc.getElementsByTagNameNS('*', 'style'))) {
      sizeRules.push(...extractSizeRules(st.textContent));
      inlineCss += st.textContent + '\n';
    }
    sections.push({
      start: words.length, count: res.words.length, html: s.html, path: s.path || '', anchors: res.anchors,
      firstHeading: firstHeading(body), cssPaths, sizeRules, inlineCss,
    });
    for (let j = 0; j < res.words.length; j++) { words.push(res.words[j]); flagList.push(res.flags[j]); }
    if (onProgress) onProgress((i + 1) / sectionsRaw.length);
    if (i % 4 === 3) await yieldUI();
  }
  return Object.assign(base, { kind: 'html' as const, words, flags: Uint8Array.from(flagList), sections, toc: base.toc || [] });
}

export function sectionToc(book: HtmlBook): TocEntry[] {
  return book.sections
    .map((s, i) => ({ label: s.firstHeading || `Section ${i + 1}`, depth: 0, wordIndex: s.start, count: s.count, path: s.path }))
    .filter((e) => e.count > 0)
    .map(({ label, depth, wordIndex, path }) => ({ label, depth, wordIndex, path }));
}

/* ------------------------------------------------------- Plain text */
const HEADING_RE = /^(chapter|part|book|prologue|epilogue|introduction|preface|foreword|afterword|appendix)\b[^\n]{0,70}$|^[IVXLCDM]{1,7}\.?$|^\d{1,3}\.?$/i;

export async function loadText(text: string, title: string, onProgress?: Progress): Promise<HtmlBook> {
  text = text.replace(/\r\n?/g, '\n');
  const hasBlankLines = /\n\s*\n/.test(text);
  const blocks = (hasBlankLines ? text.split(/\n\s*\n/) : text.split('\n'))
    .map((b) => b.replace(/\s*\n\s*/g, ' ').trim())
    .filter(Boolean);

  interface Sec { label: string; parts: string[]; words: number }
  const sections: Sec[] = [];
  let cur: Sec | null = null;
  let detected = false;
  const flush = () => { if (cur && cur.parts.length) sections.push(cur); };
  for (const b of blocks) {
    const isHeading = b.length < 80 && HEADING_RE.test(b);
    if (isHeading) {
      detected = true;
      flush();
      cur = { label: b, parts: [`<h2>${escapeHTML(b)}</h2>`], words: 0 };
      continue;
    }
    if (!cur) cur = { label: '', parts: [], words: 0 };
    cur.parts.push(`<p>${escapeHTML(b)}</p>`);
    cur.words += b.split(/\s+/).length;
    // keep the page view snappy when no chapters exist
    if (!detected && cur.words > 4000) { flush(); cur = null; }
  }
  flush();
  const raw = sections.map((s) => ({ html: `<html><body>${s.parts.join('\n')}</body></html>` }));
  const book = await buildHtmlBook({ title, author: '' }, raw, onProgress);
  book.toc = detected
    ? sections.map((s, i) => ({ label: s.label || 'Opening', depth: 0, wordIndex: book.sections[i].start }))
    : book.sections.map((s, i) => ({ label: `Part ${i + 1}`, depth: 0, wordIndex: s.start }));
  book.toc = book.toc.filter((_e, i) => book.sections[i].count > 0);
  return book;
}

export async function loadHtmlFile(text: string, title: string, onProgress?: Progress): Promise<HtmlBook> {
  const book = await buildHtmlBook({ title, author: '' }, [{ html: text }], onProgress);
  const body = prepareBody(text);
  const s = book.sections[0];
  const toc: TocEntry[] = [];
  for (const h of Array.from(body.querySelectorAll('h1,h2,h3'))) {
    const id = h.getAttribute('id');
    if (id && s.anchors[id] !== undefined) toc.push({ label: cleanLabel(h.textContent), depth: +h.localName[1] - 1, wordIndex: s.anchors[id], frag: id });
  }
  book.toc = toc.length ? toc : [{ label: title, depth: 0, wordIndex: 0 }];
  return book;
}
