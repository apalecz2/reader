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

  it('defaults saved speech on, stored as Opus 24 kbps', () => {
    expect(defaultSettings().voice).toMatchObject({ savedFormat: 'opus24' });
    expect(parseSettings({ voice: { savedFormat: 'wav' } }).voice).toMatchObject({ savedFormat: 'opus24' });
    // fields from before the home-server setup are dropped
    expect(parseSettings({ voice: { serverUrl: 'x', useSaved: false }, clean: { serverUrl: 'y' } })).not.toHaveProperty('voice.serverUrl');
  });

  it('keeps custom themes, drops bad ones and unknown theme ids', () => {
    const mine = { id: 'c1', name: 'Plum', dark: true, colors: { bg: '#112233' } };
    const r = parseSettings({ reader: { theme: 'c1', customThemes: [mine, { name: 'no id' }, 5] } }).reader;
    expect(r.theme).toBe('c1');
    expect(r.customThemes).toEqual([mine]);
    expect(parseSettings({ reader: { theme: 'gone', customThemes: [{ id: 'x', colors: { bg: 'red;}' } }] } }).reader)
      .toMatchObject({ theme: 'system', customThemes: [{ id: 'x', colors: {} }] });
    expect(parseSettings({ reader: { theme: 'sepia' } }).reader.theme).toBe('sepia');
  });

  it('applies layers in order', () => {
    const s = resolveSettings(defaultSettings(), { reader: { wpm: 500 } }, { reader: { smart: false } }, undefined);
    expect(s.reader.wpm).toBe(500);
    expect(s.reader.smart).toBe(false);
    expect(s.reader.ramp).toBe(true);
  });
});

describe('phase 4 settings and the speed profile', () => {
  it('has the phase 4 defaults, and parses them leniently', async () => {
    const d = defaultSettings();
    expect([d.reader.chunkSize, d.reader.view, d.voice.kokoroCap, d.voice.stretchMax, d.voice.pauseScale]).toEqual([1, 'rsvp', 1.3, 2.4, 1]);
    expect(parseSettings({ reader: { chunkSize: 9, speedRamp: { on: true, to: 'x' } } }).reader).toMatchObject({ chunkSize: 1, speedRamp: { on: true, to: 450 } });
  });

  it('parses a speed profile leniently', async () => {
    const { SpeedProfile } = await import('../src');
    const run = { id: 'r', at: 1, modality: 'listen', config: { engine: 'auto', voice: 'am_eric' }, points: [{ wpm: 300, score: 1 }] };
    const p = SpeedProfile.parse({ runs: [run, { broken: true }], ab: 'nope' });
    expect(p.runs).toHaveLength(1);
    expect(p.runs[0]).toMatchObject({ check: 'both', threshold: 0.7, ceiling: null, config: { kokoroCap: 1.3, pauseScale: 1 } });
    expect(p.ab).toEqual([]);
  });
});
