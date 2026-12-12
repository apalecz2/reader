/* Kokoro synthesis with exact word timings: a port of focal_voice/tts.py
 * (synth_segment and _synth_exact) that runs wherever a ModelRunner does (a browser
 * worker on WebGPU or WASM, or Node in tests).
 *
 * Each word's start is the start frame of its first phoneme, from the durations the
 * timed model returns. Whole-sentence phonemes are spoken when they split into the
 * same words as the per-word ones (espeak sees the context), else the per-word ones,
 * so the word → token mapping is always exact. */
import type { KokoroPhonemizer } from './phonemize';
import { CLAUSE_END, SENTENCE_END } from '@reader/core';
import { langForVoice, longRunCut, MAX_TOKENS, SAMPLE_RATE, FRAME_SAMPLES, spreadStarts, trimBounds, wordStarts } from './timing';

export interface ModelOutput {
  audio: Float32Array;
  /** Frames per token, including the two pad tokens. */
  dur: ArrayLike<number>;
}

export interface ModelRunner {
  /** One forward pass on `tokens` (without pads) with a 256-float style row. */
  run(tokens: number[], style: Float32Array, speed: number): Promise<ModelOutput>;
}

/** Voice style tables: 510 rows × 256 floats per voice (row = token count − 1). */
export interface StyleSource {
  table(voice: string): Promise<Float32Array>;
}

export interface CoreResult {
  /** 24 kHz mono, speech then the gap. */
  audio: Float32Array;
  starts: number[];
  speechS: number;
  synthMs: number;
}

const now = () => (typeof performance !== 'undefined' ? performance.now() : Date.now());

export class KokoroCore {
  constructor(
    private phonemizer: KokoroPhonemizer,
    private runner: ModelRunner,
    private styles: StyleSource,
    private vocab: Readonly<Record<string, number>>,
    /** Most phoneme tokens in one model pass: longer runs are made in parts and joined. */
    private maxTokens = 500,
  ) {}

  /** synth_segment: speak `words` (spoken form; '' = silent) as one utterance plus a gap. */
  async synth(words: string[], voice: string, speed: number, gapMs: number): Promise<CoreResult> {
    const t0 = now();
    const idx: number[] = [];
    words.forEach((w, k) => { if (w.trim()) idx.push(k); });
    const spoken = idx.map((k) => words[k].trim());
    const gap = Math.floor((SAMPLE_RATE * Math.max(0, gapMs)) / 1000);
    if (!spoken.length) return { audio: new Float32Array(gap), starts: words.map(() => 0), speechS: 0, synthMs: 0 };
    const { audio, starts } = await this.exact(spoken, voice, speed, langForVoice(voice));
    const speechS = audio.length / SAMPLE_RATE;
    const out = new Float32Array(audio.length + gap);
    out.set(audio);
    return { audio: out, starts: spreadStarts(words.length, idx, starts, speechS), speechS, synthMs: now() - t0 };
  }

  private async exact(spoken: string[], voice: string, speed: number, lang: string): Promise<{ audio: Float32Array; starts: number[] }> {
    const ph = this.phonemizer;
    const per: string[] = [];
    for (const w of spoken) per.push(ph.known(await ph.word(w, lang)));
    const cut = longRunCut(per, spoken, this.maxTokens);
    if (cut >= 0) {
      const a = await this.exact(spoken.slice(0, cut), voice, speed, lang);
      const b = await this.exact(spoken.slice(cut), voice, speed, lang);
      // both halves come trimmed: give a cut at a comma the pause Kokoro would have made
      const pause = CLAUSE_END.test(spoken[cut - 1]) || SENTENCE_END.test(spoken[cut - 1]) ? Math.floor((SAMPLE_RATE * 0.12) / speed) : 0;
      const off = (a.audio.length + pause) / SAMPLE_RATE;
      const audio = new Float32Array(a.audio.length + pause + b.audio.length);
      audio.set(a.audio); audio.set(b.audio, a.audio.length + pause);
      return { audio, starts: [...a.starts, ...b.starts.map((x) => off + x)] };
    }
    const split = (s: string) => s.split(/\s+/).filter(Boolean);
    const counts = per.map((p) => split(p).length);
    const total = counts.reduce((a, b) => a + b, 0);
    const sentence = ph.known(await ph.phonemize(spoken.join(' '), lang));
    let phon = split(sentence).length === total && [...sentence].length <= MAX_TOKENS ? sentence : per.filter(Boolean).join(' ');
    phon = [...split(phon).join(' ')].slice(0, MAX_TOKENS).join('');

    const tokens = [...phon].map((c) => this.vocab[c]).filter((t) => t !== undefined);
    const table = await this.styles.table(voice);
    const row = Math.max(0, Math.min(509, tokens.length - 1));
    const out = await this.runner.run(tokens, table.subarray(row * 256, row * 256 + 256), speed);
    let dur: ArrayLike<number> = out.dur;
    let frames = 0;
    for (let j = 0; j < dur.length; j++) frames += dur[j];
    if (Math.abs(frames * FRAME_SAMPLES - out.audio.length) > FRAME_SAMPLES) {
      const scale = out.audio.length / Math.max(1, frames * FRAME_SAMPLES);
      dur = Array.from(dur, (d) => d * scale);
    }
    const { head, length } = trimBounds(out.audio);
    const starts = wordStarts(phon, dur, counts, head, length, speed);
    return { audio: out.audio.slice(head, head + length), starts };
  }
}
