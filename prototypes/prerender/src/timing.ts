/* The three timing helpers the copied player needs that @reader/voice doesn't export,
 * copied from packages/voice/src/kokoro/timing.ts. */
import { CLAUSE_END, SENTENCE_END } from '@reader/core';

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
