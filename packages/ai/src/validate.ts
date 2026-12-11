/* Turn what a model said into real word ranges, or into an error the model can act on.
 * Port of skip_marker/ai/validate.py. */
import { Proposal, type Doc } from './doc';
import { REPLACE } from './prompts';
import { pyRepr, splitWs } from './py';
import * as spoken from './spoken';

/** Marks in these categories may legitimately span many blocks (a whole index or endnote section). */
export const BIG = new Set(['index', 'toc', 'front_matter', 'footnote_body', 'code', 'table', 'citation', 'other']);
export const MAX_WORDS_SMALL = 300;
export const MAX_WORDS_BIG = 20000;

export class Invalid extends Error {
  constructor(message: string) { super(message); this.name = 'Invalid'; }
}

function toInt(v: unknown, name: string): number {
  if (typeof v === 'boolean' || !(typeof v === 'number' || typeof v === 'string')) throw new Invalid(`'${name}' must be an integer`);
  if (typeof v === 'number') {
    if (!Number.isFinite(v)) throw new Invalid(`'${name}' must be an integer, got ${pyRepr(v)}`);
    return Math.trunc(v);
  }
  const s = v.trim();
  if (!/^[+-]?\d+$/.test(s.replace(/_/g, ''))) throw new Invalid(`'${name}' must be an integer, got ${pyRepr(v)}`);
  return parseInt(s.replace(/_/g, ''), 10);
}

export type RawMark = Record<string, unknown>;

/** raw = {from, to?, words?, category, reason, confidence?, say?}. Throws Invalid with a fixable message. */
export function resolve(doc: Doc, raw: unknown, allowed: Set<string>, source: string): Proposal {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new Invalid('each mark must be an object');
  let r = raw as RawMark;
  if (!('from' in r) && 'block' in r) r = { ...r, from: r.block };
  if (!('from' in r)) throw new Invalid("missing 'from' (first block id)");
  let a = toInt(r.from, 'from');
  let b = toInt(r.to !== undefined && r.to !== null ? r.to : a, 'to');
  if (a > b) [a, b] = [b, a];
  const cat = r.category as string;
  if (typeof cat !== 'string' || !allowed.has(cat)) {
    throw new Invalid(`category ${pyRepr(cat)} is not enabled; use one of: ${[...allowed].sort().join(', ')}`);
  }
  for (const bid of [a, b]) {
    if (!doc.byId.has(bid)) {
      throw new Invalid(`block #${bid} does not exist (blocks are #${doc.blocks[0].id}–#${doc.blocks[doc.blocks.length - 1].id})`);
    }
  }
  const first = doc.byId.get(a)!, last = doc.byId.get(b)!;
  let w0 = first.w0, w1 = last.w1;
  const words = r.words;
  if (words && !(Array.isArray(words) && words.length === 0)) {
    if (a !== b) throw new Invalid("'words' only works when from == to (one block)");
    if (!Array.isArray(words) || words.length !== 2) throw new Invalid("'words' must be [first, last]");
    let i = toInt(words[0], 'words[0]'), j = toInt(words[1], 'words[1]');
    if (i > j) [i, j] = [j, i];
    const n = first.nWords;
    if (i < 0 || j >= n) throw new Invalid(`block #${a} has ${n} words (positions 0–${n - 1}); got [${i}, ${j}]`);
    w0 = first.w0 + i;
    w1 = first.w0 + j + 1;
  }
  let say: string | null = null;
  const rawSay = r.say;
  if (REPLACE.has(cat)) {
    if (typeof rawSay !== 'string') throw new Invalid(`${cat} marks need 'say': how the words should be spoken`);
    if (a !== b) throw new Invalid('rewording works inside one block: from must equal to');
    if (w1 - w0 > spoken.MAX_WORDS) {
      throw new Invalid(`rewording may cover at most ${spoken.MAX_WORDS} words; use 'words' to mark only the words that change`);
    }
    say = splitWs(rawSay).join(' ');
    const problem = spoken.checkSay(doc, first, doc.textOf(w0, w1), say, allowed.has('spoken'));
    if (problem) throw new Invalid(problem);
    if (say === doc.textOf(w0, w1)) throw new Invalid('say is the same as the printed text; nothing to change');
  } else if (typeof rawSay === 'string' && rawSay.trim()) {
    throw new Invalid(`'say' is only for reword categories (${[...REPLACE].filter((c) => c !== 'reword' && allowed.has(c)).sort().join(', ')}); ` +
      `${cat} marks are skipped`);
  }
  const limit = BIG.has(cat) ? MAX_WORDS_BIG : MAX_WORDS_SMALL;
  if (w1 - w0 > limit) {
    throw new Invalid(`mark covers ${w1 - w0} words; ${cat} marks may cover at most ${limit}. ` +
      'Mark smaller ranges, or check the category.');
  }
  if (w1 <= w0) throw new Invalid(`block #${a} has no words`);
  let conf = Number(r.confidence ?? 0.8);
  if (r.confidence === null || typeof r.confidence === 'boolean' || Number.isNaN(conf)) conf = r.confidence === true ? 1 : r.confidence === false ? 0 : 0.8;
  const reason = String(r.reason ?? '').trim().slice(0, 200) || cat;
  return new Proposal(w0, w1, cat, reason, source, Math.max(0, Math.min(1, conf)), first.id, last.id, say);
}

export function resolveAll(doc: Doc, raws: unknown, allowed: Set<string>, source: string): [Proposal[], string[]] {
  const props: Proposal[] = [], errors: string[] = [];
  (Array.isArray(raws) ? raws : []).forEach((raw, k) => {
    try {
      props.push(resolve(doc, raw, allowed, source));
    } catch (e) {
      if (!(e instanceof Invalid)) throw e;
      errors.push(`mark ${k + 1} (${brief(raw)}): ${e.message}`);
    }
  });
  return [props, errors];
}

function brief(raw: unknown): string {
  if (!raw || typeof raw !== 'object') return '?';
  const r = raw as RawMark;
  const v = (x: unknown) => (x === undefined || x === null ? 'None' : String(x));
  return `from=${v(r.from)} to=${v(r.to)} category=${v(r.category)}`;
}

/** Collapse duplicates: identical ranges, or a range inside another of the same category. */
export function merge(props: Proposal[]): Proposal[] {
  const sorted = [...props].sort((p, q) => p.w0 - q.w0 || (q.w1 - q.w0) - (p.w1 - p.w0));
  const out: Proposal[] = [];
  for (const p of sorted) {
    let dup: Proposal | null = null;
    const tail = out.slice(-20).reverse();
    for (const q of tail) {
      if (q.w1 <= p.w0 && q.w0 < p.w0 - 5000) break;
      const same = q.w0 === p.w0 && q.w1 === p.w1 && (q.say === null) === (p.say === null);
      const inside = q.category === p.category && q.w0 <= p.w0 && p.w1 <= q.w1 && p.say === null;
      if (same || inside) { dup = q; break; }
    }
    if (dup) {
      for (const s of p.sources) if (!dup.sources.includes(s)) dup.sources.push(s);
      dup.confidence = Math.max(dup.confidence, p.confidence);
    } else out.push(p);
  }
  return out;
}
