/* "Read aloud in full": number words, the full rules, the relaxed guard, and the prompts. */
import { describe, expect, it } from 'vitest';
import {
  allowedCategories, checkSay, CLEAN_PRESETS, DEFAULT_ON, Doc, estimateCost, isFullSpoken, presetOf, resolve, rules,
  shape, systemPrompt, type DocJSON,
} from '../src';
import { cardinal, decadeWords, fullSay, numberWords, ordinal, yearWords } from '../src/fullSpoken';
import { Invalid } from '../src/validate';

function docOf(...texts: string[]): Doc {
  let w = 0;
  const blocks = texts.map((text, i) => {
    const n = text.split(/\s+/).filter(Boolean).length;
    const b = { id: i + 1, w0: w, w1: w + n, text, kind: 'p', page: null, y: null, y2: null, size: null, repeats: 1 };
    w += n;
    return b;
  });
  return Doc.fromJSON({ version: 1, kind: 'epub', title: 'T', fingerprint: 'f', nWords: w, pages: 1, blocks } as DocJSON);
}

const FULL = { categories: CLEAN_PRESETS.spoken.categories };
const TRIM = { categories: CLEAN_PRESETS.trim.categories };
const says = (text: string, prefs = FULL) => {
  const doc = docOf(text);
  return rules.run(doc, prefs).filter((p) => p.say !== null).map((p) => [doc.textOf(p.w0, p.w1), p.say, p.category]);
};

describe('numbers in words', () => {
  it('cardinals, ordinals, decimals, years, decades', () => {
    expect(cardinal(0)).toBe('zero');
    expect(cardinal(42)).toBe('forty-two');
    expect(cardinal(105)).toBe('one hundred and five');
    expect(cardinal(1234)).toBe('one thousand two hundred and thirty-four');
    expect(cardinal(2_000_005)).toBe('two million and five');
    expect(ordinal(1)).toBe('first');
    expect(ordinal(12)).toBe('twelfth');
    expect(ordinal(21)).toBe('twenty-first');
    expect(ordinal(40)).toBe('fortieth');
    expect(numberWords('1,250.75')).toBe('one thousand two hundred and fifty point seven five');
    expect(numberWords('12a')).toBeNull();
    expect(yearWords(1066)).toBe('ten sixty-six');
    expect(yearWords(1905)).toBe('nineteen oh five');
    expect(yearWords(1900)).toBe('nineteen hundred');
    expect(yearWords(2007)).toBe('two thousand and seven');
    expect(yearWords(2024)).toBe('twenty twenty-four');
    expect(decadeWords(1990)).toBe('nineteen nineties');
    expect(decadeWords(1910)).toBe('nineteen tens');
    expect(decadeWords(1800)).toBe('eighteen hundreds');
  });
});

describe('full rules', () => {
  it('only run with the spoken category', () => {
    expect(says('Dr. Watson paid $5 for 3 km.', TRIM)).toEqual([]);
  });

  it('titles, names and short forms', () => {
    expect(says('Dr. Watson met Mrs. Hudson and Mr. Holmes, Jr. near Mt. Vesuvius.')).toEqual([
      ['Dr.', 'Doctor', 'spoken'], ['Mrs.', 'Missus', 'spoken'], ['Mr.', 'Mister', 'spoken'],
      ['Jr.', 'Junior', 'spoken'], ['Mt.', 'Mount', 'spoken'],
    ]);
    expect(says('St. Paul lived on Baker St. in town.')).toEqual([['St.', 'Saint', 'spoken'], ['St.', 'Street', 'spoken']]);
    expect(says('Smith et al. argue it, approx. so, vs. them.')).toEqual([
      ['et al.', 'and others', 'spoken'], ['approx.', 'approximately', 'spoken'], ['vs.', 'versus', 'spoken'],
    ]);
  });

  it('a sentence ending in "Dr." is left alone without a name after it', () => {
    expect(says('He saw the Dr. and left.')).toEqual([]);
  });

  it('months beside numbers', () => {
    expect(says('On 5 Jan. we left; Dec. was cold.')).toEqual([['Jan.', 'January', 'spoken']]);
  });

  it('money, measurements, percentages', () => {
    expect(says('It cost $5, then £3.50, then $2 million, then €1.')).toEqual([
      ['$5,', 'five dollars,', 'spoken'], ['£3.50,', 'three pounds and fifty pence,', 'spoken'],
      ['$2 million,', 'two million dollars,', 'spoken'], ['€1.', 'one euro.', 'spoken'],
    ]);
    expect(says('We walked 3 km and 1 mi at 20°C, up 5%.')).toEqual([
      ['3 km', 'three kilometres', 'spoken'], ['1 mi', 'one mile', 'spoken'],
      ['20°C,', 'twenty degrees Celsius,', 'spoken'], ['5%.', 'five percent.', 'spoken'],
    ]);
  });

  it('ordinals, decades, symbols', () => {
    expect(says('The 21st and 3rd, not 2th, in the 1990s and ’60s: 2 + 2 = 4 (#5)')).toEqual([
      ['21st', 'twenty-first', 'spoken'], ['3rd,', 'third,', 'spoken'], ['1990s', 'nineteen nineties', 'spoken'],
      ['’60s:', 'sixties:', 'spoken'], ['+', 'plus', 'spoken'], ['=', 'equals', 'spoken'], ['(#5)', '(number five)', 'spoken'],
    ]);
  });

  it("doesn't redo a word the standard abbreviation rule took", () => {
    const got = says('See p. 12, i.e. the end.');
    expect(got).toEqual([['p.', 'page', 'abbreviation'], ['i.e.', 'that is', 'abbreviation']]);
  });
});

describe('guard', () => {
  const doc = docOf('Dr. Smith walked 3 km to the U.S. border in Jan. 1066.');
  const b = doc.blocks[0];
  it('standard mode keeps model rewordings to words in the text', () => {
    expect(checkSay(doc, b, '3 km', 'three kilometres')).toMatch(/adds words/);
  });
  it('full mode allows what a short form, symbol or unit stands for', () => {
    expect(checkSay(doc, b, 'Dr.', 'Doctor', true)).toBeNull();
    expect(checkSay(doc, b, '3 km', 'three kilometres', true)).toBeNull();
    expect(checkSay(doc, b, 'U.S.', 'United States', true)).toBeNull();
    expect(checkSay(doc, b, 'Jan. 1066.', 'January ten sixty-six.', true)).toBeNull();
  });
  it('full mode still refuses new content', () => {
    expect(checkSay(doc, b, 'Dr.', 'the famous Doctor', true)).toMatch(/famous/);
    expect(checkSay(doc, b, 'walked', 'strolled', true)).toMatch(/strolled/);
    expect(checkSay(doc, b, '3 km', '4 km', true)).toMatch(/numbers/);
  });
  it('resolve uses full mode when the spoken category is enabled', () => {
    const raw = { from: 1, to: 1, words: [3, 4], category: 'abbreviation', say: 'three kilometres', reason: 'r', confidence: 0.9 };
    expect(() => resolve(doc, raw, allowedCategories(TRIM), 't')).toThrow(Invalid);
    expect(resolve(doc, raw, allowedCategories(FULL), 't').say).toBe('three kilometres');
  });
});

describe('presets and prompts', () => {
  it('trim is the old default; spoken adds the spoken category', () => {
    expect(CLEAN_PRESETS.trim.categories).toEqual(DEFAULT_ON);
    expect(presetOf(TRIM)).toBe(null); // instructions differ
    expect(presetOf(CLEAN_PRESETS.trim)).toBe('trim');
    expect(presetOf(CLEAN_PRESETS.spoken)).toBe('spoken');
    expect(presetOf({ categories: ['url'], instructions: '' })).toBe(null);
    expect(isFullSpoken(TRIM)).toBe(false);
    expect(isFullSpoken(FULL)).toBe(true);
  });
  it('full mode adds its instructions, smaller windows and whole blocks', () => {
    expect(systemPrompt(TRIM)).not.toContain('Read aloud in full');
    expect(systemPrompt(FULL)).toContain('Read aloud in full (on)');
    expect(systemPrompt(FULL)).toContain('- spoken (reword: give say)');
    expect(shape(TRIM, 1_500_000, 220)).toEqual({ windowChars: 1_500_000, blockLimit: 220 });
    expect(shape(FULL, 1_500_000, 220)).toEqual({ windowChars: 60_000, blockLimit: 0 });
    const doc = docOf(...Array.from({ length: 2000 }, (_, i) => `Paragraph ${i} has some words in it, about forty characters.`));
    const p = { id: 'x', label: 'x', type: 'claude-runner' as const };
    expect(estimateCost(doc, FULL, p).calls).toBeGreaterThan(estimateCost(doc, TRIM, p).calls);
  });
});
