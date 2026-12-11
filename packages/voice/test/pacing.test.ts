import { describe, expect, it } from 'vitest';
import { MAX_REST_MS, Pacer, type RenderLoad, type Strain } from '../src/saved/pacing';

function pacer(load: RenderLoad = 'gentle', adaptive = true, pressure: Strain = 0) {
  const o = { load, adaptive, pressure };
  return { o, p: new Pacer({ load: () => o.load, adaptive: () => o.adaptive, pressure: () => o.pressure }) };
}

describe('Pacer', () => {
  it('rests in proportion to the work, by the chosen pace', () => {
    const { o, p } = pacer('gentle');
    expect(p.next(1000, 4).restMs).toBe(Math.round((1000 * 0.65) / 0.35));
    o.load = 'balanced';
    expect(p.next(1000, 4).restMs).toBe(Math.round((1000 * 0.35) / 0.65));
    o.load = 'full';
    expect(p.next(1000, 4)).toEqual({ restMs: 0, strain: 0 });
  });

  it('rests longer when the system reports pressure, even at full speed', () => {
    const { o, p } = pacer('full', true, 1);
    expect(p.next(1000, 4)).toEqual({ restMs: 1000, strain: 1 });
    o.pressure = 2;
    expect(p.next(1000, 4)).toEqual({ restMs: 2000, strain: 2 });
    o.load = 'gentle';
    expect(p.next(1000, 4).restMs).toBe(Math.round(((1000 * 0.65) / 0.35) * 4));
  });

  it('notices the voice slowing down, and ignores it when not adaptive', () => {
    const { o, p } = pacer('full');
    for (let i = 0; i < 8; i++) expect(p.next(1000, 4).strain).toBe(0);
    expect(p.next(2000, 4).strain).toBe(0); // one slow passage is smoothed out
    expect(p.next(2400, 4).strain).toBe(1);
    expect(p.next(6000, 4).strain).toBe(2);
    o.adaptive = false;
    expect(p.next(6000, 4)).toEqual({ restMs: 0, strain: 0 });
  });

  it('never rests longer than the cap', () => {
    const { p } = pacer('gentle', true, 2);
    expect(p.next(60_000, 4).restMs).toBe(MAX_REST_MS);
  });
});
