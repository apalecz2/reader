/* Spoken-form replacements: words that should be *read differently*, not skipped.
 * Port of skip_marker/ai/spoken.py.
 *
 * A replacement covers words [w0, w1) and gives `say`, what the reader speaks
 * instead. The page and the RSVP word still show the original; only speech changes.
 *
 * Two sources: rules here (glued note markers, a fixed abbreviation table, numbered
 * headings under a part heading), and models (anything needing context). Models
 * can't write freely: checkSay() rejects a replacement that brings in words that are
 * neither in the passage, nor number words, nor short-list expansions, nor the names
 * the book uses for its own parts. */
import { Proposal, type Block, type Doc } from './doc';
import type { CleanPrefs } from './prompts';
import * as full from './fullSpoken';
import { splitWs, strip } from './py';

const SOURCE = 'rule';
/** Words a single replacement may cover. */
export const MAX_WORDS = 8;
export const MAX_SAY_WORDS = 16;
/** In full spoken mode numbers are written out, so a spoken form may run longer. */
export const MAX_SAY_WORDS_FULL = 28;

/* ------------------------------------------------------------ vocabulary a replacement may add */
export const NUMBER_WORDS = new Set(splitWs(`zero oh one two three four five six seven eight nine ten eleven twelve thirteen fourteen fifteen
sixteen seventeen eighteen nineteen twenty thirty forty fifty sixty seventy eighty ninety hundred thousand million
first second third fourth fifth sixth seventh eighth ninth tenth eleventh twelfth thirteenth twentieth hundredth
point and`));

export const EXPANSION_WORDS = new Set(splitWs(`circa about that is for example compare see namely et cetera etcetera and following
section sections chapter chapters book books part parts volume volumes page pages line lines verse verses note notes
number numbers paragraph paragraphs figure figures table tables fragment fragments letter letters discourse discourses
to through versus the of a b c d e anno domini before christ common era saint doctor mister ibidem same place`));

/* ------------------------------------------------------------ roman numerals */
const ROMAN_RE = /^(?=[IVXLC])(C{0,3})(XC|XL|L?X{0,3})(IX|IV|V?I{0,3})$/;
const RV: Record<string, number> = { I: 1, V: 5, X: 10, L: 50, C: 100 };

export function romanValue(s: string): number | null {
  if (!s || !ROMAN_RE.test(s)) return null;
  let total = 0;
  for (let i = 0; i < s.length; i++) {
    const v = RV[s[i]];
    total += i + 1 < s.length && RV[s[i + 1]] > v ? -v : v;
  }
  return total;
}

/* ------------------------------------------------------------ the guard */
const WORD = /[A-Za-zÀ-ɏ]+/g;
const DIGITS = /\d+/g;
const words = (s: string) => s.match(WORD) || [];

function stem(w: string): string {
  w = strip(w.toLowerCase(), '’\'');
  return w.length > 3 && w.endsWith('s') ? w.slice(0, -1) : w;
}

/** Names the book uses for its own divisions, taken from its headings ("BOOK I", "THE DISCOURSES"). */
export function structuralWords(doc: Doc): Set<string> {
  if (doc._structural) return doc._structural;
  const out = new Set<string>();
  for (const b of doc.blocks) if (b.kind === 'h' && b.nWords <= 6) for (const w of words(b.text)) out.add(stem(w));
  doc._structural = out;
  return out;
}

/** An error message if `say` adds content that isn't in the book, else null.
 *  `fullMode` (the "Read aloud in full" preset) also allows the full words a shortened form,
 *  symbol or unit stands for. */
export function checkSay(doc: Doc, block: Block, original: string, say: string, fullMode = false): string | null {
  if (!say.trim()) return 'say is empty; to drop the words, mark them with a skip category instead';
  const most = fullMode ? MAX_SAY_WORDS_FULL : MAX_SAY_WORDS;
  if (splitWs(say).length > most) return `say may have at most ${most} words`;
  const allowed = new Set([...words(block.text).map(stem), ...structuralWords(doc)]);
  for (const w of NUMBER_WORDS) allowed.add(stem(w));
  for (const w of EXPANSION_WORDS) allowed.add(stem(w));
  if (fullMode) for (const w of full.FULL_WORDS) allowed.add(stem(w));
  const fresh = [...new Set(words(say).filter((w) => !allowed.has(stem(w)) && w.length > 1 &&
    !(fullMode && full.expandsShortForm(w, original))))].sort();
  if (fresh.length) {
    return fullMode
      ? `say adds words that are not in the text: ${fresh.join(', ')}. Use only words from the passage, number words, ` +
        'and the full words a shortened form, symbol or unit in the marked text stands for'
      : `say adds words that are not in the text: ${fresh.join(', ')}. Use only words from the passage, ` +
        "number words, or the book's own names for its parts";
  }
  const nums = new Set(block.text.match(DIGITS) || []);
  for (const w of splitWs(original)) {
    const v = romanValue(strip(w, '.,;:()[]’”'));
    if (v) nums.add(String(v));
  }
  const bad = [...new Set((say.match(DIGITS) || []).filter((d) => !nums.has(d)))].sort((a, b) => parseInt(a, 10) - parseInt(b, 10));
  if (bad.length) return `say has numbers that are not in the original: ${bad.join(', ')}`;
  return null;
}

/* ------------------------------------------------------------ rules */
const NOT_GLUED = new Set(['p', 'pp', 'fig', 'no', 'vol', 'ch', 'cf', 'ps', 'v', 'vv', 'art', 'sec', 'ed', 'op', 'nos', 'fn']);
const GLUED_RE = /^(?<base>.*[A-Za-zÀ-ɏ][A-Za-zÀ-ɏ’'-]*[.,;:!?’”"')\]]*?)(?<mark>[∗*†‡]+|(?<=[.,;:!?’”"')\]])\d{1,3})$/;

const LEAD = /^[([“‘"']+/;
const TRAIL = /[,;:)\]”’"']+$/;

/** token → spoken. */
export const ABBREV: Record<string, string> = {
  'i.e.': 'that is', 'e.g.': 'for example', 'cf.': 'compare', 'etc.': 'et cetera', 'viz.': 'namely',
  'ibid.': 'ibidem', 'ff.': 'and following', '§': 'section', '§§': 'sections', '&': 'and',
};
/** Only before a number (or an era). */
export const BEFORE_NUMBER: Record<string, string> = {
  'c.': 'circa', 'ca.': 'circa', 'p.': 'page', 'pp.': 'pages', 'ch.': 'chapter', 'chap.': 'chapter',
  'vol.': 'volume', 'no.': 'number', 'No.': 'number', 'fig.': 'figure', 'Fig.': 'figure',
};
export const ERA: Record<string, string> = { AD: 'A.D.', ad: 'A.D.', BC: 'B.C.', bc: 'B.C.' };
const has = (o: Record<string, string>, k: string) => Object.prototype.hasOwnProperty.call(o, k);

const CIRCA_GLUED = /(?<![A-Za-z])ca?\.(?=\d)/; // "c.284", "c.152–c.129"
const CIRCA_GLUED_G = new RegExp(CIRCA_GLUED.source, 'g');

/** A real word with a marker stuck on ("end." in "end.12"), not "c.284", "III.11" or "p.12". */
function gluedOk(base: string): boolean {
  if (/\d/.test(base)) return false;
  const parts = base.match(/[A-Za-zÀ-ɏ’'-]+/g) || [];
  const last = strip(parts[parts.length - 1] || '', '’\'-');
  if (last.length < 2 || NOT_GLUED.has(last.toLowerCase()) || romanValue(last)) return false;
  return true;
}

const NUM = /^[([]?\d{1,4}(?:[-–]\d{1,4})?[)\],.;:]{0,2}$/;

function split(tok: string): [string, string, string] {
  const lead = LEAD.exec(tok)?.[0] ?? '';
  const rest = tok.slice(lead.length);
  const trail = TRAIL.exec(rest)?.[0] ?? '';
  return [lead, rest.slice(0, rest.length - trail.length), trail];
}

const UNITS = ['discourse', 'chapter', 'letter', 'essay', 'sermon', 'lecture', 'dialogue', 'fragment', 'section',
  'canto', 'poem', 'meditation', 'epistle'];
const PART_HEAD = /^(?<name>book|part|volume)\s+(?<num>[IVXLC]+|\d+)\.?$/i;
const NUM_HEAD = /^(?<roman>[IVXLC]+)[ .](?<n>\d{1,3})\.?$/;

/** What the book calls its numbered pieces, from its title or headings ("Discourses" → "discourse"). */
function unitName(doc: Doc): string | null {
  const texts = [doc.title || '', ...doc.blocks.filter((b) => b.kind === 'h' && b.nWords <= 6).map((b) => b.text)];
  for (const t of texts) for (const w of words(t.toLowerCase())) if (UNITS.includes(stem(w))) return stem(w);
  return null;
}

const capitalize = (s: string) => s.charAt(0).toUpperCase() + s.slice(1).toLowerCase();

/** Headings like "IV 13 On fear" under "BOOK IV": say "Book 4, discourse 13". Only when the
 *  roman numeral matches the enclosing part heading. */
export function headingNumbers(doc: Doc): Proposal[] {
  const out: Proposal[] = [];
  let part: [string, number] | null = null;
  let unit: string | null | undefined;
  for (const b of doc.blocks) {
    if (b.kind !== 'h') continue;
    const m = PART_HEAD.exec(b.text.trim());
    if (m) {
      const num = m.groups!.num;
      part = [capitalize(m.groups!.name), /^\d+$/.test(num) ? parseInt(num, 10) : romanValue(num.toUpperCase()) || 0];
      continue;
    }
    const ws = b.words;
    if (part === null || ws.length < 2) continue;
    const n = NUM_HEAD.exec(`${ws[0]} ${ws[1]}`);
    if (!n || romanValue(n.groups!.roman) !== part[1]) continue;
    if (unit === undefined) unit = unitName(doc) || '';
    const say = `${part[0]} ${part[1]}, ${unit ? unit + ' ' : ''}${parseInt(n.groups!.n, 10)}`;
    out.push(new Proposal(b.w0, b.w0 + 2, 'numbering', 'Numbered heading read as words', SOURCE, 0.85, b.id, b.id, say));
  }
  return out;
}

export function run(doc: Doc, prefs: CleanPrefs): Proposal[] {
  const cats = new Set(prefs.categories ?? []);
  const out: Proposal[] = cats.has('numbering') ? headingNumbers(doc) : [];
  for (const b of doc.blocks) {
    const ws = b.words;
    ws.forEach((tok, k) => {
      const w = b.w0 + k;
      if (cats.has('glued_marker')) {
        const m = GLUED_RE.exec(tok);
        if (m && gluedOk(m.groups!.base)) {
          out.push(new Proposal(w, w + 1, 'glued_marker', `Note marker '${m.groups!.mark}' stuck to a word`,
            SOURCE, 0.85, b.id, b.id, m.groups!.base));
          return;
        }
      }
      if (!cats.has('abbreviation')) return;
      const [lead, core, trail] = split(tok);
      const nxt = k + 1 < ws.length ? ws[k + 1] : '';
      const prv = k > 0 ? ws[k - 1] : '';
      let say: string | null = null;
      if (has(ABBREV, core)) say = ABBREV[core];
      else if (CIRCA_GLUED.test(core)) say = core.replace(CIRCA_GLUED_G, 'circa ');
      else if (has(BEFORE_NUMBER, core) && (NUM.test(nxt) || has(ERA, split(nxt)[1]))) say = BEFORE_NUMBER[core];
      else if (has(ERA, core) && (NUM.test(nxt) || NUM.test(prv))) say = ERA[core];
      if (say && say !== core) {
        out.push(new Proposal(w, w + 1, 'abbreviation', `'${core}' read aloud`, SOURCE, 0.9, b.id, b.id, lead + say + trail));
      }
    });
  }
  if (cats.has(full.CATEGORY)) {
    const taken = new Set<number>();
    for (const p of out) for (let w = p.w0; w < p.w1; w++) taken.add(w);
    out.push(...full.run(doc, taken));
  }
  return out;
}
