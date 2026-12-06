import { describe, expect, it } from 'vitest';
import type { LabRun } from '@reader/shared';
import { SpeedProfile } from '@reader/shared';
import { PASSAGES, shuffled } from '../src/lab/passages';
import { selfCheck } from '../src/lab/scoring';
import { bandPicks, recommendations, tally } from '../src/lab/profile';

const cfg = (voice: string) => ({ engine: 'auto', voice, kokoroCap: 1.3, stretchMax: 2.4, pauseScale: 1 });
const run = (id: string, modality: LabRun['modality'], voice: string, scores: [number, number][], ceiling: number | null): LabRun =>
  ({ id, at: 1, modality, check: 'both', config: cfg(voice), threshold: 0.7, ceiling,
    points: scores.map(([wpm, score]) => ({ wpm, score, actualWpm: null, recall: null, dictation: null, passage: '' })) });

describe('passages', () => {
  it('are well formed: the dictation is the last sentence, the answer exists, shuffling keeps it', () => {
    expect(new Set(PASSAGES.map((p) => p.id)).size).toBe(PASSAGES.length);
    for (const p of PASSAGES) {
      expect(p.text.endsWith(p.dictation)).toBe(true);
      expect(p.options[p.answer]).toBeTruthy();
      const s = shuffled(p);
      expect(s.options[s.answer]).toBe(p.options[p.answer]);
      expect([...s.options].sort()).toEqual([...p.options].sort());
      const n = p.text.split(/\s+/).length;
      expect(n).toBeGreaterThan(35);
      expect(n).toBeLessThan(80);
    }
    expect(new Set(PASSAGES.map((p) => shuffled(p).answer)).size).toBeGreaterThan(1); // not always the same slot
  });
});

describe('scoring', () => {
  it('averages recall and dictation', async () => {
    const p = PASSAGES[0];
    const sh = shuffled(p);
    expect(await selfCheck.score(p, { recall: sh.answer, recallAnswer: sh.answer, dictation: p.dictation })).toEqual({ score: 1, recall: 1, dictation: 1 });
    const half = await selfCheck.score(p, { recall: (sh.answer + 1) % 4, recallAnswer: sh.answer, dictation: p.dictation });
    expect(half.score).toBe(0.5);
    expect((await selfCheck.score(p, { recall: null, recallAnswer: 0, dictation: '' })).score).toBe(0);
  });
});

describe('profile', () => {
  const profile = SpeedProfile.parse({ runs: [
    run('a', 'listen', 'af_heart', [[300, 1], [400, 0.9], [500, 0.4]], 440),
    run('b', 'listen', 'am_eric', [[300, 1], [450, 0.9], [600, 0.8], [700, 0.3]], 620),
    run('c', 'read', '', [[400, 1], [600, 0.8]], 600),
  ] });

  it('recommends the best ceiling per mode, with a comfortable pace', () => {
    const r = recommendations(profile);
    expect(r.map((x) => [x.modality, x.ceiling, x.comfortable, x.config.voice])).toEqual([['listen', 620, 525, 'am_eric'], ['read', 600, 500, '']]);
  });

  it('picks a voice per pace from your runs, else the clarity tests', () => {
    const picks = bandPicks(profile, ['af_heart', 'am_eric', 'af_sky'], [400, 600, 900]);
    expect(picks[0]).toMatchObject({ source: 'yours', config: { voice: 'am_eric' } }); // 0.93 vs 0.9
    expect(picks[1]).toMatchObject({ source: 'yours', config: { voice: 'am_eric' } });
    expect(picks[2].source).toBe('clarity tests');
    const empty = bandPicks(SpeedProfile.parse({}), ['af_heart', 'am_eric', 'af_sky'], [300, 450, 750]);
    // below the data and within the 5-point noise the default stays; Sky is 2.6 points ahead at 450
    expect(empty.map((x) => x.config?.voice)).toEqual(['am_eric', 'am_eric', 'am_eric']);
  });

  it('tallies A/B picks', () => {
    const t = (pick: 'a' | 'b' | 'same') => ({ at: 1, wpm: 400, a: cfg('x'), b: cfg('y'), pick });
    expect(tally([t('a'), t('b'), t('a'), t('same')])).toEqual({ a: 2, b: 1, same: 1 });
  });
});
