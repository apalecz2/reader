/* Chunks: showing two to four words at a time. A word's index stays its identity: a
 * chunk is just the range [start, end) the reader shows for the word at index i.
 *
 * Chunks are a fixed partition of each sentence, made greedily from the sentence's
 * start, so the chunk containing a word is the same however the reader got there
 * (playing, stepping, or the voice moving word by word). A chunk never crosses a
 * sentence or paragraph end or a skipped word; in phrase mode it also ends at clause
 * punctuation, so chunks follow the sentence's own phrasing. */
import type { BookBase } from './book';
import { sentenceStart } from './reading';
import { CLAUSE_END, FLAG_PARA_END, FLAG_SKIP, SENTENCE_END } from './words';

type Stream = Pick<BookBase, 'words' | 'flags'>;

export interface ChunkOptions {
  /** Most words per chunk (1 = one word at a time). */
  size: number;
  /** End chunks at clause punctuation (commas, semicolons, dashes). */
  phrase: boolean;
  /** Most characters per chunk, spaces included (a long word still gets its own chunk). */
  maxChars?: number;
}

const MAX_SCAN = 240;

const endsHere = (s: Stream, j: number, phrase: boolean) =>
  !!(s.flags[j] & FLAG_PARA_END) || SENTENCE_END.test(s.words[j]) || (phrase && CLAUSE_END.test(s.words[j]));

/** The chunk [start, end) shown for word i. A skipped word is its own (unshown) chunk. */
export function chunkAt(s: Stream, i: number, o: ChunkOptions): [number, number] {
  const n = s.words.length;
  if (i < 0 || i >= n) return [i, i + 1];
  if (o.size <= 1 || s.flags[i] & FLAG_SKIP) return [i, i + 1];
  const maxChars = o.maxChars ?? 24;
  let a = Math.max(sentenceStart(s, i), i - MAX_SCAN);
  for (;;) {
    while (a < i && s.flags[a] & FLAG_SKIP) a++;
    let b = a + 1, chars = s.words[a].length;
    if (!endsHere(s, a, o.phrase)) {
      while (b < n && b - a < o.size && !(s.flags[b] & FLAG_SKIP)) {
        const len = chars + 1 + s.words[b].length;
        if (len > maxChars) break;
        chars = len;
        b++;
        if (endsHere(s, b - 1, o.phrase)) break;
      }
    }
    if (b > i) return [a, b];
    a = b;
  }
}
