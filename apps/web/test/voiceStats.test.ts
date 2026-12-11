import { describe, expect, it } from 'vitest';
import { catchUp, makingSpeed, maxListenWpm, recordedAhead } from '../src/voice/voiceStats';

const seg = (s: number, e: number, key: string, silent = false) => ({ s, e, key, silent });

describe('making speed', () => {
  it('counts only passages actually made, from the last few', () => {
    const r = (s: number, e: number, audioS: number, synthMs: number, cached = false) => ({ s, e, ks: 1.3, audioS, synthMs, cached, at: 0 });
    expect(makingSpeed([])).toBeNull();
    expect(makingSpeed([r(0, 9, 3, 1000, true)])).toBeNull();
    const m = makingSpeed([r(0, 9, 4, 1000), r(10, 19, 4, 1000), r(20, 29, 4, 1, true)])!;
    expect(m.wpm).toBeCloseTo(600); // 20 words in 2 s
    expect(m.xrt).toBeCloseTo(4);
    expect(m.n).toBe(2);
  });
});

describe('recorded ahead', () => {
  const segs = [seg(0, 9, 'a'), seg(10, 19, 'b'), seg(20, 24, 'c', true), seg(25, 34, 'd'), seg(35, 44, 'e')];
  it('counts the unbroken run from the reading position, skipping silent parts', () => {
    const has = (k: string) => ['a', 'b', 'd'].includes(k);
    expect(recordedAhead(segs, has, 5)).toEqual({ lead: 5 + 10 + 10, remaining: 5 + 10 + 10 + 10, toEnd: false });
    expect(recordedAhead(segs, () => true, 0)).toEqual({ lead: 40, remaining: 40, toEnd: true });
    expect(recordedAhead(segs, (k) => k !== 'a', 0).lead).toBe(0);
  });
});

describe('catching up with a recording', () => {
  it('never catches up when listening no faster than it records, or the lead suffices', () => {
    expect(catchUp(100, 10_000, 300, 300).never).toBe(true);
    expect(catchUp(10_000, 10_000, 900, 1).never).toBe(true);
    // lead 5000 of 10000; listen 400, record 300: need 10000·(1 − 3/4) = 2500 ≤ 5000
    expect(catchUp(5000, 10_000, 400, 300).never).toBe(true);
  });

  it('says when it would catch up, and how long to wait so it doesn’t', () => {
    // lead 1000 of 10000; listen 600, record 300: gains 300 words/min → 3.33 min; need 5000 → wait 4000/300 min
    const c = catchUp(1000, 10_000, 600, 300);
    expect(c.never).toBe(false);
    expect(c.inMin).toBeCloseTo(1000 / 300);
    expect(c.waitMin).toBeCloseTo(4000 / 300);
    // after that wait the lead is just enough
    expect(catchUp(1000 + 300 * c.waitMin, 10_000, 600, 300).never).toBe(true);
  });

  it('finds the fastest pace that never catches up', () => {
    const max = maxListenWpm(1000, 10_000, 300);
    expect(max).toBeCloseTo(3000 / 9);
    expect(catchUp(1000, 10_000, max, 300).never).toBe(true);
    expect(catchUp(1000, 10_000, max + 5, 300).never).toBe(false);
    expect(maxListenWpm(10_000, 10_000, 300)).toBe(Infinity);
  });
});
