/* Drawing a word or chunk for RSVP: split around the focus letter (which sits on the
 * guide line) and styled by the fixation setting: the focus letter in colour ('pivot'),
 * the first part of every word bold ('bold'), or plain. */
import { pivotIndex } from '@reader/core';

export type Fixation = 'pivot' | 'bold' | 'plain';

const esc = (c: string) => (c === '&' ? '&amp;' : c === '<' ? '&lt;' : c === '>' ? '&gt;' : c);

/** Bold flags per character: the first ~45% of each word's letters. */
function boldMask(text: string): boolean[] {
  const mask = new Array<boolean>(text.length).fill(false);
  for (const m of text.matchAll(/[\p{L}\p{N}][\p{L}\p{N}'’-]*/gu)) {
    const n = Math.max(1, Math.ceil(m[0].length * 0.45));
    for (let k = 0; k < n; k++) mask[m.index! + k] = true;
  }
  return mask;
}

function html(text: string, mask: boolean[] | null, from: number, to: number): string {
  let out = '', open = false;
  for (let k = from; k < to; k++) {
    const b = !!mask?.[k];
    if (b !== open) { out += b ? '<b>' : '</b>'; open = b; }
    out += esc(text[k]);
  }
  return open ? out + '</b>' : out;
}

/** The text of words[a..b) and where its focus letter is (the middle word's). */
export function chunkText(words: readonly string[]): { text: string; pivot: number } {
  if (words.length <= 1) { const w = words[0] ?? ''; return { text: w, pivot: pivotIndex(w) }; }
  const mid = Math.floor(words.length / 2);
  let off = 0;
  for (let k = 0; k < mid; k++) off += words[k].length + 1;
  return { text: words.join(' '), pivot: off + pivotIndex(words[mid]) };
}

/** Fill the three spans (left of focus, focus letter, right of it). */
export function renderFocal(l: HTMLElement, p: HTMLElement, r: HTMLElement, words: readonly string[], fixation: Fixation) {
  const { text, pivot } = chunkText(words);
  const mask = fixation === 'bold' ? boldMask(text) : null;
  l.innerHTML = html(text, mask, 0, pivot);
  p.innerHTML = html(text, mask, pivot, Math.min(text.length, pivot + 1));
  r.innerHTML = html(text, mask, pivot + 1, text.length);
}
