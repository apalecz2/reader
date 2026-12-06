/* The document model every processor works on. Port of skip_marker/ai/doc.py.
 *
 * The reader parses the book and sends *blocks* (core's buildBlocks): paragraphs and
 * headings for EPUB, merged lines for PDF. A block covers words [w0, w1) of the
 * reading stream and its text is exactly those words joined by single spaces, so
 * "word k of block b" is unambiguous. Processors never return text, only block ids
 * and word offsets; everything is resolved back to word ranges, so nothing can be
 * invented. */
import { pyRound, pySlice } from './py';
import { sha1Hex } from './sha1';

export interface BlockJSON {
  id: number;
  w0: number;
  w1: number;
  text: string;
  /** p | h | li | line | fig | link | pre | cell */
  kind?: string;
  /** PDF page (1-based) or section index (1-based) for EPUB. */
  page?: number | null;
  /** PDF: top of block, 0 = page top, 1 = bottom. */
  y?: number | null;
  y2?: number | null;
  /** Font size relative to body text. */
  size?: number | null;
  /** EPUB: short HTML context, e.g. "aside[footnote] > p.note". */
  ctx?: string;
  /** Pages/sections the same text (digits ignored) appears on. */
  repeats?: number;
}

/** The blocks file (the prototype's "Export → Blocks"). */
export interface DocJSON {
  version?: number;
  parser?: { name: string; version: number };
  kind: string;
  title?: string;
  fingerprint?: string;
  nWords?: number;
  pages?: number;
  blocks: BlockJSON[];
  /** PDF: word index → height relative to its line (superscript hints). */
  small?: Record<string, number>;
}

export class Block {
  readonly id: number;
  readonly w0: number;
  readonly w1: number;
  readonly text: string;
  readonly kind: string;
  readonly page: number | null;
  readonly y: number | null;
  readonly y2: number | null;
  readonly size: number | null;
  readonly ctx: string;
  readonly repeats: number;
  private _words: string[] | null = null;

  constructor(j: BlockJSON) {
    this.id = j.id; this.w0 = j.w0; this.w1 = j.w1; this.text = j.text;
    this.kind = j.kind ?? 'p'; this.page = j.page ?? null; this.y = j.y ?? null; this.y2 = j.y2 ?? null;
    this.size = j.size ?? null; this.ctx = j.ctx ?? ''; this.repeats = j.repeats ?? 1;
  }

  get nWords(): number { return this.w1 - this.w0; }
  get words(): string[] { return (this._words ??= this.text ? this.text.split(' ') : []); }
}

function bisectRight(a: number[], x: number): number {
  let lo = 0, hi = a.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (x < a[mid]) hi = mid; else lo = mid + 1;
  }
  return lo;
}

export class Doc {
  readonly kind: string;
  readonly title: string;
  readonly fingerprint: string;
  readonly nWords: number;
  readonly pages: number;
  readonly blocks: Block[];
  readonly small: Map<number, number>;
  readonly byId = new Map<number, Block>();
  private starts: number[];
  private indexById = new Map<number, number>();
  /** Cache for spoken.structuralWords. */
  _structural?: Set<string>;

  constructor(kind: string, title: string, fingerprint: string, nWords: number, pages: number, blocks: Block[], small = new Map<number, number>()) {
    this.kind = kind; this.title = title; this.fingerprint = fingerprint; this.nWords = nWords; this.pages = pages;
    this.blocks = [...blocks].sort((a, b) => a.w0 - b.w0);
    this.small = small;
    this.starts = this.blocks.map((b) => b.w0);
    this.blocks.forEach((b, i) => { this.byId.set(b.id, b); this.indexById.set(b.id, i); });
  }

  static fromJSON(data: DocJSON): Doc {
    const blocks = data.blocks.map((b) => new Block(b));
    const small = new Map<number, number>();
    for (const [k, v] of Object.entries(data.small || {})) small.set(parseInt(k, 10), +v);
    return new Doc(data.kind ?? 'html', data.title ?? '', data.fingerprint ?? '',
      Math.trunc(data.nWords ?? (blocks.length ? blocks[blocks.length - 1].w1 : 0)), Math.trunc(data.pages ?? 0), blocks, small);
  }

  blockAt(w: number): Block | null {
    const i = bisectRight(this.starts, w) - 1;
    if (i < 0) return null;
    const b = this.blocks[i];
    return b.w0 <= w && w < b.w1 ? b : null;
  }

  /** Position of a block in reading order. */
  indexOf(blockId: number): number {
    const i = this.indexById.get(blockId);
    if (i === undefined) throw new Error(`block #${blockId} does not exist`);
    // Python: _starts.index(w0) — the first block starting at that word
    const w0 = this.blocks[i].w0;
    let j = i;
    while (j > 0 && this.starts[j - 1] === w0) j--;
    return j;
  }

  blocksBetween(w0: number, w1: number): Block[] {
    let i = Math.max(0, bisectRight(this.starts, w0) - 1);
    const out: Block[] = [];
    while (i < this.blocks.length && this.blocks[i].w0 < w1) {
      if (this.blocks[i].w1 > w0) out.push(this.blocks[i]);
      i++;
    }
    return out;
  }

  textOf(w0: number, w1: number): string {
    const parts: string[] = [];
    for (const b of this.blocksBetween(w0, w1)) {
      const ws = b.words;
      parts.push(ws.slice(Math.max(0, w0 - b.w0), Math.max(0, w1 - b.w0)).join(' '));
    }
    return parts.filter(Boolean).join(' ');
  }
}

export interface Review { verdict: 'agree' | 'disagree'; note: string; by: string }

/** A proposal as it travels (events, results, the skip map). */
export interface ProposalJSON {
  id: string;
  w0: number;
  w1: number;
  category: string;
  reason: string;
  /** Sources joined by '+', e.g. "rule+claude-cli:haiku". */
  source: string;
  confidence: number;
  blocks: [number | null, number | null];
  review?: Review;
  /** Spoken form; absent = skip. */
  say?: string;
  text?: string;
}

/** One suggestion for words [w0, w1): skip them, or (with `say`) speak them differently. */
export class Proposal {
  sources: string[];
  constructor(
    public w0: number,
    public w1: number,
    public category: string,
    public reason: string,
    public source: string,
    public confidence = 0.8,
    public firstBlock: number | null = null,
    public lastBlock: number | null = null,
    public say: string | null = null,
    public review: Review | null = null,
  ) {
    this.sources = [source];
  }

  get id(): string { return proposalId(this.w0, this.w1, this.category); }

  toJSON(doc?: Doc): ProposalJSON {
    const out: ProposalJSON = {
      id: this.id, w0: this.w0, w1: this.w1, category: this.category, reason: this.reason,
      source: this.sources.join('+'), confidence: pyRound(this.confidence, 2), blocks: [this.firstBlock, this.lastBlock],
    };
    if (this.review) out.review = this.review;
    if (this.say !== null) out.say = this.say;
    if (doc) out.text = pySlice(doc.textOf(this.w0, this.w1), 0, 160);
    return out;
  }
}

/** The prototype's mark id: m_ + sha1("w0:w1:category")[:10]. Stable across runs and machines. */
export function proposalId(w0: number, w1: number, category: string): string {
  return 'm_' + sha1Hex(`${w0}:${w1}:${category}`).slice(0, 10);
}
