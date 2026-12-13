/* Category definitions, prompts, and the compact block rendering every model sees.
 * Port of skip_marker/ai/prompts.py: the text is identical (golden-tested), since the
 * prototype's accuracy numbers were measured with exactly these prompts. */
import type { Block, Doc } from './doc';
import { pyFixed, pyLen, pySlice } from './py';

/** id → [label, definition given to the model]. */
export const CATEGORIES: Record<string, [string, string]> = {
  header_footer: ['Running headers & footers',
    'Book or chapter title, author name, etc. repeated at the top or bottom of pages.'],
  page_number: ['Page numbers', "Printed page numbers, alone or as 'Page 12', '12 of 300', roman numerals."],
  url: ['URLs & links', 'Web addresses, email addresses, DOIs, and blocks that are only a link.'],
  footnote_marker: ['Footnote markers', 'Superscript note numbers or symbols inside running text.'],
  footnote_body: ['Footnote & endnote text', 'The text of footnotes at page bottoms, or endnote sections.'],
  caption: ['Figure & table captions', 'Captions and labels for images, figures, tables, and charts.'],
  toc: ['Table of contents', 'Contents lists, lists of figures/tables, chapter outlines with page numbers.'],
  index: ['Index', 'Back-of-book index entries.'],
  front_matter: ['Copyright & publisher pages',
    "Copyright notice, ISBN, printing history, publisher info, 'also by' lists."],
  citation: ['Citations & references', 'Bracketed references like (Smith, 2004) or bibliography entries.'],
  code: ['Code listings', 'Source code blocks and command-line listings.'],
  table: ['Tables', 'Tabular data that does not read well aloud.'],
  other: ['Other (your instructions)', "Anything matching the user's own instructions below."],
  // Reworded, not skipped: marks in these categories carry `say`, the spoken form.
  glued_marker: ['Markers stuck to words',
    "A note number or symbol glued to a word, like 'end.12' or 'gods∗'. Say the word alone: 'end.'"],
  numbering: ['Chapter & reference numbers',
    "Roman-numeral labels and references to this book's own parts that read badly aloud, like " +
    "'IV 13' or 'I 29, 18'. Say them as a narrator would, using the book's own names for its parts: " +
    "'Book 1, discourse 29, 18'. Leave references to other works (e.g. 'Annals VI 22') as printed."],
  abbreviation: ['Abbreviations', "Abbreviations and symbols a narrator would expand: 'c.' → 'circa', " +
    "'i.e.' → 'that is', '§' → 'section'."],
  spoken: ['Other spoken forms',
    'Everything else a narrator would say in words: shortened words and titles, numbers, symbols, units, currency, ' +
    "dates, ordinals and math: 'Dr.' → 'Doctor', 'Jan.' → 'January', '$5' → 'five dollars', '1990s' → 'nineteen nineties', " +
    "'3 km' → 'three kilometres', 'Henry VIII' → 'Henry the Eighth', 'x²' → 'x squared'."],
  reword: ['Your rewording', 'A spoken form you typed yourself.'],
};

/** Categories whose marks are spoken differently instead of skipped. */
export const REPLACE = new Set(['glued_marker', 'numbering', 'abbreviation', 'spoken', 'reword']);
/** Never offered to models. */
export const USER_ONLY = new Set(['reword']);

/** Tuned on a 100k-word Penguin Classics EPUB (skip_marker README, "Recommended settings"). */
export const DEFAULT_ON = ['header_footer', 'page_number', 'url', 'footnote_marker', 'footnote_body', 'caption', 'toc',
  'index', 'front_matter', 'citation', 'glued_marker', 'numbering', 'abbreviation'];
export const DEFAULT_INSTRUCTIONS = 'back matter for reference: glossary, further reading / bibliography, notes';

export interface CleanPrefs {
  categories?: string[];
  instructions?: string;
}

/* ---------------------------------------------------------------- presets */
export type CleanPresetId = 'trim' | 'spoken';

/** Ways of reading a clean-up can optimize for. Each is a set of categories (plus the default
 *  instructions); the `spoken` category is what turns on full spoken handling (isFullSpoken). */
export const CLEAN_PRESETS: Record<CleanPresetId, { label: string; note: string; categories: string[]; instructions: string }> = {
  trim: {
    label: 'Trim clutter',
    note: 'Cuts what isn’t part of the flowing text (page numbers, headers, notes, captions, contents, index, links) ' +
      'and fixes the few words that read badly.',
    categories: DEFAULT_ON,
    instructions: DEFAULT_INSTRUCTIONS,
  },
  spoken: {
    label: 'Read aloud in full',
    note: 'Trims the same clutter, then writes everything out the way you’d say it: abbreviations, titles, numbers, ' +
      'symbols, units, money and dates.',
    categories: [...DEFAULT_ON, 'spoken'],
    instructions: DEFAULT_INSTRUCTIONS,
  },
};

/** The preset these prefs match exactly, or null (custom). */
export function presetOf(prefs: CleanPrefs): CleanPresetId | null {
  const have = [...new Set(prefs.categories ?? DEFAULT_ON)].sort().join();
  for (const [id, p] of Object.entries(CLEAN_PRESETS) as [CleanPresetId, typeof CLEAN_PRESETS.trim][]) {
    if ([...p.categories].sort().join() === have && (prefs.instructions ?? '') === p.instructions) return id;
  }
  return null;
}

/** "Read aloud in full": every word should sound right spoken, not only the few that read badly. */
export function isFullSpoken(prefs: CleanPrefs): boolean {
  return (prefs.categories ?? DEFAULT_ON).includes('spoken');
}

export const FULL_SPOKEN_RULES = `Read aloud in full (on): the reader wants the whole book to sound right read aloud, the way
a careful audiobook narrator reads it. Go through every block and reword anything a narrator would not read exactly
as printed: abbreviations and shortened words, titles, symbols, units, amounts of money, percentages, ordinals,
decades, years, dates, ranges, fractions, roman numerals and formulas. Write numbers out in words, and years the way
they are said ('1066' → 'ten sixty-six', '1914–18' → 'nineteen fourteen to nineteen eighteen'). Here "say" may also
use the full words a shortened form, symbol or unit stands for. Use context for forms with more than one reading
('St.' → 'Saint' or 'Street'). Leave as printed: ordinary words, and acronyms people say as letters or as a word
(BBC, NASA). Expect many marks, one per place, each covering only the words that change.`;

export const LEGEND = `Each line is one block of the book:
  #<id> [<tags>] <text>
Tags: p<N> page (or section) N · y<top>-<bottom> position on the page, 0 = top, 1 = bottom ·
s<size> font size relative to body text · r<N> the same text (digits ignored) appears on N pages ·
h heading · li list item · fig caption · link only a link · pre preformatted/code · cell table cell ·
ctx=<…> HTML context · (Nw) block has N words.
A block shown as "#12 ⟨skip:page_number⟩ …" is already marked: don't mark it again.
Long blocks are shortened with " … " in the middle.`;

export const RULES = `How to mark:
- Mark only text in the enabled categories listed below. Never mark ordinary body text, chapter titles,
  section headings, dialogue, epigraphs, or block quotes unless the user's instructions ask for it.
- If unsure, don't mark it (or give a low confidence).
- Use from/to for an inclusive range of consecutive block ids (to = from for a single block).
- To mark only part of one block, set words to [first, last]: 0-based positions of space-separated words in
  that block's text, inclusive. Only do this when the whole block text is shown (not shortened).
- Keep each reason under 12 words.

Rewording (only for the categories marked "reword" below): instead of skipping, give "say", how the words
should be spoken. Mark only the few words that change (use words), never a whole sentence. In "say" use only
words from the passage, number words, and the book's own names for its parts (from its headings). Never
paraphrase, translate, summarize, or add anything. Leave text alone if a narrator would read it as printed.`;

export function enabledText(prefs: CleanPrefs): string {
  const cats = (prefs.categories ?? DEFAULT_ON).filter((c) => c in CATEGORIES && !USER_ONLY.has(c));
  const lines = cats.filter((c) => c !== 'other')
    .map((c) => `- ${c}${REPLACE.has(c) ? ' (reword: give say)' : ''}: ${CATEGORIES[c][1]}`);
  const custom = (prefs.instructions || '').trim();
  if (custom) lines.push(`- other: the user's own instructions: "${custom}"`);
  return 'Enabled categories:\n' + (lines.length ? lines.join('\n') : '(none)');
}

export function allowedCategories(prefs: CleanPrefs): Set<string> {
  const cats = new Set((prefs.categories ?? DEFAULT_ON).filter((c) => c in CATEGORIES && !USER_ONLY.has(c)));
  if ((prefs.instructions || '').trim()) cats.add('other');
  return cats;
}

export function systemPrompt(prefs: CleanPrefs): string {
  return 'You prepare books for listening and speed reading. You decide which text the reader should SKIP: ' +
    'material that is not part of the flowing text a person would read aloud, following the user\'s ' +
    'preferences. You only point at text by block id; you never rewrite it.\n\n' +
    `${LEGEND}\n\n${RULES}\n\n${enabledText(prefs)}` + (isFullSpoken(prefs) ? `\n\n${FULL_SPOKEN_RULES}` : '');
}

export function tags(b: Block, _kind: string): string {
  const t: string[] = [];
  if (b.page !== null) t.push(`p${b.page}`);
  if (b.y !== null) t.push(`y${pyFixed(b.y, 2)}-${pyFixed(b.y2 !== null ? b.y2 : b.y, 2)}`.replaceAll('0.', '.'));
  if (b.size !== null && Math.abs(b.size - 1) >= 0.08) t.push(`s${pyFixed(b.size, 2)}`);
  if (b.repeats > 1) t.push(`r${b.repeats}`);
  if (b.kind !== 'p' && b.kind !== 'line') t.push(b.kind);
  if (b.ctx) t.push(`ctx=${b.ctx}`);
  return t.join(' ');
}

const rstrip = (s: string) => s.replace(/\s+$/, '');
const lstrip = (s: string) => s.replace(/^\s+/, '');

export function shorten(text: string, limit: number): string {
  const n = pyLen(text);
  if (limit <= 0 || n <= limit) return text;
  const head = Math.trunc(limit * 0.65);
  return rstrip(pySlice(text, 0, head)) + ' … ' + lstrip(pySlice(text, n - (limit - head)));
}

export function renderBlock(b: Block, kind: string, limit = 220, marked: string | null = null): string {
  const lim = marked ? 60 : limit;
  const text = shorten(b.text, lim);
  const note = marked ? ` ⟨skip:${marked}⟩` : '';
  const wc = pyLen(b.text) > lim ? ` (${b.nWords}w)` : '';
  return `#${b.id} [${tags(b, kind)}]${note}${wc} ${text}`;
}

export function render(doc: Doc, blocks: Block[], limit = 220, covered?: Map<number, string>): string {
  return blocks.map((b) => renderBlock(b, doc.kind, limit, covered?.get(b.id) ?? null)).join('\n');
}

/** Short whole-book context for windowed processing: size and the most repeated lines. */
export function docSummary(doc: Doc, top = 12): string {
  const seen = new Map<string, [number, Block]>();
  for (const b of doc.blocks) {
    if (b.repeats >= 3 && pyLen(b.text) < 120) {
      const key = b.text.toLowerCase().replace(/\d/g, '#');
      if (!seen.has(key)) seen.set(key, [b.repeats, b]);
    }
  }
  const rep = [...seen.values()].sort((a, b) => b[0] - a[0]).slice(0, top);
  const unit = doc.kind === 'pdf' ? 'pages' : 'sections';
  const lines = [`Book: "${doc.title}", ${doc.pages} ${unit}, ${doc.blocks.length} blocks, ${doc.nWords} words.`];
  if (rep.length) {
    lines.push('Most repeated short lines (likely running headers/footers):');
    for (const [n, b] of rep) lines.push(`  r${n}: ${pySlice(b.text, 0, 80)}`);
  }
  return lines.join('\n');
}

/* ---------------------------------------------------------------- JSON schemas */
export function marksSchema(categories: Set<string>): Record<string, unknown> {
  return {
    type: 'object',
    properties: {
      marks: {
        type: 'array',
        items: {
          type: 'object',
          properties: {
            from: { type: 'integer', description: 'first block id' },
            to: { type: 'integer', description: 'last block id (inclusive)' },
            words: { type: 'array', items: { type: 'integer' },
              description: 'optional [first, last] word positions inside a single block' },
            category: { type: 'string', enum: [...categories].sort() },
            say: { type: 'string', description: 'only for reword categories: how the marked words are spoken' },
            reason: { type: 'string' },
            confidence: { type: 'number' },
          },
          required: ['from', 'to', 'category', 'reason', 'confidence'],
          additionalProperties: false,
        },
      },
    },
    required: ['marks'],
    additionalProperties: false,
  };
}

export const REVIEW_SCHEMA = {
  type: 'object',
  properties: {
    reviews: {
      type: 'array',
      items: {
        type: 'object',
        properties: {
          id: { type: 'string' },
          verdict: { type: 'string', enum: ['agree', 'disagree'] },
          note: { type: 'string' },
        },
        required: ['id', 'verdict', 'note'],
        additionalProperties: false,
      },
    },
  },
  required: ['reviews'],
  additionalProperties: false,
};

export function reviewerSystem(prefs: CleanPrefs): string {
  return 'You are a strict second reviewer. Another assistant proposed text to SKIP, or to speak differently ' +
    "(proposals with 'say'), when a book is read aloud. For each proposal decide:\n" +
    "- agree: the marked text really belongs to the stated category and the user enabled it; for 'say', " +
    'the spoken form means exactly the same as the printed text.\n' +
    '- disagree: it is real reading content, the category is wrong, the range cuts into body text, ' +
    "or it doesn't match the user's preferences.\n" +
    'Judge only from the shown text and context. Keep notes under 15 words.\n\n' +
    `${LEGEND}\n\n${enabledText(prefs)}` + (isFullSpoken(prefs)
      ? "\n\nRead aloud in full (on): a spoken form may write numbers in words and use the full words a shortened " +
        "form, symbol or unit stands for. Agree when it is what a careful narrator would say."
      : '');
}

/** The summary prompt: plain text the app shows as is (no markdown renderer), so headings and
 *  bullets are kept to a simple, readable form. */
export const SUMMARY_SYSTEM = `You write study summaries of books for a reader who wants to remember and understand what they read.
Write in plain text. Use a line starting with "# " for a heading and "- " for a bullet; no other markup.
Start with a two- or three-sentence overview, then the key points, people and terms, in the order the text gives them.
Summarise only what the text says; don't add outside facts or opinions. Keep it to about a tenth of the text's length, at most 1200 words.`;

export function summaryPrompt(title: string, text: string): string {
  return `Summarise this${title ? ` (from "${title}")` : ''}:\n\n${text}`;
}
