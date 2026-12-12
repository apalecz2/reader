import { describe, expect, it } from 'vitest';
import { segmentEnds, SEGMENTS_LONG } from '../src/kokoro/timing';

describe('segmentEnds', () => {
  // 12 short sentences of 6 words; a paragraph ends after the 7th
  const words: string[] = [];
  const flags: number[] = [];
  for (let s = 0; s < 12; s++) for (let w = 0; w < 6; w++) { words.push(w === 5 ? 'end.' : 'word'); flags.push(s === 6 && w === 5 ? 1 : 0); }
  const f = Uint8Array.from(flags);

  it('cuts about a sentence each by default', () => {
    expect(segmentEnds(words, f).length).toBe(12);
  });
  it('long segments: fewer, longer cuts, still at paragraph and sentence ends', () => {
    const ends = [...segmentEnds(words, f, SEGMENTS_LONG)];
    expect(ends.length).toBeLessThan(6);
    expect(ends).toContain(6 * 7 - 1); // the paragraph end
    for (const e of ends) expect(words[e]).toBe('end.');
  });
});
