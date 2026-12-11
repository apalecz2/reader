import { describe, expect, it } from 'vitest';
import { PaceTrim } from '../src/paceTrim';

/** Play `seconds` of 3 s passages through a voice whose model is off by `loss` (delivered pace =
 *  target × trim × loss), with ±`noise` per-passage variation; returns the delivered/target ratio
 *  over the last 30 s. */
function play(t: PaceTrim, loss: number, seconds: number, noise = 0, target = 300 * 1.4) {
  let seed = 7;
  const rand = () => ((seed = (seed * 16807) % 2147483647) / 2147483647) * 2 - 1;
  let units = 0, ms = 0;
  for (let s = 0; s < seconds; s += 3) {
    const trim = t.value;
    const u = (3000 * target * trim * loss * (1 + noise * rand())) / 60000;
    t.observe(u, 3000, target, trim);
    if (s >= seconds - 30) { units += u; ms += 3000; }
  }
  return (units / ms) * 60000 / target;
}

describe('PaceTrim', () => {
  it('starts with no correction', () => {
    expect(new PaceTrim().value).toBe(1);
  });

  it('brings a slow or fast voice to the set pace', () => {
    for (const loss of [0.8, 0.9, 1.15]) {
      const t = new PaceTrim();
      expect(play(t, loss, 90)).toBeCloseTo(1, 2);
    }
  });

  it('gets most of the way within half a minute', () => {
    const t = new PaceTrim();
    play(t, 0.85, 30);
    expect(t.value * 0.85).toBeGreaterThan(0.97);
  });

  it('holds the pace when passages vary', () => {
    const t = new PaceTrim();
    expect(Math.abs(play(t, 0.88, 180, 0.2) - 1)).toBeLessThan(0.03);
  });

  it('is not upset by a change of set pace', () => {
    const t = new PaceTrim();
    play(t, 0.9, 90, 0, 300);
    const before = t.value;
    play(t, 0.9, 6, 0, 600);
    expect(t.value).toBeCloseTo(before, 3);
  });

  it('ignores scraps and stays within bounds', () => {
    const t = new PaceTrim();
    t.observe(1, 3000, 400, 1);
    t.observe(10, 100, 400, 1);
    expect(t.value).toBe(1);
    play(t, 0.2, 120);
    expect(t.value).toBe(1.6);
    t.reset();
    expect(t.value).toBe(1);
  });
});
