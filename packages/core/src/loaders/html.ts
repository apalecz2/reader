/* Loaders for HTML-backed books: shared section builder, plain text and single HTML files. */
import { sectionOfAnchor, type HtmlBook, type HtmlSection, type Progress, type TocEntry } from '../book';
import { escapeHTML, extractSizeRules, parseHTMLBody, prepareBody, processWords } from '../words';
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

/** Sections longer than this (words) are split into parts at block boundaries, so the page
 *  view renders a few thousand words at a time instead of a whole book-sized file (a book
 *  that is one long HTML file would otherwise put every word's <span> in the DOM at once). */
export const MAX_SECTION_WORDS = 2500;

const BLOCK_SPLIT = new Set([
  'address', 'article', 'aside', 'blockquote', 'div', 'dl', 'figure', 'footer', 'h1', 'h2', 'h3', 'h4', 'h5',
  'h6', 'header', 'hr', 'main', 'ol', 'p', 'pre', 'section', 'table', 'ul', 'details', 'nav', 'hgroup',
]);
/** Containers a split may go inside (their clones wrap each part, so CSS still matches). */
const SPLIT_INTO = new Set(['article', 'aside', 'blockquote', 'div', 'main', 'section', 'body']);

function countTokens(text: string | null): number {
  if (!text) return 0;
  const re = /\S+/g;
  let n = 0;
  while (re.exec(text)) n++;
  return n;
}

const tagOf = (n: Node) => (n.nodeType === 1 ? ((n as Element).localName || '').toLowerCase() : '');

/**
 * Cut a (raw, unsanitized) body into parts of about `max` words. A cut only falls before a
 * block element, where the word walker breaks anyway, so the parts' words joined are the
 * section's words. Each part is wrapped in shallow clones of the containers it sits in
 * (ids dropped after the first part, so anchors stay unique). Returns null if it can't cut.
 */
export function splitBody(body: Element, max: number): Element[] | null {
  const parts: Element[] = [];
  let clones: Element[] = [];
  let words = 0;
  const start = (path: Element[]) => {
    clones = [];
    for (const el of path) {
      const c = el.cloneNode(false) as Element;
      if (parts.length) { c.removeAttribute('id'); c.removeAttribute('name'); }
      if (clones.length) clones[clones.length - 1].appendChild(c);
      clones.push(c);
    }
    parts.push(clones[0]);
    words = 0;
  };
  const walk = (container: Element, path: Element[]) => {
    for (const child of Array.from(container.childNodes)) {
      const tag = tagOf(child);
      const n = countTokens(child.textContent);
      const canCut = BLOCK_SPLIT.has(tag);
      if (canCut && n > 0 && words > 0 && words + n > max) start(path);
      if (SPLIT_INTO.has(tag) && n > max) {
        // descend: the container's clone in this part, then its children one by one
        const c = (child as Element).cloneNode(false) as Element; // keeps its id: the container starts here
        clones[clones.length - 1].appendChild(c);
        clones.push(c);
        walk(child as Element, [...path, child as Element]);
        clones.pop();
        // later siblings go into this part's copy of `container`
        continue;
      }
      clones[clones.length - 1].appendChild(child.cloneNode(true));
      words += n;
    }
  };
  start([body]);
  walk(body, [body]);
  return parts.length > 1 ? parts : null;
}

function serialize(part: Element, src: Element): string {
  const doc = src.ownerDocument;
  const html = doc.documentElement.cloneNode(false) as Element;
  html.appendChild(part);
  const xml = (typeof XMLDocument !== 'undefined' && doc instanceof XMLDocument) || doc.contentType === 'application/xhtml+xml';
  return xml ? new XMLSerializer().serializeToString(html) : html.outerHTML;
}

interface Part { html: string; words: string[]; flags: number[]; anchors: Record<string, number> }

/** Split a long section into parts whose words, joined, are exactly the section's (else null). */
function splitSection(html: string, whole: { words: string[]; flags: number[] }): Part[] | null {
  const raw = parseHTMLBody(html);
  const pieces = splitBody(raw, MAX_SECTION_WORDS);
  if (!pieces) return null;
  const out: Part[] = [];
  let k = 0;
  for (const p of pieces) {
    const h = serialize(p, raw);
    const res = processWords(prepareBody(h), false);
    for (let j = 0; j < res.words.length; j++, k++) {
      if (res.words[j] !== whole.words[k] || res.flags[j] !== whole.flags[k]) return null;
    }
    out.push({ html: h, words: res.words, flags: res.flags, anchors: res.anchors }); // even with no words: images, anchors
  }
  return k === whole.words.length && out.length > 1 ? out : null;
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
    // stylesheets referenced from <head>: linked paths kept, inline kept as text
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
    const common = { path: s.path || '', cssPaths, sizeRules, inlineCss };
    const parts = res.words.length > MAX_SECTION_WORDS ? splitSection(s.html, res) : null;
    if (parts) {
      parts.forEach((p, k) => {
        sections.push({
          ...common, start: words.length, count: p.words.length, html: p.html, anchors: p.anchors,
          firstHeading: k ? '' : firstHeading(body), part: k,
        });
        for (let j = 0; j < p.words.length; j++) { words.push(p.words[j]); flagList.push(p.flags[j]); }
      });
    } else {
      sections.push({ ...common, start: words.length, count: res.words.length, html: s.html, anchors: res.anchors, firstHeading: firstHeading(body) });
      for (let j = 0; j < res.words.length; j++) { words.push(res.words[j]); flagList.push(res.flags[j]); }
    }
    if (onProgress) onProgress((i + 1) / sectionsRaw.length);
    if (i % 4 === 3 || parts) await yieldUI();
  }
  return Object.assign(base, { kind: 'html' as const, words, flags: Uint8Array.from(flagList), sections, toc: base.toc || [] });
}

/** The first part of each section as the loader read it (parts of a split section follow it). */
export const sourceSections = (book: HtmlBook): HtmlSection[] => book.sections.filter((s) => !s.part);

export function sectionToc(book: HtmlBook): TocEntry[] {
  return sourceSections(book)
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
  const firsts = sourceSections(book);
  book.toc = detected
    ? sections.map((s, i) => ({ label: s.label || 'Opening', depth: 0, wordIndex: firsts[i].start }))
    : firsts.map((s, i) => ({ label: `Part ${i + 1}`, depth: 0, wordIndex: s.start }));
  book.toc = book.toc.filter((_e, i) => firsts[i].count > 0);
  return book;
}

export async function loadHtmlFile(text: string, title: string, onProgress?: Progress): Promise<HtmlBook> {
  const book = await buildHtmlBook({ title, author: '' }, [{ html: text }], onProgress);
  const body = prepareBody(text);
  const toc: TocEntry[] = [];
  for (const h of Array.from(body.querySelectorAll('h1,h2,h3'))) {
    const id = h.getAttribute('id');
    const s = id ? book.sections[sectionOfAnchor(book, '', id)] : undefined;
    if (id && s && s.anchors[id] !== undefined) toc.push({ label: cleanLabel(h.textContent), depth: +h.localName[1] - 1, wordIndex: s.start + s.anchors[id], frag: id });
  }
  book.toc = toc.length ? toc : [{ label: title, depth: 0, wordIndex: 0 }];
  return book;
}
