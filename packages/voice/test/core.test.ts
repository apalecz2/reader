import { describe, expect, it } from 'vitest';
import { KokoroCore, type ModelRunner } from '../src/kokoro/core';
import { KokoroPhonemizer, type EspeakBackend } from '../src/kokoro/phonemize';
import { KOKORO_VOCAB } from '../src/kokoro/vocab';
import golden from './fixtures/core-golden.json';

/* The same fakes as make_core_golden.py. */
const fakeEspeak: EspeakBackend = {
  id: 'fake', exact: true,
  textToPhonemes: (text) => text.split(/\s+/).filter(Boolean)
    .map((w, k) => (k === 0 ? 'ˈ' : '') + [...w.toLowerCase()].join('_') + '_').join(' '),
};
const charOf = new Map(Object.entries(KOKORO_VOCAB).map(([c, id]) => [id, c]));
// Python's round() is round-half-to-even
const pyRound = (x: number) => { const f = Math.floor(x); const d = x - f; return d > 0.5 || (d === 0.5 && f % 2 === 1) ? f + 1 : f; };
const fakeModel: ModelRunner = {
  async run(tokens, _style, speed) {
    const dur = [3, ...tokens.map((t) => Math.max(1, pyRound((2 + charOf.get(t)!.codePointAt(0)! % 4) / speed))), 3];
    const n = dur.reduce((a, b) => a + b, 0) * 600;
    const audio = new Float32Array(n).fill(0.3);
    audio.fill(0, 0, dur[0] * 600);
    audio.fill(0, n - dur[dur.length - 1] * 600);
    return { audio, dur };
  },
};
const styles = { table: async () => new Float32Array(510 * 256) };

describe('KokoroCore (port of tts.synth_segment / _synth_exact)', () => {
  const core = new KokoroCore(new KokoroPhonemizer(fakeEspeak, Object.keys(KOKORO_VOCAB)), fakeModel, styles, KOKORO_VOCAB);
  it.each(golden.map((c) => [c.words.slice(0, 4).join(' '), c] as const))('%s', async (_name, c) => {
    const r = await core.synth(c.words, 'af_heart', c.speed, c.gap);
    expect(r.audio.length).toBe(c.samples);
    expect(r.speechS).toBeCloseTo(c.speech_s, 5);
    expect(r.starts.length).toBe(c.starts.length);
    r.starts.forEach((s, k) => expect(s).toBeCloseTo(c.starts[k], 5));
  });
});

describe('KokoroCore pass cap (WebGPU memory)', () => {
  it('splits a long run into passes under the cap, at punctuation, with a pause there', async () => {
    const lens: number[] = [];
    const runner: ModelRunner = { run: (t, s, sp) => { lens.push(t.length); return fakeModel.run(t, s, sp); } };
    const core = new KokoroCore(new KokoroPhonemizer(fakeEspeak, Object.keys(KOKORO_VOCAB)), runner, styles, KOKORO_VOCAB, 46);
    const words = 'one two three four, five six seven eight nine ten'.split(' ');
    const r = await core.synth(words, 'af_heart', 1, 0);
    expect(lens.length).toBe(2);
    for (const n of lens) expect(n).toBeLessThanOrEqual(46);
    const part = (w: string[]) => new KokoroCore(new KokoroPhonemizer(fakeEspeak, Object.keys(KOKORO_VOCAB)), fakeModel, styles, KOKORO_VOCAB, 46).synth(w, 'af_heart', 1, 0);
    const [a, b] = [await part(words.slice(0, 4)), await part(words.slice(4))];
    expect(r.audio.length).toBe(a.audio.length + 2880 + b.audio.length); // cut after "four," with a 120 ms pause
    for (let k = 1; k < r.starts.length; k++) expect(r.starts[k]).toBeGreaterThan(r.starts[k - 1]);
  });
});
