import { describe, expect, it } from 'vitest';
import { pageOfWordIn } from '../src';

describe('pageOfWordIn', () => {
  it('finds the page holding a word, past empty (image) pages that share its start', () => {
    const pages = [{ start: 0, count: 0 }, { start: 0, count: 5 }, { start: 5, count: 0 }, { start: 5, count: 3 }];
    expect(pageOfWordIn(pages, 0)).toBe(1);
    expect(pageOfWordIn(pages, 4)).toBe(1);
    expect(pageOfWordIn(pages, 5)).toBe(3);
    expect(pageOfWordIn(pages, 7)).toBe(3);
  });
  it('puts a PDF with no words (scanned) on its first page', () => {
    expect(pageOfWordIn([{ start: 0, count: 0 }, { start: 0, count: 0 }, { start: 0, count: 0 }], 0)).toBe(0);
  });
});
