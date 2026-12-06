/* Deterministic pre-pass: cheap, fast, and can't hallucinate. Port of skip_marker/ai/rules.py.
 *
 * Catches running headers/footers, page numbers, URLs and PDF superscript note markers,
 * plus the spoken-form rules. AI processors are told about these marks so they don't
 * redo them. Runs free on import (no model). */
import { Proposal, type Block, type Doc } from './doc';
import type { CleanPrefs } from './prompts';
import { pyLen } from './py';
import * as spoken from './spoken';

const SOURCE = 'rule';
/** Top/bottom fraction of the page treated as header/footer area. */
const BAND = 0.09;

const ROMAN = '[ivxlcdm]{1,7}';
export const PAGE_RE = new RegExp(`^(?:page\\s+)?(?:\\d{1,4}|${ROMAN})(?:\\s*(?:of|/)\\s*\\d{1,4})?$|^[-–—]\\s*\\d{1,4}\\s*[-–—]$`, 'i');
// Python's \w is Unicode: letters, digits, underscore.
const W = '[\\p{L}\\p{N}_]';
export const URL_RE = new RegExp(
  `^[(\\[<"'“]*(?:https?://|ftp://|www\\.|doi:|mailto:)\\S+$` +
  `|^[(\\[<"'“]*(?:${W}|[.+-])+@(?:${W}|-)+\\.(?:${W}|[.-])+[)\\]>"'”.,;:]*$` +
  `|^[(\\[<"'“]*(?:(?:${W}|-)+\\.)+(?:com|org|net|edu|gov|io|co|uk|de|info|ly|me)(?:/\\S*)?[)\\]>"'”.,;:]*$`,
  'iu',
);
export const NOTE_RE = /^(?:\d{1,3}|[*†‡§¶]{1,3})$/;

export function inBand(b: Block): boolean {
  return b.y !== null && (b.y < BAND || (b.y2 !== null ? b.y2 : b.y) > 1 - BAND);
}

export function run(doc: Doc, prefs: CleanPrefs): Proposal[] {
  const cats = new Set(prefs.categories ?? []);
  const out: Proposal[] = [];
  const minRep = doc.kind === 'pdf' ? Math.max(3, Math.trunc(doc.pages * 0.15)) : 3;

  for (const b of doc.blocks) {
    const text = b.text.trim();
    if (!text) continue;
    const short = pyLen(text) <= 120 && b.nWords <= 16;

    if (cats.has('page_number') && short && PAGE_RE.test(text) && (doc.kind !== 'pdf' || inBand(b) || b.nWords === 1)) {
      out.push(new Proposal(b.w0, b.w1, 'page_number', 'Page number', SOURCE, inBand(b) ? 0.95 : 0.7, b.id, b.id));
      continue;
    }

    if (cats.has('header_footer') && short && doc.kind === 'pdf' && inBand(b) && b.repeats >= minRep) {
      out.push(new Proposal(b.w0, b.w1, 'header_footer',
        `Repeated on ${b.repeats} pages at page ${b.y! < 0.5 ? 'top' : 'bottom'}`, SOURCE, 0.9, b.id, b.id));
      continue;
    }

    if (cats.has('url')) {
      const ws = b.words;
      let k = 0;
      while (k < ws.length) {
        if (URL_RE.test(ws[k])) {
          let j = k;
          while (j + 1 < ws.length && URL_RE.test(ws[j + 1])) j++;
          const whole = k === 0 && j === ws.length - 1;
          out.push(new Proposal(b.w0 + k, b.w0 + j + 1, 'url', whole ? 'Link' : 'Web address in text', SOURCE, 0.9, b.id, b.id));
          k = j + 1;
        } else k++;
      }
    }
  }
  if (cats.has('footnote_marker') && doc.small.size) out.push(...pdfNoteMarkers(doc, doc.small));
  const marked = new Set(out.map((p) => `${p.w0}:${p.w1}`));
  for (const p of spoken.run(doc, prefs)) if (!marked.has(`${p.w0}:${p.w1}`)) out.push(p);
  return out;
}

/** Superscript markers need per-word sizes, which only the page parser has; it sends them as hints. */
export function pdfNoteMarkers(doc: Doc, wordHeights: Map<number, number>): Proposal[] {
  const out: Proposal[] = [];
  for (const [w, rel] of wordHeights) {
    const b = doc.blockAt(w);
    if (!b) continue;
    const tok = b.words[w - b.w0];
    if (NOTE_RE.test(tok) && rel < 0.8) out.push(new Proposal(w, w + 1, 'footnote_marker', 'Small raised note number', SOURCE, 0.75, b.id, b.id));
  }
  return out;
}
