/* Pure reading logic shared by every reader view: focus letter, RSVP timing,
 * navigation by sentence/paragraph/chapter, and stats. Ported from
 * prototypes/focal_reader/js/app.js. */
import type { BookBase, TocEntry } from './book';
import { rarityBoost, wordStats } from './pacing';
import { CLAUSE_END, FLAG_PARA_END, FLAG_SKIP, SENTENCE_END } from './words';

/** Index of the focus (optimal recognition point) letter of a word. */
export function pivotIndex(w: string): number {
  let s = 0, e = w.length;
  while (s < e && !/[\p{L}\p{N}]/u.test(w[s])) s++;
  while (e > s && !/[\p{L}\p{N}]/u.test(w[e - 1])) e--;
  const len = e - s;
  if (len <= 0) return Math.floor((w.length - 1) / 2);
  const off = len <= 1 ? 0 : len <= 5 ? 1 : len <= 9 ? 2 : len <= 13 ? 3 : 4;
  return s + off;
}

export interface TimingSettings {
  wpm: number;
  /** Linger on punctuation, paragraph ends and long words. */
  smart: boolean;
  /** Ease in over the first few words after play. */
  ramp: boolean;
  /** Scale of the extra time for long words (1 = the prototype's curve, 0 = none). Smart pauses only. */
  lengthWeight?: number;
  /** Extra time for rare words, less for common ones (0 = off). Keeps the average pace. */
  rarityWeight?: number;
}

/** Milliseconds to show word i. `sinceStart` = words shown since play was pressed.
 *  Skipped words (reading plan, FLAG_SKIP) take no time. */
export function delayFor(book: Pick<BookBase, 'words' | 'flags'>, i: number, s: TimingSettings, sinceStart: number): number {
  if (book.flags[i] & FLAG_SKIP) return 0;
  const base = 60000 / s.wpm;
  let m = 1;
  if (s.smart) {
    const w = book.words[i] || '';
    if (w.length > 8) m += (s.lengthWeight ?? 1) * Math.min(0.6, (w.length - 8) * 0.06);
    if (SENTENCE_END.test(w)) m += 1.1;
    else if (CLAUSE_END.test(w)) m += 0.5;
    if (book.flags[i] & FLAG_PARA_END) m += 0.9;
  }
  if (s.rarityWeight) m = Math.max(0.5, m + rarityBoost(book.words[i] || '', wordStats(book.words), s.rarityWeight));
  if (s.ramp && sinceStart < 5) m *= 1 + (5 - sinceStart) * 0.14;
  return base * m;
}

/** Milliseconds to show the chunk [a, b): its words' times added up, so wpm holds. */
export function chunkDelay(book: Pick<BookBase, 'words' | 'flags'>, a: number, b: number, s: TimingSettings, sinceStart: number): number {
  let t = 0;
  for (let i = a; i < b; i++) t += delayFor(book, i, s, sinceStart + (i - a));
  return t;
}

/** Average slowdown from smart pauses (read-aloud is paced by the voice instead). */
export function avgMultiplier(smart: boolean, voice: boolean): number {
  return smart && !voice ? 1.22 : 1;
}

/* ---------------------------------------------------------------- navigation */
type Stream = Pick<BookBase, 'words' | 'flags'>;

const isSentEnd = (b: Stream, j: number) => j < 0 || SENTENCE_END.test(b.words[j]) || !!(b.flags[j] & FLAG_PARA_END);

export function sentenceStart(b: Stream, i: number): number {
  let j = i;
  while (j > 0 && !isSentEnd(b, j - 1)) j--;
  return j;
}
export function prevSentence(b: Stream, i: number): number {
  let s = sentenceStart(b, i);
  if (i - s < 2 && s > 0) s = sentenceStart(b, s - 1);
  return s;
}
export function nextSentence(b: Stream, i: number): number {
  const n = b.words.length;
  let j = i;
  while (j < n - 1 && !isSentEnd(b, j)) j++;
  return Math.min(n - 1, j + 1);
}
export function paraStart(b: Stream, i: number): number {
  let j = i;
  while (j > 0 && !(b.flags[j - 1] & FLAG_PARA_END)) j--;
  return j;
}
export function prevParagraph(b: Stream, i: number): number {
  let s = paraStart(b, i);
  if (i - s < 2 && s > 0) s = paraStart(b, s - 1);
  return s;
}
export function nextParagraph(b: Stream, i: number): number {
  const n = b.words.length;
  let j = i;
  while (j < n - 1 && !(b.flags[j] & FLAG_PARA_END)) j++;
  return Math.min(n - 1, j + 1);
}

/** TOC sorted by position, keeping the original order for ties. */
export function sortToc(toc: TocEntry[]): { entry: TocEntry; i: number }[] {
  return toc.map((entry, i) => ({ entry, i })).sort((a, b) => a.entry.wordIndex - b.entry.wordIndex || a.i - b.i);
}

/** Position in a sorted TOC of the chapter containing word i (-1 before the first). */
export function chapterPosFor(sorted: { entry: TocEntry }[], i: number): number {
  let lo = 0, hi = sorted.length - 1, ans = -1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (sorted[mid].entry.wordIndex <= i) { ans = mid; lo = mid + 1; } else hi = mid - 1;
  }
  return ans;
}

/** Unique word indices of chapter starts, ascending. */
export function chapterStarts(sorted: { entry: TocEntry }[]): number[] {
  const out: number[] = [];
  for (const t of sorted) if (out[out.length - 1] !== t.entry.wordIndex) out.push(t.entry.wordIndex);
  return out;
}

export function prevChapter(sorted: { entry: TocEntry }[], i: number): number {
  const starts = chapterStarts(sorted);
  let k = -1;
  for (let j = 0; j < starts.length; j++) if (starts[j] <= i) k = j;
  if (k < 0) return 0;
  if (i - starts[k] > 15 || k === 0) return starts[k];
  return starts[k - 1];
}

/** Next chapter start, or -1 when already in the last chapter. */
export function nextChapter(sorted: { entry: TocEntry }[], i: number): number {
  const next = chapterStarts(sorted).find((s) => s > i);
  return next === undefined ? -1 : next;
}

/* ---------------------------------------------------------------- stats */
export function fmtTime(min: number): string {
  if (min < 1) return '<1 min';
  const h = Math.floor(min / 60), m = Math.round(min % 60);
  return h ? `${h}h ${m}m` : `${m} min`;
}
