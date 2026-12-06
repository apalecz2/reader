/* Text → Kokoro phonemes, matching what the Python prototype feeds the model.
 *
 * focal_voice phonemizes through kokoro_onnx, which calls Python's phonemizer
 * (espeak backend, preserve_punctuation=True, with_stress=True) and keeps only the
 * characters in Kokoro's vocabulary. This is a port of that pipeline: the punctuation
 * is cut out and put back the way phonemizer.punctuation.Punctuation does (including
 * chunks between quotes or brackets phonemized in context), and each espeak line is
 * cleaned as EspeakBackend._postprocess_line does.
 *
 * espeak itself is behind EspeakBackend. Exact parity needs espeak_TextToPhonemes (what
 * Python calls); a backend built on espeak's synthesis path (the npm `phonemizer`
 * package) stresses some isolated words differently, so it reports exact = false. */

export interface EspeakBackend {
  readonly id: string;
  /** True when it calls espeak_TextToPhonemes like Python's phonemizer. */
  readonly exact: boolean;
  /**
   * espeak's output for one utterance without punctuation: the clauses joined by ' ',
   * with '_' between phonemes when the backend reports them (Python's mode
   * `'_' << 8 | 0x02`).
   */
  textToPhonemes(text: string, lang: string): Promise<string> | string;
}

/* ------------------------------------------------------------ phonemizer.punctuation */
const DEFAULT_MARKS = ';:,.!?¡¿—…"«»“”(){}[]';
const DECIMAL_SEPARATORS = ',.';
const INLINE_MARKS = '"«»“”‘’„‹›()[]{}';

function escapeClass(s: string): string {
  return s.replace(/[\\\]\[^-]/g, (c) => '\\' + c);
}

function marksRegex(marks = DEFAULT_MARKS): RegExp {
  const set = [...new Set(marks)];
  const decimals = set.filter((m) => DECIMAL_SEPARATORS.includes(m)).join('');
  const others = set.filter((m) => !DECIMAL_SEPARATORS.includes(m)).join('');
  const alts: string[] = [];
  if (others) alts.push(`[${escapeClass(others)}]`);
  if (decimals) {
    const e = escapeClass(decimals);
    alts.push(`(?<![0-9])[${e}]`);
    alts.push(`[${e}](?![0-9])`);
  }
  return alts.length ? new RegExp(`(\\s*(?:${alts.join('|')})+\\s*)+`, 'gu') : /(?!)/gu;
}

const MARKS_RE = marksRegex();

/** A line's parts: chunk indices (text to phonemize) and punctuation marks, in order. */
export type Part = number | string;

/** Punctuation.preserve: chunks between the marks, and each line's parts. */
export function preserve(lines: string[]): { chunks: string[]; parts: Part[][] } {
  const chunks: string[] = [];
  const parts: Part[][] = [];
  for (const line of lines) {
    const p: Part[] = [];
    let cursor = 0;
    for (const m of line.matchAll(MARKS_RE)) {
      const start = m.index!;
      if (line.slice(cursor, start)) { p.push(chunks.length); chunks.push(line.slice(cursor, start)); }
      p.push(m[0]);
      cursor = start + m[0].length;
    }
    if (line.slice(cursor)) { p.push(chunks.length); chunks.push(line.slice(cursor)); }
    parts.push(p);
  }
  return { chunks, parts };
}

/** Python's str.split() (on whitespace runs) joined back: the mark without spaces. */
const squash = (s: string) => s.split(/\s+/u).join('');

export function isInline(mark: string): boolean {
  const m = squash(mark);
  return !!m && [...m].every((c) => INLINE_MARKS.includes(c));
}

/** Punctuation.inline_groups: consecutive chunks of a line separated by inline marks only. */
export function inlineGroups(lines: Part[][]): number[][] {
  const groups: number[][] = [];
  for (const parts of lines) {
    let group: number[] = [];
    parts.forEach((part, num) => {
      if (typeof part !== 'number') return;
      if (group.length && num >= 2 && parts[num - 2] === group[group.length - 1] && isInline(parts[num - 1] as string)) {
        group.push(part);
      } else {
        if (group.length > 1) groups.push(group);
        group = [part];
      }
    });
    if (group.length > 1) groups.push(group);
  }
  return groups;
}

const wordsOf = (text: string) => text.split(' ').filter(Boolean);

/** Punctuation._context: a group phonemized as a whole, cut back into one part per chunk (or null). */
function contextParts(text: string[], group: number[], phonemized: string): string[] | null {
  const counts = group.map((c) => wordsOf(text[c]).length);
  if (!counts.every(Boolean) || wordsOf(phonemized).length !== counts.reduce((a, b) => a + b, 0)) return null;
  const starts = new Set<number>();
  let acc = 0;
  for (const c of counts.slice(0, -1)) { acc += c; starts.add(acc); }
  const pieces = phonemized.split(' ');
  const cuts = [0];
  let nwords = 0;
  pieces.forEach((piece, num) => {
    if (piece) {
      if (starts.has(nwords)) cuts.push(num);
      nwords++;
    }
  });
  cuts.push(pieces.length);
  const out: string[] = [];
  for (let k = 0; k + 1 < cuts.length; k++) out.push(pieces.slice(cuts[k], cuts[k + 1]).join(' '));
  return out;
}

/** Punctuation.restore with separator word ' ', phone '' and strip=False. */
export function restore(text: string[], lines: Part[][], context: [number[], string][]): string[] {
  const position = new Map<number, [number, number]>();
  lines.forEach((parts, num) => parts.forEach((part, pos) => { if (typeof part === 'number') position.set(part, [num, pos]); }));
  const inContext = new Map<number, string>();
  for (const [group, phonemized] of context) {
    const places = group.map((c) => position.get(c));
    let ok = !places.includes(undefined);
    for (let k = 0; ok && k + 1 < places.length; k++) {
      const [a, b] = [places[k]!, places[k + 1]!];
      if (b[0] !== a[0] || b[1] !== a[1] + 2 || !isInline(lines[a[0]][a[1] + 1] as string)) ok = false;
    }
    if (!ok) continue;
    const parts = contextParts(text, group, phonemized);
    if (parts) group.forEach((c, k) => inContext.set(c, parts[k]));
  }
  return lines.map((line) => {
    let out = '';
    let mark: string | null = null;
    for (const part of line) {
      if (typeof part === 'string') {
        if (out.endsWith(' ')) out = out.slice(0, -1);
        mark = part;
        out += mark;
      } else {
        const chunk = inContext.get(part) ?? text[part];
        if (chunk) { out += chunk; mark = null; }
      }
    }
    if (mark !== null && !mark.endsWith(' ')) out += ' ';
    return out;
  });
}

/* ------------------------------------------------------------ EspeakBackend._postprocess_line */
export function postprocessLine(raw: string): string {
  let line = raw.trim().replaceAll('\n', ' ').replaceAll('  ', ' ');
  if (line.includes('__')) line = line.replace(/_+/g, '_');
  line = line.replaceAll('_ ', ' ');
  if (!line) return '';
  // with_stress: keep the stresses; strip=False: each word gets a phone separator, which is ''.
  const words = line.split(' ').map((w) => (w.trim() + '_').replaceAll('_', ''));
  return words.join(' ') + ' ';
}

/* ------------------------------------------------------------ the whole pipeline */
/**
 * phonemizer.phonemize(text, lang, preserve_punctuation=True, with_stress=True) as
 * kokoro_onnx calls it, then filtered to Kokoro's vocabulary and stripped.
 */
export class KokoroPhonemizer {
  private cache = new Map<string, string>();
  private vocab: Set<string>;

  constructor(readonly backend: EspeakBackend, vocab: Iterable<string>) {
    this.vocab = new Set(vocab);
  }

  get exact(): boolean { return this.backend.exact; }

  /** Keep only characters Kokoro has tokens for. */
  known(s: string): string {
    let out = '';
    for (const c of s) if (this.vocab.has(c)) out += c;
    return out;
  }

  async phonemize(text: string, lang: string): Promise<string> {
    const lines = text.trim().replace(/^[\r\n]+|[\r\n]+$/g, '').split('\n')
      .map((l) => l.replace(/\r$/, '').replace(/^[\r\n]+|[\r\n]+$/g, ''))
      .filter((l) => l.trim());
    if (!lines.length) return '';
    const { chunks, parts } = preserve(lines);
    const groups = inlineGroups(parts);
    const all = [...chunks, ...groups.map((g) => g.map((c) => chunks[c]).join(' '))];
    const done: string[] = [];
    for (const line of all) done.push(postprocessLine(await this.backend.textToPhonemes(line, lang)));
    const phonemized = done.slice(0, chunks.length);
    const context = groups.map((g, k) => [g, done[chunks.length + k]] as [number[], string]);
    return this.known(restore(phonemized, parts, context).join('\n')).trim();
  }

  /** One word on its own (cached), as Tts._phonemes_of. */
  async word(word: string, lang: string): Promise<string> {
    const key = lang + '\u0000' + word;
    let p = this.cache.get(key);
    if (p === undefined) {
      p = (await this.phonemize(word, lang)).trim();
      if (this.cache.size > 50000) this.cache.clear();
      this.cache.set(key, p);
    }
    return p;
  }
}
