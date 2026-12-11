/* Clean-up from any AI chat: a prompt the user copies into their own AI (with the original
 * file attached), and the parser that turns the AI's reply back into marks.
 *
 * A chat AI only sees the original file, not our blocks, so it can't point at block ids.
 * It quotes the text instead: `text` (a few words, exactly as printed), or `start` + `end`
 * for long spans, with optional `before` / `after` context to say which occurrence. We find
 * the quotes in the book's word stream, so marks still land on real word ranges, and the
 * user reviews every one like any other run. */
import { Proposal, proposalId, type Doc } from './doc';
import { CATEGORIES, REPLACE } from './prompts';
import { BIG, MAX_WORDS_BIG, MAX_WORDS_SMALL } from './validate';

export const CHAT_FORMAT = 'reader-cleanup';
export const CHAT_SOURCE = 'chat';

/* ------------------------------------------------------------ what to ask for */
/** Categories only used with chat AIs (labels for the review list). */
export const CHAT_CATEGORIES: Record<string, [string, string]> = {
  spoken: ['Other spoken forms',
    'Numbers, symbols, units, dates, math and anything else a narrator would say in words: ' +
    "'$5' → 'five dollars', '1990s' → 'nineteen nineties', '3 km' → 'three kilometres', 'x²' → 'x squared'."],
};

export type ChatAction = 'skip' | 'say' | 'keep';

/** The categories offered in the prompt editor, in order, with the actions each allows. */
export const CHAT_OPTIONS: { id: string; actions: ChatAction[] }[] = [
  { id: 'page_number', actions: ['skip', 'keep'] },
  { id: 'header_footer', actions: ['skip', 'keep'] },
  { id: 'footnote_marker', actions: ['skip', 'keep'] },
  { id: 'glued_marker', actions: ['say', 'keep'] },
  { id: 'footnote_body', actions: ['skip', 'keep'] },
  { id: 'caption', actions: ['skip', 'say', 'keep'] },
  { id: 'url', actions: ['skip', 'say', 'keep'] },
  { id: 'citation', actions: ['skip', 'say', 'keep'] },
  { id: 'toc', actions: ['skip', 'keep'] },
  { id: 'index', actions: ['skip', 'keep'] },
  { id: 'front_matter', actions: ['skip', 'keep'] },
  { id: 'table', actions: ['skip', 'say', 'keep'] },
  { id: 'code', actions: ['skip', 'say', 'keep'] },
  { id: 'abbreviation', actions: ['say', 'keep'] },
  { id: 'numbering', actions: ['say', 'keep'] },
  { id: 'spoken', actions: ['say', 'keep'] },
];

export type ChatPreset = 'minimal' | 'standard' | 'spoken' | 'custom';

export interface ChatPrefs {
  preset: ChatPreset;
  /** category → action; missing = keep. */
  actions: Record<string, ChatAction>;
  instructions: string;
  /** Optional: only this part of the book (e.g. "chapters 1–5"). */
  part: string;
}

const actionsOf = (skip: string[], say: string[]): Record<string, ChatAction> =>
  Object.fromEntries([...skip.map((c) => [c, 'skip']), ...say.map((c) => [c, 'say'])]);

export const CHAT_PRESETS: Record<Exclude<ChatPreset, 'custom'>, { label: string; note: string; actions: Record<string, ChatAction>; instructions: string }> = {
  minimal: {
    label: 'Just page clutter',
    note: 'Only page numbers and running headers and footers. Everything else reads as printed.',
    actions: actionsOf(['page_number', 'header_footer'], []),
    instructions: '',
  },
  standard: {
    label: 'Standard clean-up',
    note: 'Skips what isn’t part of the flowing text (notes, captions, contents, index, links) and fixes the few words that read badly.',
    actions: actionsOf(
      ['page_number', 'header_footer', 'footnote_marker', 'footnote_body', 'caption', 'url', 'citation', 'toc', 'index', 'front_matter'],
      ['glued_marker', 'abbreviation', 'numbering'],
    ),
    instructions: '',
  },
  spoken: {
    label: 'Full “as spoken”',
    note: 'Everything a narrator would do: skip the clutter, and say numbers, symbols, citations, links and tables the way they’d be read aloud.',
    actions: actionsOf(
      ['page_number', 'header_footer', 'footnote_marker', 'footnote_body', 'toc', 'index', 'front_matter', 'code'],
      ['glued_marker', 'abbreviation', 'numbering', 'spoken', 'caption', 'url', 'citation', 'table'],
    ),
    instructions: '',
  },
};

export const DEFAULT_CHAT_PREFS: ChatPrefs = { preset: 'standard', actions: { ...CHAT_PRESETS.standard.actions }, instructions: '', part: '' };

export function chatLabel(category: string): string {
  return CHAT_CATEGORIES[category]?.[0] ?? CATEGORIES[category]?.[0] ?? category;
}
function chatDefinition(category: string): string {
  return CHAT_CATEGORIES[category]?.[1] ?? CATEGORIES[category]?.[1] ?? '';
}

/** What "say" means for categories that are normally skipped. */
const SAY_HOW: Record<string, string> = {
  caption: 'say the caption as a short spoken aside, using only its own words (e.g. "Figure 3: the harbour at dawn")',
  url: 'say it the way a narrator would ("example dot com"), or just the site name',
  citation: 'say it naturally ("Smith, 2004" → "Smith, two thousand four"), dropping brackets and page ranges',
  table: 'read the table out as short plain sentences, using only what is in the table',
  code: 'describe it in one short sentence of plain words, without reading symbols aloud',
};

/** The prompt to paste into any AI chat, with the original file attached. */
export function chatPrompt(prefs: ChatPrefs, book?: { title?: string; file?: string }): string {
  const skip = CHAT_OPTIONS.filter((o) => prefs.actions[o.id] === 'skip').map((o) => o.id);
  const say = CHAT_OPTIONS.filter((o) => prefs.actions[o.id] === 'say').map((o) => o.id);
  const custom = prefs.instructions.trim();
  const part = prefs.part.trim();
  const fullSpoken = say.includes('spoken');

  const what = book?.title || book?.file
    ? `the attached document ("${[book.title, book.file && book.file !== book.title ? book.file : ''].filter(Boolean).join('", file "')}")`
    : 'the attached document';

  const L: string[] = [];
  L.push(`You are preparing ${what} to be read aloud by a text-to-speech reader app.`);
  L.push('You do NOT rewrite the document. You return a list of MARKS that point at its text by quoting it. ' +
    'Each mark either SKIPS some text (it is not spoken) or says how some text should be SPOKEN instead (the page still shows the original).');
  L.push('');
  if (part) L.push(`Only work on this part of the document: ${part}. Ignore everything outside it.\n`);

  L.push('## What to mark');
  if (skip.length) {
    L.push('SKIP these (never spoken):');
    for (const c of skip) L.push(`- ${c}: ${chatLabel(c)}. ${chatDefinition(c)}`);
  }
  if (say.length) {
    L.push('SPEAK these differently (give "say"):');
    for (const c of say) {
      const how = SAY_HOW[c] ? ` Here: ${SAY_HOW[c]}.` : '';
      L.push(`- ${c}: ${chatLabel(c)}. ${chatDefinition(c)}${how}`);
    }
  }
  if (custom) L.push(`- other: the user's own instructions: "${custom}". Use "action": "skip" or "say" as the instructions require.`);
  if (!skip.length && !say.length && !custom) L.push('(Nothing is enabled: return an empty list.)');
  const keep = CHAT_OPTIONS.filter((o) => !prefs.actions[o.id] || prefs.actions[o.id] === 'keep').map((o) => chatLabel(o.id).toLowerCase());
  if (keep.length) L.push(`Leave these as printed (do not mark them): ${keep.join('; ')}.`);
  L.push('Never mark ordinary body text, chapter titles, section headings, dialogue, epigraphs or block quotes ' +
    "unless the user's instructions ask for it. If unsure, leave it alone.");
  if (fullSpoken) {
    L.push('The goal is a version that sounds as natural as possible read aloud, as an audiobook narrator would read it. ' +
      'Go through the whole text carefully and mark every place a narrator would say something other than the printed characters.');
  }
  L.push('');

  L.push('## How to quote');
  L.push('- "text": the exact words as printed in the document, with the same spelling and punctuation. Keep it short: 1 to 12 words.');
  L.push('- For anything longer than 12 words (a whole index, a contents list, a long footnote), give "start" (the first 4 to 8 words) and "end" (the last 4 to 8 words) instead of "text".');
  L.push('- "before" / "after": the 3 to 6 words printed just before / after it. Give at least one of them whenever the text is short ' +
    '(a page number, a symbol, a footnote number) or could appear more than once, so the app can find the right place.');
  L.push('- "all": true marks every place the exact same text appears. Use it only for text repeated identically, like a running header ' +
    '("THE REPUBLIC" at the top of every page) or a rewording that is always right (e.g. "e.g." → "for example"). Never use it for page numbers.');
  L.push('- List marks in reading order, from the start of the document to the end. Do not skip ahead.');
  L.push('');

  if (say.length || custom) {
    L.push('## How to write "say"');
    L.push('- Mark only the words that change, never a whole sentence around them.');
    L.push('- Write exactly what a narrator would speak: words, not symbols. "say" must keep the meaning of the printed text. ' +
      'Never summarise, translate, correct, or add information.');
    L.push('');
  }

  L.push('## Output format');
  L.push('Reply with one JSON code block in exactly this shape (no other text inside the block):');
  L.push('```json');
  const ex: Record<string, unknown>[] = [
    { action: 'skip', category: 'page_number', text: '147', before: 'walked slowly into the', after: 'room and sat down', reason: 'page number' },
    { action: 'skip', category: 'header_footer', text: 'THE REPUBLIC', all: true, reason: 'running header' },
  ];
  if (say.length) {
    ex.push({ action: 'say', category: say.includes('abbreviation') ? 'abbreviation' : say[0], text: 'e.g.', say: 'for example', all: true, reason: 'abbreviation' });
  }
  ex.push({ action: 'skip', category: skip.includes('index') ? 'index' : skip[0] ?? 'other', start: 'Index Abelard, Peter, 12', end: 'Zeno of Citium, 45, 112', reason: 'back-of-book index' });
  L.push(`{"format": "${CHAT_FORMAT}", "version": 1, "done": true, "marks": [`);
  L.push(ex.map((m) => '  ' + JSON.stringify(m)).join(',\n'));
  L.push(']}');
  L.push('```');
  L.push('Fields: "action" ("skip" or "say"), "category" (one of the ids above' + (custom ? ', or "other"' : '') + '), ' +
    '"text" or "start"+"end", optional "before", "after", "all", "say" (required when action is "say"), and a short "reason" (under 10 words).');
  L.push('');
  L.push('## Long documents');
  L.push('If the list is too long for one reply, stop after a complete mark, close the JSON block, set "done": false, ' +
    'and write CONTINUE on the line after it. When the user replies "continue", carry on from exactly where you stopped, ' +
    'in a new JSON block of the same shape. Set "done": true in the last block.');
  return L.join('\n');
}

/* ------------------------------------------------------------ reading the reply */
export interface ChatMark {
  action?: string;
  category?: string;
  text?: string;
  start?: string;
  end?: string;
  before?: string;
  after?: string;
  all?: boolean;
  say?: string;
  reason?: string;
}

/** Strip trailing commas and other small slips chat models make. */
function looseParse(s: string): unknown {
  try { return JSON.parse(s); } catch { /* try a repair */ }
  return JSON.parse(s.replace(/,\s*([\]}])/g, '$1').replace(/[“”]/g, (q) => (q === '“' ? '"' : '"')));
}

/** Balanced {...} or [...] segments in free text (outside strings). */
function jsonSegments(text: string): string[] {
  const out: string[] = [];
  let depth = 0, start = -1, inStr = false, esc = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (inStr) {
      if (esc) esc = false;
      else if (ch === '\\') esc = true;
      else if (ch === '"') inStr = false;
      continue;
    }
    if (ch === '"' && depth > 0) inStr = true;
    else if (ch === '{' || ch === '[') { if (depth++ === 0) start = i; }
    else if ((ch === '}' || ch === ']') && depth > 0) { if (--depth === 0) out.push(text.slice(start, i + 1)); }
  }
  return out;
}

function marksIn(data: unknown): ChatMark[] | null {
  if (Array.isArray(data)) return data.every((m) => m && typeof m === 'object' && !Array.isArray(m)) ? data as ChatMark[] : null;
  if (data && typeof data === 'object' && Array.isArray((data as { marks?: unknown }).marks)) return (data as { marks: ChatMark[] }).marks;
  return null;
}

export interface ParsedReply {
  marks: ChatMark[];
  /** JSON blocks found. */
  blocks: number;
  /** The last block said done: false (more replies expected). */
  incomplete: boolean;
}

/** Every mark from one or more pasted replies (code fences, prose and several blocks are fine). */
export function parseChatReply(text: string): ParsedReply {
  const fenced = [...text.matchAll(/```[a-zA-Z]*\s*\n([\s\S]*?)```/g)].map((m) => m[1]);
  const sources = fenced.length ? fenced : [text];
  const out: ChatMark[] = [];
  let blocks = 0, incomplete = false;
  for (const src of sources) {
    const segs = (() => { try { looseParse(src.trim()); return [src.trim()]; } catch { return jsonSegments(src); } })();
    for (const seg of segs) {
      let data: unknown;
      try { data = looseParse(seg); } catch { continue; }
      const ms = marksIn(data);
      if (!ms) continue;
      blocks++;
      out.push(...ms);
      if (data && typeof data === 'object' && !Array.isArray(data)) incomplete = (data as { done?: unknown }).done === false;
    }
  }
  return { marks: out, blocks, incomplete };
}

/* ------------------------------------------------------------ finding quotes in the book */
/** A word's match key: case, quotes, dashes, accents and punctuation don't matter. */
export function wordKey(w: string): string {
  return w.normalize('NFKD').replace(/[̀-ͯ­]/g, '').toLowerCase().replace(/[^\p{L}\p{N}]+/gu, '');
}

const splitWords = (s: string) => (s || '').split(/\s+/).map(wordKey).filter(Boolean);

class WordIndex {
  /** Keys of the book's words that have one, and their word indices. */
  readonly keys: string[] = [];
  readonly at: number[] = [];
  private byKey = new Map<string, number[]>();

  constructor(private doc: Doc) {
    for (const b of doc.blocks) {
      b.words.forEach((w, k) => {
        const key = wordKey(w);
        if (!key) return;
        const pos = this.keys.length;
        this.keys.push(key); this.at.push(b.w0 + k);
        let l = this.byKey.get(key);
        if (!l) this.byKey.set(key, (l = []));
        l.push(pos);
      });
    }
  }

  /** Match the needle starting at key position p; returns the position after the match, or -1.
   *  Tolerates a word split in two on either side (PDF hyphenation, ligatures). */
  matchAt(p: number, needle: string[]): number {
    let q = 0;
    const K = this.keys;
    while (q < needle.length) {
      if (p >= K.length) return -1;
      if (K[p] === needle[q]) { p++; q++; }
      else if (p + 1 < K.length && K[p] + K[p + 1] === needle[q]) { p += 2; q++; }
      else if (q + 1 < needle.length && needle[q] + needle[q + 1] === K[p]) { p++; q += 2; }
      else return -1;
    }
    return p;
  }

  /** Every occurrence: [first key position, position after]. */
  find(needle: string[]): [number, number][] {
    if (!needle.length) return [];
    const out: [number, number][] = [];
    const starts = this.byKey.get(needle[0]) ?? [];
    for (const p of starts) { const e = this.matchAt(p, needle); if (e > 0) out.push([p, e]); }
    if (!out.length) {
      // the first word may be split in the book ("con- tinued")
      for (let p = 0; p + 1 < this.keys.length; p++) {
        if (this.keys[p] !== needle[0] && needle[0].startsWith(this.keys[p]) && this.keys[p].length >= 2) {
          const e = this.matchAt(p, needle);
          if (e > 0) out.push([p, e]);
        }
      }
    }
    return out;
  }

  /** How many of the context words sit right before (or after) the match. */
  contextScore(p: number, e: number, before: string[], after: string[]): number {
    let s = 0;
    for (let i = before.length - 1, k = p - 1; i >= 0 && k >= 0; i--, k--) { if (this.keys[k] === before[i]) s++; else break; }
    for (let i = 0, k = e; i < after.length && k < this.keys.length; i++, k++) { if (this.keys[k] === after[i]) s++; else break; }
    return s;
  }

  /** Word range of key positions [p, e). */
  range(p: number, e: number): [number, number] { return [this.at[p], this.at[e - 1] + 1]; }

  /** The range is a whole block, give or take numbers (a header line "142 THE REPUBLIC"). */
  ownLine(w0: number, w1: number): boolean {
    const b = this.doc.blockAt(w0);
    if (!b) return false;
    const rest = [...b.words.slice(0, w0 - b.w0), ...b.words.slice(w1 - b.w0)];
    return rest.every((w) => !/\p{L}{2,}/u.test(w));
  }
}

export interface Unplaced { mark: ChatMark; why: string }

export interface ChatImport {
  proposals: Proposal[];
  unplaced: Unplaced[];
  /** Marks parsed from the reply. */
  total: number;
  blocks: number;
  incomplete: boolean;
}

const MAX_SAY_RANGE = 400;

/** Turn a chat AI's reply into proposals on this book's blocks. */
export function importChatReply(doc: Doc, reply: string | ParsedReply, source = CHAT_SOURCE): ChatImport {
  const parsed = typeof reply === 'string' ? parseChatReply(reply) : reply;
  const idx = new WordIndex(doc);
  const known = new Set([...Object.keys(CATEGORIES), ...Object.keys(CHAT_CATEGORIES)]);
  const props = new Map<string, Proposal>();
  const unplaced: Unplaced[] = [];
  /** Per quote: the key position after its last use, so repeated quotes take the next occurrence. */
  const cursor = new Map<string, number>();
  let lastEnd = 0;

  const add = (w0: number, w1: number, m: ChatMark, cat: string, say: string | null, confidence: number) => {
    const id = proposalId(w0, w1, cat);
    if (props.has(id)) return;
    const first = doc.blockAt(w0), last = doc.blockAt(w1 - 1);
    const reason = String(m.reason ?? '').trim().slice(0, 200) || chatLabel(cat);
    props.set(id, new Proposal(w0, w1, cat, reason, source, confidence, first?.id ?? null, last?.id ?? null, say));
  };

  for (const m of parsed.marks) {
    if (!m || typeof m !== 'object') continue;
    let cat = typeof m.category === 'string' ? m.category.trim() : '';
    if (!known.has(cat) || cat === 'reword') cat = 'other';
    const sayRaw = typeof m.say === 'string' ? m.say.replace(/\s+/g, ' ').trim() : '';
    const isSay = m.action === 'say' || (m.action !== 'skip' && !!sayRaw);
    if (isSay && !sayRaw) { unplaced.push({ mark: m, why: 'action is "say" but there is no "say"' }); continue; }
    if (!isSay && REPLACE.has(cat) && cat !== 'reword') { unplaced.push({ mark: m, why: `${chatLabel(cat)} marks need "say"` }); continue; }
    const say = isSay ? sayRaw : null;
    const before = splitWords(m.before ?? ''), after = splitWords(m.after ?? '');

    // the quote: text, or start … end
    const text = splitWords(m.text ?? '');
    const start = splitWords(m.start ?? ''), end = splitWords(m.end ?? '');
    let spans: [number, number][] = [];
    if (text.length) spans = idx.find(text);
    else if (start.length) {
      const ends = end.length ? idx.find(end) : [];
      for (const [p, e] of idx.find(start)) {
        if (!end.length) { spans.push([p, e]); continue; }
        const j = ends.find(([q]) => q >= p);
        if (j) spans.push([p, j[1]]);
      }
    } else { unplaced.push({ mark: m, why: 'no "text" or "start"' }); continue; }
    if (!spans.length) {
      const q = text.length ? `“${m.text}”` : `“${m.start}” … “${m.end ?? ''}”`;
      unplaced.push({ mark: m, why: `${q} isn’t in the book’s text` });
      continue;
    }

    const quoteKey = `${cat}|${text.join(' ') || start.join(' ') + '…' + end.join(' ')}`;
    const limit = isSay ? MAX_SAY_RANGE : BIG.has(cat) ? MAX_WORDS_BIG : MAX_WORDS_SMALL;
    const sized = spans.filter(([p, e]) => { const [w0, w1] = idx.range(p, e); return w1 - w0 <= limit; });
    if (!sized.length) { unplaced.push({ mark: m, why: `covers more than ${limit} words; check the category or quote a smaller part` }); continue; }

    if (m.all === true) {
      // skipping every occurrence only where it is its own line (a running header), never inside body text
      let n = 0;
      for (const [p, e] of sized) {
        const [w0, w1] = idx.range(p, e);
        if (!isSay && sized.length > 1 && !idx.ownLine(w0, w1)) continue;
        add(w0, w1, m, cat, say, 0.8); n++;
      }
      if (!n) unplaced.push({ mark: m, why: 'appears only inside body text, so “all” was not applied' });
      continue;
    }

    // one occurrence: the best context match, then the next one after this quote's last use
    const from = cursor.get(quoteKey) ?? 0;
    const scored = sized.map(([p, e]) => ({ p, e, s: idx.contextScore(p, e, before, after) }));
    const best = Math.max(...scored.map((x) => x.s));
    let pool = scored.filter((x) => x.s === best);
    const ahead = pool.filter((x) => x.p >= from);
    if (ahead.length) pool = ahead;
    // with no context to go on, prefer reading order (the reply lists marks in order)
    if (best === 0 && pool.length > 1) { const next = pool.filter((x) => x.p >= lastEnd); if (next.length) pool = next; }
    const pick = pool[0];
    cursor.set(quoteKey, pick.e);
    lastEnd = pick.p;
    const sure = sized.length === 1 || best > 0;
    const [w0, w1] = idx.range(pick.p, pick.e);
    add(w0, w1, m, cat, say, sure ? 0.8 : 0.5);
  }
  const proposals = [...props.values()].sort((a, b) => a.w0 - b.w0);
  return { proposals, unplaced, total: parsed.marks.length, blocks: parsed.blocks, incomplete: parsed.incomplete };
}
