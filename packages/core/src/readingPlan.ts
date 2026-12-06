/* The reading plan: the book's word stream plus the accepted skip map, as one thing
 * every reader reads (the prototype README's "next integration step").
 *
 *   - skipped words get FLAG_SKIP: RSVP doesn't show them, voices don't say them;
 *   - a rewording's `say` is spoken in place of its range while the original words
 *     stay on screen and keep their highlight.
 *
 * Word indices never change: a plan only adds a flag bit and a spoken-form map. */
import type { BookBase } from './book';
import type { SpokenPlan } from './skipmap';
import { spokenForm } from './speech';
import { FLAG_SKIP } from './words';

export interface ReadingPlan {
  words: string[];
  /** The book's flags plus FLAG_SKIP for skipped words. */
  flags: Uint8Array;
  /** Replacement starting at a word. */
  say: Map<number, { w1: number; text: string }>;
  /** Words covered by a replacement (spoken through `say` at its first word). */
  replaced: Uint8Array;
  /** Changes whenever the skips or rewordings change (keys caches). */
  version: string;
  skippedCount: number;
}

function hashPlan(skip: Uint8Array, say: SpokenPlan['say']): string {
  let h = 0x811c9dc5;
  const mix = (x: number) => { h ^= x; h = Math.imul(h, 0x01000193) >>> 0; };
  for (let i = 0; i < skip.length; i++) if (skip[i]) { mix(i); mix(skip[i]); }
  for (const [i, s] of say) { mix(i); mix(s.w1); for (let k = 0; k < s.text.length; k++) mix(s.text.charCodeAt(k)); }
  return h.toString(36);
}

/** Merge a book with what a skip map says to skip and reword. No map: the book as is. */
export function buildPlan(book: Pick<BookBase, 'words' | 'flags'>, spoken?: SpokenPlan | null): ReadingPlan {
  const n = book.words.length;
  const flags = new Uint8Array(book.flags);
  const replaced = new Uint8Array(n);
  let skippedCount = 0;
  if (spoken) {
    for (let i = 0; i < n; i++) {
      if (spoken.skip[i] === 1) { flags[i] |= FLAG_SKIP; skippedCount++; } else flags[i] &= ~FLAG_SKIP;
      if (spoken.skip[i] === 2) replaced[i] = 1;
    }
  } else for (let i = 0; i < n; i++) flags[i] &= ~FLAG_SKIP;
  return {
    words: book.words, flags, say: spoken?.say ?? new Map(), replaced, skippedCount,
    version: spoken ? hashPlan(spoken.skip, spoken.say) : '0',
  };
}

/** What a voice says for word k under a plan ('' = nothing, the word passes silently). */
export function spokenAt(plan: Pick<ReadingPlan, 'words' | 'flags' | 'say' | 'replaced'>, k: number): string {
  if (plan.flags[k] & FLAG_SKIP) return '';
  const r = plan.say.get(k);
  if (r) return r.text.split(/\s+/).map(spokenForm).filter(Boolean).join(' ');
  if (plan.replaced[k]) return '';
  return spokenForm(plan.words[k]);
}

export const isSkipped = (flags: Uint8Array, i: number) => !!(flags[i] & FLAG_SKIP);

/** Next word at or after i that isn't skipped (n if none). */
export function nextShown(flags: Uint8Array, i: number): number {
  const n = flags.length;
  while (i < n && flags[i] & FLAG_SKIP) i++;
  return i;
}

/** Previous word at or before i that isn't skipped (-1 if none). */
export function prevShown(flags: Uint8Array, i: number): number {
  while (i >= 0 && flags[i] & FLAG_SKIP) i--;
  return i;
}

/** Words that will actually be read (for time-left estimates). */
export function shownCount(flags: Uint8Array, from = 0, to = flags.length): number {
  let c = 0;
  for (let i = from; i < to; i++) if (!(flags[i] & FLAG_SKIP)) c++;
  return c;
}
