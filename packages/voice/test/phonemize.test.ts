import { describe, expect, it } from 'vitest';
import { KokoroPhonemizer, type EspeakBackend } from '../src/kokoro/phonemize';

import goldenJson from './fixtures/phonemize-golden.json';

const golden = goldenJson as { vocab: string[]; cases: { text: string; lang: string; out: string }[] };

/** Same fake as make_phonemize_golden.py: context-sensitive, '_' between phonemes. */
const fake: EspeakBackend = {
  id: 'fake', exact: true,
  textToPhonemes: (text) => text.split(/\s+/).filter(Boolean)
    .map((w, k) => (k === 0 ? 'ˈ' : '') + [...w.toLowerCase()].join('_') + '_').join(' '),
};

describe('Kokoro phonemize pipeline (port of phonemizer punctuation + espeak postprocess)', () => {
  const ph = new KokoroPhonemizer(fake, golden.vocab);
  it.each(golden.cases.map((c) => [c.text, c.lang, c.out]))('%j (%s)', async (text, lang, out) => {
    expect(await ph.phonemize(text, lang)).toBe(out);
  });

  it('caches per-word results', async () => {
    let calls = 0;
    const counted = new KokoroPhonemizer({ ...fake, textToPhonemes: (t, l) => { calls++; return fake.textToPhonemes(t, l); } }, golden.vocab);
    await counted.word('hello', 'en-us');
    await counted.word('hello', 'en-us');
    expect(calls).toBe(1);
  });
});
