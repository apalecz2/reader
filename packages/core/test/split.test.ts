/* Long sections are split into parts for the page view. The reading stream (words, flags,
 * anchors, TOC) must be exactly what one unsplit section gives. */
import { describe, expect, it } from 'vitest';
import * as core from '../src';
import type { HtmlBook } from '../src';

const para = (i: number) =>
  `<p id="p${i}" class="body">Paragraph ${i} has <b>T</b>he drop cap, a note<a href="#n1" epub:type="noteref">1</a> and—a dash. ` +
  'Lorem ipsum dolor sit amet, consectetur adipiscing elit, sed do eiusmod tempor incididunt ut labore et dolore magna aliqua.</p>';

/** One XHTML file with everything inside a wrapper div (as many converted books are). */
function longXhtml(paras: number): string {
  const body = Array.from({ length: paras }, (_, i) => (i % 40 === 0 ? `<h2 id="h${i}">Part ${i / 40 + 1}</h2>` : '') + para(i)).join('\n');
  return `<?xml version="1.0" encoding="utf-8"?>
<html xmlns="http://www.w3.org/1999/xhtml" xmlns:epub="http://www.idpf.org/2007/ops"><head><title>x</title><style>p { margin: 0 }</style></head>
<body class="book"><div id="wrap" class="chapter"><section id="inner">${body}</section><p id="last">The end.</p></div></body></html>`;
}

function joined(book: HtmlBook) {
  const anchors: Record<string, number> = {};
  for (const s of book.sections) for (const [k, v] of Object.entries(s.anchors)) if (!(k in anchors)) anchors[k] = s.start + v;
  return anchors;
}

describe('splitting long sections', () => {
  it('keeps the word stream, flags and anchors of the whole section', async () => {
    const html = longXhtml(400);
    const whole = core.processWords(core.prepareBody(html), false);
    expect(whole.words.length).toBeGreaterThan(core.MAX_SECTION_WORDS * 3);

    const book = await core.buildHtmlBook({ title: 't', author: '' }, [{ html, path: 'a.xhtml' }]);
    expect(book.sections.length).toBeGreaterThan(3);
    expect(book.words).toEqual(whole.words);
    expect(Array.from(book.flags)).toEqual(whole.flags);
    expect(joined(book)).toEqual({ ...whole.anchors });

    // contiguous parts of bounded size, the first carrying the heading
    let at = 0;
    book.sections.forEach((s, k) => {
      expect(s.start).toBe(at);
      expect(s.part ?? 0).toBe(k);
      expect(s.count).toBeLessThanOrEqual(core.MAX_SECTION_WORDS + 200);
      at += s.count;
    });
    expect(book.sections[0].firstHeading).toBe('Part 1');
    expect(book.sections.slice(1).every((s) => s.firstHeading === '')).toBe(true);

    // each part renders (with styles kept) to exactly its own words, and keeps its wrappers
    for (const s of book.sections) {
      const body = core.prepareBody(s.html, true);
      expect(core.processWords(body, true).words.length).toBe(s.count);
      expect(body.getAttribute('class')).toBe('book');
      expect(body.querySelector('div.chapter')).not.toBeNull();
    }
    // a wrapper's id stays only in the part where it starts
    expect(book.sections.filter((s) => s.html.includes('id="wrap"')).length).toBe(1);
  });

  it('finds anchors in later parts', async () => {
    const html = longXhtml(400);
    const book = await core.buildHtmlBook({ title: 't', author: '' }, [{ html, path: 'a.xhtml' }]);
    const whole = core.processWords(core.prepareBody(html), false);
    const si = core.sectionOfAnchor(book, 'a.xhtml', 'p300');
    expect(si).toBeGreaterThan(0);
    expect(book.sections[si].start + book.sections[si].anchors.p300).toBe(whole.anchors.p300);
    expect(core.sectionOfAnchor(book, 'a.xhtml')).toBe(0);
    expect(core.sectionOfAnchor(book, 'missing.xhtml', 'p1')).toBe(-1);
  });

  it('leaves short sections alone', async () => {
    const html = longXhtml(10);
    const book = await core.buildHtmlBook({ title: 't', author: '' }, [{ html, path: 'a.xhtml' }]);
    expect(book.sections.length).toBe(1);
    expect(book.sections[0].html).toBe(html);
  });

  it('splits a long plain-text chapter and keeps its TOC', async () => {
    const text = 'Chapter 1\n\n' + Array.from({ length: 600 }, (_, i) => `Line ${i} of the first chapter goes on for a while here.`).join('\n\n') +
      '\n\nChapter 2\n\nShort second chapter.';
    const book = await core.loadText(text, 'T');
    expect(book.sections.length).toBeGreaterThan(2);
    expect(book.toc.map((t) => t.label)).toEqual(['Chapter 1', 'Chapter 2']);
    expect(book.words[book.toc[1].wordIndex]).toBe('Chapter');
    expect(book.words[book.toc[1].wordIndex + 1]).toBe('2');
    expect(core.sectionToc(book).length).toBe(2);
  });

  it('splits a long single HTML file and keeps heading anchors in the TOC', async () => {
    const paras = Array.from({ length: 300 }, (_, i) => (i % 100 === 0 ? `<h2 id="s${i}">Section ${i}</h2>` : '') + `<p>Words ${i} ${'more '.repeat(20)}</p>`).join('');
    const book = await core.loadHtmlFile(`<!doctype html><html><body><article>${paras}</article></body></html>`, 'big');
    expect(book.sections.length).toBeGreaterThan(2);
    expect(book.toc.map((t) => t.label)).toEqual(['Section 0', 'Section 100', 'Section 200']);
    for (const t of book.toc) expect(book.words[t.wordIndex]).toBe('Section');
  });
});

describe('splitting keeps everything on the page', () => {
  it('keeps word-less blocks (images) in some part', async () => {
    const paras = Array.from({ length: 200 }, (_, i) => `<p>Words ${i} ${'more '.repeat(30)}</p>`).join('');
    const html = `<html><body><div>${paras}<figure><img src="a.png"/></figure><figure><img src="b.png"/></figure></div></body></html>`;
    const book = await core.buildHtmlBook({ title: 't', author: '' }, [{ html }]);
    expect(book.sections.length).toBeGreaterThan(1);
    const all = book.sections.map((s) => s.html).join('');
    expect(all).toContain('a.png');
    expect(all).toContain('b.png');
  });
});
