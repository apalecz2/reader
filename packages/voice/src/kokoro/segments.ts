/* What the natural voice says, segment by segment. One definition shared by the scheduler
 * (KokoroVoice asks for these words) and saved speech (stored under a key made from them),
 * so a request always finds the audio saved for it. */
import { FLAG_SKIP, spokenForm } from '@reader/core';
import type { VoiceSource } from '../engine';
import { segmentEnds } from './timing';

/** What the voice says for word k ('' = silent: skipped or nothing to pronounce). */
export function spokenWord(source: VoiceSource, k: number): string {
  return source.spoken ? source.spoken(k) : spokenForm(source.words[k]);
}

export interface VoiceSegment {
  /** First and last word index. */
  s: number;
  e: number;
  /** Spoken words, one per book word ('' = silent). */
  words: string[];
  /** Nothing to say: never synthesized. */
  silent: boolean;
  /** Every word is skipped by the reading plan. */
  skipped: boolean;
}

/** One segment's words and flags. */
export function voiceSegment(source: VoiceSource, s: number, e: number): VoiceSegment {
  const words: string[] = [];
  let skipped = true;
  for (let k = s; k <= e; k++) {
    words.push(spokenWord(source, k));
    if (!(source.flags[k] & FLAG_SKIP)) skipped = false;
  }
  return { s, e, words, silent: !words.some(Boolean), skipped };
}

/** The whole book cut the way the scheduler cuts it (about a sentence each). */
export function voiceSegments(source: VoiceSource): VoiceSegment[] {
  const out: VoiceSegment[] = [];
  let s = 0;
  for (const e of segmentEnds(source.words, source.flags)) {
    out.push(voiceSegment(source, s, e));
    s = e + 1;
  }
  return out;
}
