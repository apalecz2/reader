/// <reference path="./espeak-ng-emscripten.d.ts" />
/* espeak-ng phonemes exactly as Python's phonemizer gets them: espeak_TextToPhonemes,
 * through the @echogarden/espeak-ng-emscripten build (espeak-ng compiled to WASM).
 *
 * Checked against Python (espeakng_loader's espeak-ng 1.52) on 2,753 words and 397
 * sentences, en-us and en-gb: identical. Two differences in how this build is driven:
 *   - British English is the voice 'en' ('en-gb' silently falls back to American);
 *   - clauses come back separated by ' | ' where Python joins them with ' '.
 *
 * Only the English data files are loaded (assets/espeak-en.bin, ~0.9 MB of the
 * package's 24 MB; see scripts/make-espeak-en.mjs). */
import type { EspeakBackend } from './phonemize';

interface EspeakModule {
  HEAPU8: Uint8Array;
  eSpeakNGWorker: new () => { set_voice(v: string): unknown; text_to_phonemes(text: string, ipa: number): { ptr: number } };
}
type Factory = (opts: Record<string, unknown>) => Promise<EspeakModule>;

/** The package's data file rebuilt from the English subset: files at their original offsets. */
function unpack(bin: ArrayBuffer): ArrayBuffer {
  const view = new DataView(bin);
  const len = view.getUint32(0, true);
  const header = JSON.parse(new TextDecoder().decode(new Uint8Array(bin, 4, len))) as { size: number; files: [number, number][] };
  const out = new Uint8Array(header.size);
  let o = 4 + len;
  for (const [start, end] of header.files) {
    out.set(new Uint8Array(bin, o, end - start), start);
    o += end - start;
  }
  return out.buffer;
}

const VOICE: Record<string, string> = { 'en-us': 'en-us', 'en-gb': 'en' };

/** Load espeak-ng. `data` is assets/espeak-en.bin (fetched by the caller: URL handling is bundler-specific). */
export async function createEspeakBackend(data: ArrayBuffer): Promise<EspeakBackend> {
  const { default: factory } = await import('@echogarden/espeak-ng-emscripten') as unknown as { default: Factory };
  const pkg = unpack(data);
  const M = await factory({ getPreloadedPackage: () => pkg, locateFile: (f: string) => f });
  const worker = new M.eSpeakNGWorker();
  const decoder = new TextDecoder();
  let voice = '';
  return {
    id: 'espeak-ng-wasm',
    exact: true,
    textToPhonemes(text, lang) {
      const v = VOICE[lang] ?? lang;
      if (v !== voice) { worker.set_voice(v); voice = v; }
      const p = worker.text_to_phonemes(text, 1).ptr;
      const heap = M.HEAPU8;
      let e = p;
      while (heap[e]) e++;
      return decoder.decode(heap.subarray(p, e)).replace(/\s*\|\s*/g, ' ').trim();
    },
  };
}
