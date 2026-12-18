/* The pure helpers lifted out of prototypes/focal_reader/js/app.js must behave the same. */
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import * as core from '../src';

// line endings normalized: a Windows checkout may give the prototype CRLF
const app = readFileSync(resolve(__dirname, '../../../prototypes/focal_reader/js/app.js'), 'utf8').replace(/\r\n/g, '\n');
/** Source of `function name(...) {...}` from the prototype (top-level functions are indented 2 spaces). */
function lift(name: string): string {
  const start = app.indexOf(`  function ${name}(`);
  const end = app.indexOf('\n  }\n', start);
  return app.slice(start, end + 4);
}
const consts = [
  "const HAS_SPEAKABLE = /[\\p{L}\\p{N}]/u;",
  "const URL_RE = /^(https?:\\/\\/|www\\.)\\S+$/i;",
  app.slice(app.indexOf('  const CJK ='), app.indexOf('\n', app.indexOf('  const CJK ='))),
].join('\n');
const proto = new Function(`${consts}\n${lift('pivotIndex')}\n${lift('unitsOf')}\n${lift('spokenForm')}\nreturn { pivotIndex, unitsOf, spokenForm };`)();

const SAMPLES = [
  'a', 'I', 'the', 'reading', 'comprehension', 'extraordinarily', '“Quoted,”', '(paren)', '—', '* * *', '1990',
  '3.14', 'https://example.com/x', 'www.site.org', 'gods∗', 'naïve', 'café', '東京', 'Привет', 'ελληνικά', 'table', 'make',
  'le', 'apple', '...', '', 'x-ray', "don't", '§12', 'Ünïcödé',
];

describe('reading helpers match the prototype', () => {
  it('pivotIndex', () => {
    for (const s of SAMPLES) expect(core.pivotIndex(s), s).toBe(proto.pivotIndex(s));
  });
  it('spokenForm and unitsOf', () => {
    for (const s of SAMPLES) {
      expect(core.spokenForm(s), s).toBe(proto.spokenForm(s));
      expect(core.unitsOf(core.spokenForm(s)), s).toBe(proto.unitsOf(proto.spokenForm(s)));
    }
  });
});

describe('timing and navigation', () => {
  const book = {
    words: ['One', 'two,', 'three.', 'Four', 'extraordinarily', 'long', 'words!', 'Next', 'para'],
    flags: Uint8Array.from([0, 0, 0, 0, 0, 0, 1, 0, 1]),
  };
  const s = { wpm: 300, smart: true, ramp: false };

  it('delayFor applies smart pauses', () => {
    expect(core.delayFor(book, 0, s, 10)).toBeCloseTo(200);
    expect(core.delayFor(book, 1, s, 10)).toBeCloseTo(300);       // clause
    expect(core.delayFor(book, 2, s, 10)).toBeCloseTo(420);       // sentence
    expect(core.delayFor(book, 6, s, 10)).toBeCloseTo(200 * 3);   // sentence + paragraph
    expect(core.delayFor(book, 4, s, 10)).toBeCloseTo(200 * (1 + Math.min(0.6, 7 * 0.06)));
    expect(core.delayFor(book, 0, { ...s, ramp: true }, 0)).toBeCloseTo(200 * 1.7);
  });

  it('sentence and paragraph navigation', () => {
    expect(core.nextSentence(book, 0)).toBe(3);
    expect(core.prevSentence(book, 4)).toBe(0);  // within 2 words of start → previous sentence
    expect(core.prevSentence(book, 6)).toBe(3);
    expect(core.nextParagraph(book, 2)).toBe(7);
    expect(core.prevParagraph(book, 8)).toBe(0);
    expect(core.nextParagraph(book, 8)).toBe(8); // clamps at the end
  });

  it('chapter navigation', () => {
    const sorted = core.sortToc([
      { label: 'B', depth: 0, wordIndex: 100 }, { label: 'A', depth: 0, wordIndex: 0 },
      { label: 'B1', depth: 1, wordIndex: 100 }, { label: 'C', depth: 0, wordIndex: 300 },
    ]);
    expect(sorted.map((t) => t.entry.label)).toEqual(['A', 'B', 'B1', 'C']);
    expect(core.chapterPosFor(sorted, 150)).toBe(2);
    expect(core.nextChapter(sorted, 150)).toBe(300);
    expect(core.nextChapter(sorted, 300)).toBe(-1);
    expect(core.prevChapter(sorted, 105)).toBe(0);   // just started B → back to A
    expect(core.prevChapter(sorted, 200)).toBe(100); // well into B → start of B
  });
});
