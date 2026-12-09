/* Blocks (golden against prototypes/skip_marker/web/js/blocks.js), the skip map and
 * the reading plan. */
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import JSZip from 'jszip';
import { beforeAll, describe, expect, it } from 'vitest';
import * as core from '../src';
import type { HtmlBook, PdfBook } from '../src';
import { makeEpub } from './fixtures';

const w = window as any;

beforeAll(() => {
  w.JSZip = JSZip;
  if (!Blob.prototype.text) {
    Blob.prototype.text = function (this: Blob) {
      return new Promise<string>((res, rej) => { const r = new FileReader(); r.onload = () => res(r.result as string); r.onerror = () => rej(r.error); r.readAsText(this); });
    };
  }
  new Function(readFileSync(resolve(__dirname, '../../../prototypes/focal_voice/web/js/words.js'), 'utf8'))();
  new Function(readFileSync(resolve(__dirname, '../../../prototypes/skip_marker/web/js/blocks.js'), 'utf8'))();
});

/** A PDF-shaped book with synthetic boxes: running header, page number, two paragraphs, a superscript. */
function fakePdf(): PdfBook {
  const words: string[] = [], rects: number[][] = [], pages: { start: number; count: number }[] = [];
  const put = (text: string, x: number, y: number, h = 10) => {
    for (const t of text.split(' ')) { words.push(t); rects.push([x, y, x + t.length * 5, y + h]); x += t.length * 5 + 3; }
  };
  for (let p = 0; p < 5; p++) {
    const start = words.length;
    put('The Mill at Harrow Creek', 72, 760, 8);
    put('It was a long line of body text that reaches the right margin of the page here', 72, 700);
    put('and the paragraph continues on a second line with more words in it today', 72, 688);
    put('Short end.', 72, 676);
    words.push('3'); rects.push([130, 680, 134, 686]);
    put('A new paragraph begins after a gap and runs on for a little while longer', 72, 650);
    put(String(p + 1), 300, 30, 8);
    pages.push({ start, count: words.length - start });
  }
  return {
    kind: 'pdf', title: 'T', author: '', words, flags: new Uint8Array(words.length), toc: [], ...core.packRects(rects), pages,
    pdf: { numPages: 5, getPage: async () => ({ view: [0, 0, 612, 792], cleanup() {} }) } as any,
    pageOfWord: () => 0,
  };
}

describe('blocks', () => {
  it('EPUB blocks match the prototype', async () => {
    const book = (await core.loadFile(await makeEpub({ nav: true, ncx: true }))) as HtmlBook;
    const a = await core.buildBlocks(book, 'fp');
    const b = await w.Blocks.build(book, 'fp');
    expect(a).toEqual(JSON.parse(JSON.stringify(b)));
    expect(a.blocks.some((x) => x.kind === 'h')).toBe(true);
    for (const x of a.blocks) expect(x.text).toBe(book.words.slice(x.w0, x.w1).join(' '));
  });

  it('PDF blocks match the prototype', async () => {
    const book = fakePdf();
    const a = await core.buildBlocks(book, 'fp');
    // the prototype keeps an array of boxes per word
    const rects = Array.from({ length: book.words.length }, (_, i) => Array.from(core.wordRects(book, i)));
    const b = await w.Blocks.build({ ...book, rects }, 'fp');
    expect(a).toEqual(JSON.parse(JSON.stringify(b)));
    expect(a.blocks.find((x) => x.text === 'The Mill at Harrow Creek')?.repeats).toBe(5);
    expect(Object.keys(a.small).length).toBe(5);
  });
});

const book = { title: 't', kind: 'html', words: 'zero one two three four five six seven eight nine ten eleven'.split(' ') };
const P = (id: string, w0: number, w1: number, extra: Partial<core.MarkProposal> = {}): core.MarkProposal => ({ id, w0, w1, category: 'url', ...extra });

describe('skip map', () => {
  it('keeps decisions over later runs, undoes, re-anchors', () => {
    const m = new core.SkipMap(book, 'fp');
    m.addProposals([P('a', 1, 3), P('b', 5, 6, { category: 'abbreviation', say: 'FIVE' })], 'r1');
    expect(m.counts().pending).toBe(2);
    m.setStatus(['a'], 'accepted');
    m.addProposals([P('a', 1, 3, { status: 'rejected', source: 'other' })], 'r2');
    expect(m.get('a')!.status).toBe('accepted');
    expect(m.get('a')!.source).toBe('ai+other');
    // same range decided under another category: not proposed again
    expect(m.addProposals([P('c', 1, 2, { category: 'toc' })])).toBe(0);
    m.setSay('b', 'five');
    expect(m.get('b')!.status).toBe('accepted');
    m.addProposals([P('b', 5, 6, { category: 'abbreviation', say: 'FIVE!' })]);
    expect(m.get('b')!.say).toBe('five');
    m.undo();
    expect(m.get('b')!.say).toBe('FIVE');
    expect(m.get('b')!.status).toBe('pending');
    m.undo();
    expect(m.get('a')!.status).toBe('pending');

    const json = m.toJSON();
    const shifted = { ...book, words: ['new', 'words', ...book.words] };
    const m2 = new core.SkipMap(shifted, 'other');
    const res = m2.load(json);
    expect(res).toMatchObject({ sameBook: false, moved: 2, lost: 0 });
    expect([m2.get('a')!.w0, m2.get('a')!.w1]).toEqual([3, 5]);
    const gone = new core.SkipMap({ ...book, words: ['x', 'y'] }, 'z');
    expect(gone.load(json).lost).toBe(2);
    expect(gone.get('a')!.status).toBe('orphan');
  });

  it('finishRun drops pending marks the run did not keep', () => {
    const m = new core.SkipMap(book, 'fp');
    m.addProposals([P('a', 1, 2), P('b', 3, 4)], 'r');
    m.setStatus(['b'], 'accepted');
    m.finishRun('r', []);
    expect(m.get('a')).toBeUndefined();
    expect(m.get('b')).toBeDefined();
  });

  it('spoken(): skips win over overlapping replacements; word states', () => {
    const m = new core.SkipMap(book, 'fp');
    m.addProposals([P('s', 2, 4), P('r1', 3, 4, { category: 'abbreviation', say: 'x' }), P('r2', 6, 8, { category: 'numbering', say: 'Book 6' })]);
    m.setStatus(['s', 'r1', 'r2'], 'accepted');
    const sp = m.spoken();
    expect(Array.from(sp.skip)).toEqual([0, 0, 1, 1, 0, 0, 2, 2, 0, 0, 0, 0]);
    expect([...sp.say]).toEqual([[6, { w1: 8, text: 'Book 6' }]]);
    m.setStatus(['r2'], 'rejected');
    expect(m.wordInfo().state[6]).toBe(core.WORD_REJECTED);
    expect(m.covering(2)!.id).toBe('s');
  });
});

describe('reading plan', () => {
  it('sets FLAG_SKIP, speaks replacements in place', () => {
    const m = new core.SkipMap(book, 'fp');
    m.addManual(2, 4);
    m.addManual(6, 8, 'numbering', 'Book 6, §');
    const flags = new Uint8Array(book.words.length);
    flags[11] = core.FLAG_PARA_END;
    const plan = core.buildPlan({ words: book.words, flags }, m.spoken());
    expect(plan.skippedCount).toBe(2);
    expect(core.isSkipped(plan.flags, 2) && core.isSkipped(plan.flags, 3)).toBe(true);
    expect(plan.flags[11]).toBe(core.FLAG_PARA_END);
    expect([0, 2, 3, 6, 7, 8].map((k) => core.spokenAt(plan, k))).toEqual(['zero', '', '', 'Book 6,', '', 'eight']);
    expect(core.nextShown(plan.flags, 2)).toBe(4);
    expect(core.prevShown(plan.flags, 3)).toBe(1);
    expect(core.shownCount(plan.flags)).toBe(10);
    expect(core.buildPlan({ words: book.words, flags }).version).toBe('0');
    expect(plan.version).not.toBe('0');
  });

  it('RSVP timing skips planned words', () => {
    const flags = new Uint8Array(4);
    flags[1] = core.FLAG_SKIP;
    expect(core.delayFor({ words: ['a', 'b', 'c', 'd'], flags }, 1, { wpm: 300, smart: true, ramp: false }, 10)).toBe(0);
  });
});
