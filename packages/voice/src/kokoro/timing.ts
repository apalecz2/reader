/* Kokoro timing maths, ported from prototypes/focal_voice/tts.py (synth_segment,
 * _synth_exact, _trim) and web/js/natural.js (segmentation, gaps). Pure functions:
 * they run in the page, in a worker and in tests alike. */
import { CLAUSE_END, SENTENCE_END } from '@reader/core';

export const SAMPLE_RATE = 24000;
/** Kokoro predicts durations in frames of 600 samples (25 ms at 24 kHz). */
export const FRAME_SAMPLES = 600;
/** A word becomes audible about 45 ms / speed before its first phoneme's frame. */
export const ONSET_LEAD_S = 0.045;
/** Kokoro takes at most 510 phoneme tokens per pass. */
export const MAX_TOKENS = 510;
/** Name of the extra output the timed model adds: frames per token. */
export const DURATION_OUTPUT = '/encoder/Clip_output_0';

/** Leading/trailing silence cut, as _trim(with_head=True): where speech starts and how long it is. */
export function trimBounds(a: Float32Array, thresh = 0.012, keepMs = 25): { head: number; length: number } {
  let first = -1, last = -1;
  for (let i = 0; i < a.length; i++) {
    if (Math.abs(a[i]) > thresh) { if (first < 0) first = i; last = i; }
  }
  if (first < 0) return { head: 0, length: 0 };
  const keep = Math.floor((SAMPLE_RATE * keepMs) / 1000);
  const head = Math.max(0, first - keep);
  return { head, length: Math.min(a.length, last + keep) - head };
}

/** Token index where each phoneme word starts (one character = one token). */
export function wordTokenStarts(phon: string): number[] {
  const out: number[] = [];
  let prevSpace = true;
  for (let j = 0; j < phon.length; j++) {
    if (phon[j] === ' ') prevSpace = true;
    else if (prevSpace) { out.push(j); prevSpace = false; }
  }
  return out;
}

/**
 * Start time (s, in the trimmed audio) of each spoken word, from the model's frames per
 * token. `counts[k]` is how many phoneme words spoken word k has (0 = none: it starts
 * with the next word). `dur` includes the two pad tokens.
 */
export function wordStarts(phon: string, dur: ArrayLike<number>, counts: number[], head: number, length: number, speed: number): number[] {
  const wordTok = wordTokenStarts(phon);
  const cum = new Float64Array(dur.length + 1);
  for (let j = 0; j < dur.length; j++) cum[j + 1] = cum[j] + dur[j];
  const lead = (ONSET_LEAD_S * SAMPLE_RATE) / speed;
  const starts: (number | null)[] = [];
  let pw = 0;
  for (const c of counts) {
    if (c && pw < wordTok.length) {
      const frame = cum[wordTok[pw] + 1];
      starts.push(Math.max(0, Math.min(length, frame * FRAME_SAMPLES - head - lead)) / SAMPLE_RATE);
    } else starts.push(null);
    pw += c;
  }
  let next = length / SAMPLE_RATE;
  for (let k = starts.length - 1; k >= 0; k--) {
    if (starts[k] === null) starts[k] = next;
    next = starts[k]!;
  }
  for (let k = 1; k < starts.length; k++) starts[k] = Math.max(starts[k]!, starts[k - 1]!);
  return starts as number[];
}

/** Spread starts of the spoken words back over all words: a silent word starts with the next spoken one. */
export function spreadStarts(nWords: number, spokenIdx: number[], spokenStarts: number[], speechS: number): number[] {
  const starts = new Array<number>(nWords).fill(0);
  let next = speechS;
  let si = spokenIdx.length - 1;
  for (let k = nWords - 1; k >= 0; k--) {
    if (si >= 0 && spokenIdx[si] === k) { next = spokenStarts[si]; si--; }
    starts[k] = next;
  }
  return starts;
}

/** Where to cut very long runs (> 500 phonemes) at a word boundary, as _synth_exact. -1 = no cut. */
export function longRunCut(per: string[], words: string[] = [], max = 500): number {
  if (per.length < 2 || per.reduce((a, p) => a + p.length + 1, 0) <= max) return -1;
  let total = 0, k = 0;
  for (; k < per.length; k++) { total += per[k].length + 1; if (total > max - 20) break; }
  k = Math.max(1, k);
  // a cut after punctuation is where Kokoro would pause anyway: the seam can't be heard
  for (let j = k; j >= Math.ceil(k / 2) && j > 1; j--) if (CLAUSE_END.test(words[j - 1] ?? '') || SENTENCE_END.test(words[j - 1] ?? '')) return j;
  return k;
}

/* ------------------------------------------------------------ segmentation (natural.js) */

/** How long a segment runs: a sentence end closes one of at least `minSentence` words, a clause end
 *  one past `clause` words, and none runs past `max`. A paragraph end always closes one. */
export interface SegmentLimits { minSentence: number; clause: number; max: number }
/** About a sentence each: the first words play soon after pressing play, on any device. */
export const SEGMENTS_SHORT: SegmentLimits = { minSentence: 5, clause: 28, max: 45 };
/** Several sentences each: fewer seams in the speech (each pass hears more context), for devices
 *  fast enough that the longer passes don't stall playback. */
export const SEGMENTS_LONG: SegmentLimits = { minSentence: 20, clause: 60, max: 90 };

/**
 * Segment boundaries for a book, fixed per book so a segment heard once can be cached.
 * Returns the index of each segment's last word.
 */
export function segmentEnds(words: string[], flags: Uint8Array, limits = SEGMENTS_SHORT, sentenceEnd = SENTENCE_END, clauseEnd = CLAUSE_END): Int32Array {
  const ends: number[] = [];
  let len = 0;
  for (let j = 0; j < words.length; j++) {
    len++;
    const w = words[j];
    if (j === words.length - 1 || (flags[j] & 1) || (len >= limits.minSentence && sentenceEnd.test(w)) ||
        (len >= limits.clause && clauseEnd.test(w)) || len >= limits.max) { ends.push(j); len = 0; }
  }
  return Int32Array.from(ends);
}

/** The end of the segment holding word i. */
export function segmentEndOf(ends: Int32Array, i: number): number {
  let lo = 0, hi = ends.length - 1;
  while (lo < hi) { const mid = (lo + hi) >> 1; if (ends[mid] >= i) hi = mid; else lo = mid + 1; }
  return ends[lo];
}

/** Pause after a segment (ms at speed 1), by how it ends. */
export function gapAfter(word: string, flag: number, smart: boolean, sentenceEnd = SENTENCE_END, clauseEnd = CLAUSE_END): number {
  if (flag & 1) return smart ? 450 : 180;
  if (sentenceEnd.test(word)) return smart ? 200 : 80;
  if (clauseEnd.test(word)) return smart ? 120 : 50;
  return 0;
}

/** Fast start: on slower machines the first segment after play/seek is cut short so audio starts sooner. */
export function fastStartEnd(words: string[], from: number, end: number, rtf: number, clauseEnd = CLAUSE_END): number {
  if (end - from <= 14 || (rtf && rtf >= 8)) return end;
  for (let j = from + 5; j <= Math.min(from + 12, end - 4); j++) if (clauseEnd.test(words[j])) return j;
  return from + 8;
}

/* ------------------------------------------------------------ voices */
const ACCENT: Record<string, string> = { a: 'American', b: 'British' };
/** Friendly label for a Kokoro voice id like "af_heart". */
export function kokoroVoiceLabel(id: string): string {
  const m = /^([a-z])([fm])_(.+)$/.exec(id);
  if (!m) return id;
  const name = m[3].charAt(0).toUpperCase() + m[3].slice(1);
  return `${name} (${ACCENT[m[1]] || m[1]} ${m[2] === 'f' ? 'female' : 'male'})`;
}
/** Voices that read English (the phonemizer handles en-us / en-gb). */
export const isEnglishKokoroVoice = (id: string) => /^[ab][fm]_/.test(id);
/** espeak language for a voice: a = American, b = British. */
export const langForVoice = (id: string) => (id.startsWith('b') ? 'en-gb' : 'en-us');
