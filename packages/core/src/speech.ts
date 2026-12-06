/* What a voice should say for a printed word, and how long it takes to say.
 * Shared by every voice engine (browser voices now, Kokoro later). Ported from
 * prototypes/focal_reader/js/app.js. */
import type { BookBase } from './book';

export const HAS_SPEAKABLE = /[\p{L}\p{N}]/u;
const URL_RE = /^(https?:\/\/|www\.)\S+$/i;

/** What the voice should actually say for a word ('' = skip silently). */
export function spokenForm(w: string): string {
  if (URL_RE.test(w)) return 'link';
  // Asterisk lookalikes (e.g. "meet∗" from an unlinked note marker) make some macOS
  // voices stop reporting word positions, freezing the display while speech continues.
  w = w.replace(/[∗⁎✱﹡＊]/g, '');
  if (!HAS_SPEAKABLE.test(w)) return ''; // * * *, §, —, … : nothing useful to voice
  return w;
}

const CJK = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]/gu;

/** Estimated syllables in a spoken word (vowel groups, silent-e rule; digits and CJK
 *  characters ≈ 1 each; other scripts ≈ letters / 3). Good enough on average. */
export function unitsOf(spoken: string): number {
  if (!spoken) return 0;
  const w = spoken.normalize('NFD').replace(/\p{M}/gu, '').toLowerCase();
  let n = 0;
  const latin = w.replace(/[^a-z]/g, '');
  if (latin) {
    const groups = latin.match(/[aeiouy]+/g);
    let syl = groups ? groups.length : 1;
    if (syl > 1 && /[^aeiouy]e$/.test(latin) && !/[^aeiouy]le$/.test(latin)) syl--; // silent e
    n += Math.max(1, syl);
  }
  n += (w.match(/\p{N}/gu) || []).length;
  const cjk = (w.match(CJK) || []).length;
  n += cjk;
  const otherLetters = (w.match(/\p{L}/gu) || []).length - latin.length - cjk;
  if (otherLetters > 0) n += Math.max(1, Math.round(otherLetters / 3));
  return n;
}

/** Average units per word over the whole book (cached on the book). */
export function unitsPerWord(book: Pick<BookBase, 'words' | 'unitsPerWord'>): number {
  if (!book.unitsPerWord) {
    let total = 0;
    for (const w of book.words) total += unitsOf(spokenForm(w));
    book.unitsPerWord = Math.max(1, total / Math.max(1, book.words.length));
  }
  return book.unitsPerWord;
}
