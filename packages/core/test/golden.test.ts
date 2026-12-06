/* Golden tests: the TypeScript port must produce exactly what the prototype
 * produces. The prototype scripts (prototypes/focal_voice/web/js) are loaded into
 * the same jsdom window and run on the same inputs. */
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import JSZip from 'jszip';
import { beforeAll, describe, expect, it } from 'vitest';
import * as core from '../src';
import type { Book, HtmlBook } from '../src';
import { CHAPTER_1, CHAPTER_2, HTML_FILE, NOTES, PLAIN_TEXT, makeEpub } from './fixtures';

const PROTO = resolve(__dirname, '../../../prototypes/focal_voice/web/js');
const w = window as any;

beforeAll(() => {
  w.JSZip = JSZip;
  // jsdom's Blob has no text(); browsers do
  if (!Blob.prototype.text) {
    Blob.prototype.text = function (this: Blob) {
      return new Promise<string>((res, rej) => {
        const r = new FileReader();
        r.onload = () => res(r.result as string);
        r.onerror = () => rej(r.error);
        r.readAsText(this);
      });
    };
  }
  for (const f of ['words.js', 'loaders.js', 'sample.js']) {
    new Function(readFileSync(resolve(PROTO, f), 'utf8'))();
  }
});

/** The parts of a book that define positions: must match exactly. */
function shape(b: Book) {
  const base = {
    kind: b.kind, title: b.title, author: b.author,
    words: b.words, flags: Array.from(b.flags),
    toc: b.toc.map((t) => ({ label: t.label, depth: t.depth, wordIndex: t.wordIndex })),
  };
  if (b.kind === 'html') {
    return {
      ...base, coverPath: b.coverPath ?? null, lang: b.lang ?? undefined,
      sections: b.sections.map((s) => ({ start: s.start, count: s.count, path: s.path, anchors: { ...s.anchors }, firstHeading: s.firstHeading, cssPaths: s.cssPaths })),
    };
  }
  return base;
}

function protoShape(b: any) {
  return shape({ ...b, coverPath: b.coverPath ?? null, lang: b.lang || undefined });
}

describe('word walker', () => {
  for (const [name, html] of Object.entries({ CHAPTER_1, CHAPTER_2, NOTES, HTML_FILE })) {
    it(`extracts identical words, flags and anchors: ${name}`, () => {
      const a = core.processWords(core.prepareBody(html), false);
      const b = w.Words.processWords(w.Words.prepareBody(html), false);
      expect(a.words).toEqual(b.words);
      expect(a.flags).toEqual(b.flags);
      expect({ ...a.anchors }).toEqual({ ...b.anchors });
      expect(a.words.length).toBeGreaterThan(0);
    });

    it(`wraps identically for the page view: ${name}`, () => {
      const ra = core.prepareBody(html, true);
      const rb = w.Words.prepareBody(html, true);
      const a = core.processWords(ra, true);
      const b = w.Words.processWords(rb, true);
      expect(ra.innerHTML).toEqual(rb.innerHTML);
      // page-view spans line up with the extraction pass
      const plain = core.processWords(core.prepareBody(html), false);
      expect(a.spans!.length).toEqual(plain.words.length);
      expect(a.spans!.map((s) => s.map((x) => x.textContent).join(''))).toEqual(b.spans.map((s: HTMLElement[]) => s.map((x) => x.textContent).join('')));
    });
  }

  it('tokenizes dashes the same way', () => {
    const t = 'this—that and – spaced, a—b—c';
    expect(core.tokenize(t)).toEqual(w.Words.tokenize(t));
  });

  it('drops footnote markers and glues drop caps', () => {
    const { words } = core.processWords(core.prepareBody(CHAPTER_1), false);
    expect(words).toContain('The');
    expect(words).not.toContain('1');
    expect(words).toContain('claim.');
    expect(words).toContain('softhyphen');
  });
});

describe('loaders', () => {
  it('plain text', async () => {
    const a = await core.loadText(PLAIN_TEXT, 'Plain');
    const b = await w.Loaders.loadText(PLAIN_TEXT, 'Plain');
    expect(shape(a)).toEqual(protoShape(b));
  });

  it('the prototype sample text', async () => {
    const a = await core.loadText(w.SAMPLE_TEXT, 'Sample');
    const b = await w.Loaders.loadText(w.SAMPLE_TEXT, 'Sample');
    expect(shape(a)).toEqual(protoShape(b));
    expect(a.words.length).toBeGreaterThan(200);
  });

  it('single HTML file', async () => {
    const f = new File([HTML_FILE], 'page.html', { type: 'text/html' });
    const a = await core.loadFile(f);
    const b = await w.Loaders.loadFile(f);
    expect(shape(a)).toEqual(protoShape(b));
  });

  for (const opts of [{ nav: true, ncx: true }, { nav: false, ncx: true }, { nav: false, ncx: false }]) {
    it(`EPUB (nav=${opts.nav}, ncx=${opts.ncx})`, async () => {
      const file = await makeEpub(opts);
      const a = (await core.loadFile(file)) as HtmlBook;
      const b = await w.Loaders.loadFile(file);
      expect(shape(a)).toEqual(protoShape(b));
      expect(a.toc.length).toBeGreaterThan(1);
      // internal links resolve to the same word
      for (const href of ['ch1.xhtml#para3', 'ch2.xhtml', 'notes.xhtml#n2', 'missing.xhtml']) {
        expect(a.resolveHref!('OEBPS/text/ch1.xhtml', href)).toEqual(b.resolveHref('OEBPS/text/ch1.xhtml', href));
      }
    });
  }
});

describe('PDF word extraction', () => {
  // The prototype keeps extractPdfWords private: lift its source out of loaders.js.
  const src = readFileSync(resolve(PROTO, 'loaders.js'), 'utf8');
  const body = src.slice(src.indexOf('function extractPdfWords'), src.indexOf('/* ---------------------------------------------------------- entry'));
  const protoExtract = new Function(`${body}; return extractPdfWords;`)();

  // Deterministic stand-in for canvas text measurement.
  const measure = () => ({ font: '', measureText: (s: string) => ({ width: [...s].reduce((a, c) => a + (c === ' ' ? 3 : /[il.,]/.test(c) ? 2 : 5), 0) }) });
  const item = (str: string, x: number, y: number, width: number, extra: object = {}) =>
    ({ str, transform: [10, 0, 0, 10, x, y], width, fontName: 'f1', ...extra });
  const tc = {
    styles: { f1: { fontFamily: 'serif' } },
    items: [
      item('The quick brown', 72, 700, 80),
      item('fox', 153, 700, 15),            // tight gap: same word? no, gap > threshold
      item('jum', 172, 700, 15),
      item('ps over the lazy dog, then hyphen-', 187.5, 700, 160, { hasEOL: true }),
      item('ated words continue', 72, 686, 90),
      item('', 0, 0, 0, { hasEOL: true }),
      { transform: [1, 0, 0, 1, 0, 0], fontName: 'f1' }, // marked content
      item('Next   line  with   spaces ', 72, 672, 120),
      item('Soft­', 72, 658, 25, { hasEOL: true }),
      item('ware split', 72, 644, 45),
      item('Big', 72, 600, 30, { transform: [24, 0, 0, 24, 72, 600] }),
    ],
  };

  it('matches the prototype on words, flags and boxes', () => {
    const a = { words: [] as string[], flags: [] as number[], rects: [] as number[][] };
    const b = { words: [] as string[], flags: [] as number[], rects: [] as number[][] };
    core.extractPdfWords(tc as any, measure(), a.words, a.flags, a.rects);
    protoExtract(tc, measure(), b.words, b.flags, b.rects);
    expect(a).toEqual(b);
    expect(a.words).toContain('jumps');
    expect(a.words).toContain('hyphenated');
    expect(a.words).toContain('Software');
  });
});
