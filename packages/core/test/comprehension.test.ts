import { describe, expect, it } from 'vitest';
import {
  ceilingWpm, chunkAt, chunkDelay, comfortableWpm, delayFor, FLAG_PARA_END, FLAG_SKIP, normWord, rampWpm, rarity,
  scoreAt, wordAccuracy, wordErrorRate, wordStats,
} from '../src';

const stream = (text: string, skip: number[] = []) => {
  const words = text.split(' ');
  const flags = new Uint8Array(words.length);
  flags[words.length - 1] |= FLAG_PARA_END;
  for (const k of skip) flags[k] |= FLAG_SKIP;
  return { words, flags };
};

describe('pacing curve', () => {
  const b = stream('The quokka smiled. The quokka smiled again at the ranger, then the bandicoot left in 1987.');
  const st = wordStats(b.words);

  it('normalises words', () => {
    expect(normWord('“Hello,”')).toBe('hello');
    expect(normWord('don’t')).toBe("don't");
    expect(normWord('—')).toBe('');
  });

  it('common words are 0, one-off rare words 1, repeated ones in between', () => {
    expect(rarity('The', st)).toBe(0);
    expect(rarity('bandicoot', st)).toBe(1);
    expect(rarity('quokka', st)).toBeCloseTo(0.5);
    expect(rarity('1987.', st)).toBe(0.5);
  });

  it('keeps the average pace', () => {
    const s = { wpm: 300, smart: false, ramp: false };
    const plain = b.words.reduce((t, _, i) => t + delayFor(b, i, s, 10), 0);
    const curved = b.words.reduce((t, _, i) => t + delayFor(b, i, { ...s, rarityWeight: 1 }, 10), 0);
    expect(Math.abs(curved - plain) / plain).toBeLessThan(0.02);
    const i = b.words.indexOf('bandicoot');
    expect(delayFor(b, i, { ...s, rarityWeight: 1 }, 10)).toBeGreaterThan(delayFor(b, 0, { ...s, rarityWeight: 1 }, 10));
  });

  it('length weight scales the long-word pause', () => {
    const w = stream('extraordinarily');
    const s = { wpm: 300, smart: true, ramp: false };
    expect(delayFor(w, 0, { ...s, lengthWeight: 0 }, 10)).toBeLessThan(delayFor(w, 0, s, 10));
  });
});

describe('chunks', () => {
  const b = stream('One two three four five, six seven. Eight nine ten eleven twelve thirteen.');
  const o = { size: 3, phrase: false };

  it('partitions each sentence from its start', () => {
    expect(chunkAt(b, 0, o)).toEqual([0, 3]);
    expect(chunkAt(b, 2, o)).toEqual([0, 3]);
    expect(chunkAt(b, 3, o)).toEqual([3, 6]);
    expect(chunkAt(b, 6, o)).toEqual([6, 7]); // "seven." ends the sentence
    expect(chunkAt(b, 7, o)).toEqual([7, 10]);
  });

  it('phrase mode ends chunks at clause punctuation', () => {
    expect(chunkAt(b, 3, { size: 4, phrase: true })).toEqual([0, 4]);
    expect(chunkAt(b, 4, { size: 4, phrase: true })).toEqual([4, 5]); // "five," closes a phrase
    expect(chunkAt(b, 5, { size: 4, phrase: true })).toEqual([5, 7]);
  });

  it('never crosses a skipped word, and respects maxChars', () => {
    const s = stream('alpha beta gamma delta epsilon.', [2]);
    expect(chunkAt(s, 0, o)).toEqual([0, 2]);
    expect(chunkAt(s, 2, o)).toEqual([2, 3]);
    expect(chunkAt(s, 3, o)).toEqual([3, 5]);
    expect(chunkAt(stream('internationalisation is long'), 0, { size: 3, phrase: false, maxChars: 20 })).toEqual([0, 1]);
  });

  it('size 1 is one word', () => expect(chunkAt(b, 4, { size: 1, phrase: false })).toEqual([4, 5]));

  it('a chunk takes as long as its words', () => {
    const s = { wpm: 300, smart: true, ramp: false };
    expect(chunkDelay(b, 0, 3, s, 10)).toBeCloseTo(delayFor(b, 0, s, 10) + delayFor(b, 1, s, 11) + delayFor(b, 2, s, 12));
  });
});

describe('comprehension', () => {
  it('scores dictation by word error rate', () => {
    expect(wordAccuracy('The cat sat on the mat.', 'the cat sat on the mat')).toBe(1);
    expect(wordAccuracy('The cat sat on the mat.', 'the cat on the hat')).toBeCloseTo(4 / 6);
    expect(wordErrorRate('one two', 'one two three four five')).toBe(1.5);
    expect(wordAccuracy('one two', '')).toBe(0);
  });

  it('finds the ceiling, forgiving one dip', () => {
    expect(ceilingWpm([{ wpm: 300, score: 1 }, { wpm: 400, score: 0.9 }, { wpm: 500, score: 0.5 }, { wpm: 600, score: 0.2 }])).toBe(450);
    expect(ceilingWpm([{ wpm: 300, score: 1 }, { wpm: 400, score: 0.6 }, { wpm: 500, score: 0.8 }, { wpm: 600, score: 0.3 }])).toBe(520);
    expect(ceilingWpm([{ wpm: 300, score: 0.9 }, { wpm: 400, score: 0.8 }])).toBe(400);
    expect(ceilingWpm([{ wpm: 300, score: 0.2 }])).toBeNull();
  });

  it('interpolates scores, a comfortable pace and the ramp', () => {
    expect(scoreAt([{ wpm: 300, score: 1 }, { wpm: 500, score: 0.5 }], 400)).toBeCloseTo(0.75);
    expect(comfortableWpm(500)).toBe(425);
    expect(rampWpm({ from: 300, to: 500, minutes: 10 }, 5 * 60000)).toBe(400);
    expect(rampWpm({ from: 300, to: 500, minutes: 10 }, 60 * 60000)).toBe(500);
  });
});
