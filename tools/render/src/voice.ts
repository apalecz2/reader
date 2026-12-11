/* KokoroCore in Node: the browser's own phonemizer (espeak-ng WASM + the Python phonemizer
 * port) and timing code, with a native model runner. Only inference differs from the browser,
 * so phonemes, word timings and segment keys are the same. */
import { readFile } from 'node:fs/promises';
import { createEspeakBackend } from '@reader/voice/src/kokoro/espeakBackend';
import { KokoroPhonemizer } from '@reader/voice/src/kokoro/phonemize';
import { KOKORO_VOCAB } from '@reader/voice/src/kokoro/vocab';
import { KokoroCore, type ModelRunner, type StyleSource } from '@reader/voice/src/kokoro/core';

const ESPEAK_BIN = new URL('../../../packages/voice/assets/espeak-en.bin', import.meta.url);

export async function createPhonemizer(): Promise<KokoroPhonemizer> {
  const bin = await readFile(ESPEAK_BIN);
  const backend = await createEspeakBackend(bin.buffer.slice(bin.byteOffset, bin.byteOffset + bin.byteLength) as ArrayBuffer);
  return new KokoroPhonemizer(backend, Object.keys(KOKORO_VOCAB));
}

export function createCore(ph: KokoroPhonemizer, runner: ModelRunner, styles: StyleSource): KokoroCore {
  return new KokoroCore(ph, runner, styles, KOKORO_VOCAB);
}
