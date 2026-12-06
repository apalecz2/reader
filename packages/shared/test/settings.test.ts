import { describe, expect, it } from 'vitest';
import { defaultSettings, parseSettings, resolveSettings } from '../src';

describe('settings', () => {
  it('fills defaults', () => {
    const s = defaultSettings();
    expect(s.reader.wpm).toBe(300);
    expect(s.voice.enabled).toBe(false);
  });

  it('keeps valid values and repairs invalid ones', () => {
    const s = parseSettings({ reader: { wpm: 450, size: 'huge', bogus: 1 }, voice: { voice: 'Alex' }, other: 5 });
    expect(s.reader.wpm).toBe(450);
    expect(s.reader.size).toBe(64);
    expect((s.reader as any).bogus).toBeUndefined();
    expect(s.voice.voice).toBe('Alex');
    expect(parseSettings('garbage')).toEqual(defaultSettings());
    expect(parseSettings({ reader: { wpm: 99999 } }).reader.wpm).toBe(300);
  });

  it('applies layers in order', () => {
    const s = resolveSettings(defaultSettings(), { reader: { wpm: 500 } }, { reader: { smart: false } }, undefined);
    expect(s.reader.wpm).toBe(500);
    expect(s.reader.smart).toBe(false);
    expect(s.reader.ramp).toBe(true);
  });
});
