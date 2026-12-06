// @vitest-environment node
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { createEspeakBackend } from '../src/kokoro/espeakBackend';
import { KokoroPhonemizer } from '../src/kokoro/phonemize';
import { KOKORO_VOCAB } from '../src/kokoro/vocab';
import golden from './fixtures/espeak-golden.json';

describe('browser espeak-ng matches the Python prototype’s phonemes', () => {
  it(`all ${golden.length} words and sentences, en-us and en-gb`, async () => {
    const bin = readFileSync(new URL('../assets/espeak-en.bin', import.meta.url));
    const backend = await createEspeakBackend(bin.buffer.slice(bin.byteOffset, bin.byteOffset + bin.byteLength));
    const ph = new KokoroPhonemizer(backend, Object.keys(KOKORO_VOCAB));
    const diffs: string[] = [];
    for (const c of golden) {
      const out = await ph.phonemize(c.text, c.lang);
      if (out !== c.out) diffs.push(`${c.lang} ${JSON.stringify(c.text)}\n  py ${c.out}\n  js ${out}`);
    }
    expect(diffs.slice(0, 5).join('\n')).toBe('');
  }, 60000);
});
