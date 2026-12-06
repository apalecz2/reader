/* The skip map: every proposed or decided mark for one book, kept apart from the book.
 * Port of prototypes/skip_marker/web/js/skipmap.js (storage moved to the app's DB).
 *
 * Marks are word ranges [w0, w1) plus an anchor (first/last words) so they can be found
 * again if the parser changes and indices shift.
 *
 * status: pending | accepted | rejected | orphan (anchor not found after a change)
 * say:    null for a skip; a string for a spoken-form replacement (the page still shows the original) */
import { BLOCKS_PARSER } from './blocks';

export const SKIPMAP_FORMAT = 'skipmap';
export const SKIPMAP_VERSION = 1;
const ANCHOR_WORDS = 4;

export type MarkStatus = 'pending' | 'accepted' | 'rejected' | 'orphan';

export interface MarkAnchor { head: string; tail: string; n: number }

export interface Mark {
  id: string;
  w0: number;
  w1: number;
  category: string;
  reason: string;
  source: string;
  confidence: number;
  review: { verdict: 'agree' | 'disagree'; note: string; by: string } | null;
  status: MarkStatus;
  /** Run that proposed it (pending marks a run didn't keep are dropped at its end). */
  run: string | null;
  anchor: MarkAnchor;
  say: string | null;
  /** The user typed this spoken form: later runs don't overwrite it. */
  edited?: boolean;
}

/** A proposal as the AI pipeline returns it (ProposalJSON). */
export interface MarkProposal {
  id: string;
  w0: number;
  w1: number;
  category: string;
  reason?: string;
  source?: string;
  confidence?: number;
  review?: Mark['review'];
  say?: string | null;
  status?: MarkStatus;
}

export interface SkipMapPrefs { categories?: string[]; instructions?: string }

export interface SkipMapJSON {
  format: typeof SKIPMAP_FORMAT;
  version: number;
  saved: string;
  book: { title: string; kind: string; words: number };
  docFingerprint: string;
  parser: { name: string; version: number };
  prefs: SkipMapPrefs | null;
  marks: Omit<Mark, 'run'>[];
}

/** Per-word display state. */
export const WORD_NONE = 0, WORD_PENDING_SKIP = 1, WORD_SKIP = 2, WORD_REJECTED = 3, WORD_PENDING_SAY = 4, WORD_SAY = 5;

export interface SpokenPlan {
  /** 1 = not spoken (skipped); 2 = replaced (spoken via `say`). */
  skip: Uint8Array;
  /** Replacement starting at a word: speak `text` in place of words [i, w1). */
  say: Map<number, { w1: number; text: string }>;
}

type Undo =
  | { type: 'status'; prev: [string, MarkStatus][] }
  | { type: 'say'; id: string; prev: string | null; prevStatus: MarkStatus; prevEdited: boolean }
  | { type: 'add'; id: string };

export interface ChangeInfo { added?: number; status?: MarkStatus; say?: boolean; undo?: boolean; loaded?: boolean }

interface BookLike { title: string; kind: string; words: string[] }

let manualSeq = 0;

export class SkipMap {
  private marks = new Map<string, Mark>();
  private listeners = new Set<(info: ChangeInfo) => void>();
  private undoStack: Undo[] = [];
  private sorted: Mark[] | null = null;
  private words: { state: Uint8Array; at: Int32Array } | null = null;
  prefs: SkipMapPrefs | null = null;

  constructor(private book: BookLike, readonly fingerprint: string) {}

  anchorOf(w0: number, w1: number): MarkAnchor {
    const ws = this.book.words;
    return { head: ws.slice(w0, Math.min(w1, w0 + ANCHOR_WORDS)).join(' '), tail: ws.slice(Math.max(w0, w1 - ANCHOR_WORDS), w1).join(' '), n: w1 - w0 };
  }

  private changed(info: ChangeInfo = {}) {
    this.sorted = null;
    this.words = null;
    for (const fn of this.listeners) fn(info);
  }

  onChange(fn: (info: ChangeInfo) => void): () => void {
    this.listeners.add(fn);
    return () => { this.listeners.delete(fn); };
  }

  get size(): number { return this.marks.size; }
  get(id: string): Mark | undefined { return this.marks.get(id); }
  canUndo(): boolean { return this.undoStack.length > 0; }

  list(): Mark[] {
    if (!this.sorted) this.sorted = [...this.marks.values()].sort((a, b) => a.w0 - b.w0 || b.w1 - a.w1);
    return this.sorted;
  }

  /** Per-word display state (WORD_*); `at` = index into list() of the mark shown. */
  wordInfo(): { state: Uint8Array; at: Int32Array } {
    if (this.words) return this.words;
    const n = this.book.words.length;
    const state = new Uint8Array(n);
    const at = new Int32Array(n).fill(-1);
    // undecided work wins so it stays visible; skips over replacements
    const prio = [0, 5, 3, 1, 4, 2]; // by state: none, pending skip, skip, rejected, pending say, say
    this.list().forEach((m, idx) => {
      if (m.status === 'orphan') return;
      const rep = m.say != null;
      const s = m.status === 'rejected' ? WORD_REJECTED : m.status === 'accepted' ? (rep ? WORD_SAY : WORD_SKIP) : (rep ? WORD_PENDING_SAY : WORD_PENDING_SKIP);
      for (let i = m.w0; i < m.w1 && i < n; i++) if (prio[s] > prio[state[i]]) { state[i] = s; at[i] = idx; }
    });
    this.words = { state, at };
    return this.words;
  }

  covering(i: number): Mark | null {
    const w = this.wordInfo();
    return w.at[i] >= 0 ? this.list()[w.at[i]] : null;
  }

  /** Add or update a proposal from a run. Decisions the user already made are never overridden. */
  private upsert(p: MarkProposal, runId?: string | null): boolean {
    const old = this.marks.get(p.id);
    if (old) {
      if (p.review) old.review = p.review;
      if (old.status === 'pending' && p.say != null && !old.edited) old.say = p.say;
      if (p.source && !old.source.split('+').includes(p.source)) old.source = [...new Set((old.source + '+' + p.source).split('+'))].join('+');
      old.confidence = Math.max(old.confidence || 0, p.confidence || 0);
      if (old.status === 'pending' && runId) old.run = runId;
      return false;
    }
    // the same range was already decided under another category: keep the decision
    const isRep = p.say != null;
    for (const m of this.marks.values()) {
      if (m.status === 'pending' || (m.say != null) !== isRep) continue;
      if (m.w0 <= p.w0 && p.w1 <= m.w1 && (m.status === 'accepted' || (m.w0 === p.w0 && m.w1 === p.w1))) return false;
    }
    this.marks.set(p.id, {
      id: p.id, w0: p.w0, w1: p.w1, category: p.category, reason: p.reason || '', source: p.source || 'ai',
      confidence: p.confidence == null ? 0.8 : p.confidence, review: p.review || null,
      status: p.status || 'pending', run: runId || null, anchor: this.anchorOf(p.w0, p.w1),
      say: p.say == null ? null : p.say,
    });
    return true;
  }

  addProposals(list: MarkProposal[], runId?: string | null): number {
    let added = 0;
    for (const p of list) if (this.upsert(p, runId)) added++;
    if (list.length) this.changed({ added });
    return added;
  }

  /** End of a run: pending marks from this run that didn't survive (voting, merging) are dropped. */
  finishRun(runId: string, finalList: MarkProposal[]): void {
    const keep = new Set(finalList.map((p) => p.id));
    for (const [id, m] of this.marks) if (m.run === runId && m.status === 'pending' && !keep.has(id)) this.marks.delete(id);
    for (const p of finalList) this.upsert(p, runId);
    this.changed({});
  }

  setStatus(ids: string[], status: MarkStatus): number {
    const prev: [string, MarkStatus][] = [];
    for (const id of ids) {
      const m = this.marks.get(id);
      if (!m || m.status === status || m.status === 'orphan') continue;
      prev.push([id, m.status]);
      m.status = status;
    }
    if (prev.length) { this.undoStack.push({ type: 'status', prev }); this.changed({ status }); }
    return prev.length;
  }

  addManual(w0: number, w1: number, category?: string, say?: string | null): string {
    const id = 'u_' + Date.now().toString(36) + (manualSeq++).toString(36);
    const rep = say != null;
    this.marks.set(id, {
      id, w0, w1, category: category || (rep ? 'reword' : 'other'), reason: rep ? 'Reworded by you' : 'Marked by you',
      source: 'manual', confidence: 1, review: null, status: 'accepted', run: null, anchor: this.anchorOf(w0, w1),
      say: rep ? say! : null, edited: rep,
    });
    this.undoStack.push({ type: 'add', id });
    this.changed({ added: 1 });
    return id;
  }

  /** Change what a replacement says (the user's edit wins over later runs). */
  setSay(id: string, say: string): boolean {
    const m = this.marks.get(id);
    if (!m || m.say == null || m.say === say) return false;
    this.undoStack.push({ type: 'say', id, prev: m.say, prevStatus: m.status, prevEdited: !!m.edited });
    m.say = say;
    m.edited = true;
    if (m.status === 'pending') m.status = 'accepted';
    this.changed({ say: true });
    return true;
  }

  undo(): Undo | null {
    const u = this.undoStack.pop();
    if (!u) return null;
    if (u.type === 'status') for (const [id, s] of u.prev) { const m = this.marks.get(id); if (m) m.status = s; }
    if (u.type === 'say') { const m = this.marks.get(u.id); if (m) { m.say = u.prev; m.status = u.prevStatus; m.edited = u.prevEdited; } }
    if (u.type === 'add') this.marks.delete(u.id);
    this.changed({ undo: true });
    return u;
  }

  /** Words the reader should skip (accepted skip marks). */
  skipped(): Uint8Array {
    const out = new Uint8Array(this.book.words.length);
    for (const m of this.marks.values()) if (m.status === 'accepted' && m.say == null) out.fill(1, m.w0, Math.min(m.w1, out.length));
    return out;
  }

  /** What the reader speaks. Skips win where a skip and a replacement overlap. */
  spoken(): SpokenPlan {
    const skip = this.skipped();
    const say = new Map<number, { w1: number; text: string }>();
    for (const m of this.list()) {
      if (m.status !== 'accepted' || m.say == null) continue;
      let clash = false;
      for (let i = m.w0; i < m.w1; i++) if (skip[i] === 1) clash = true;
      if (clash) continue;
      say.set(m.w0, { w1: m.w1, text: m.say });
      for (let i = m.w0; i < m.w1; i++) skip[i] = 2;
    }
    return { skip, say };
  }

  counts(): Record<MarkStatus | 'total', number> {
    const c = { pending: 0, accepted: 0, rejected: 0, orphan: 0, total: this.marks.size };
    for (const m of this.marks.values()) c[m.status]++;
    return c;
  }

  clear(): void {
    this.marks.clear();
    this.undoStack.length = 0;
    this.changed({});
  }

  toJSON(): SkipMapJSON {
    return {
      format: SKIPMAP_FORMAT, version: SKIPMAP_VERSION, saved: new Date().toISOString(),
      book: { title: this.book.title, kind: this.book.kind, words: this.book.words.length },
      docFingerprint: this.fingerprint, parser: BLOCKS_PARSER, prefs: this.prefs,
      marks: this.list().map(({ run: _run, ...m }) => m),
    };
  }

  /* ---------------------------------------------------- loading + re-anchoring */
  private at(i: number, phrase: string): boolean {
    return this.book.words.slice(i, i + phrase.split(' ').length).join(' ') === phrase;
  }

  private reanchor(m: Mark): boolean {
    const a = m.anchor;
    const words = this.book.words;
    if (!a) return m.w1 <= words.length;
    const fits = (w0: number) => this.at(w0, a.head) && this.at(w0 + a.n - a.tail.split(' ').length, a.tail);
    if (fits(m.w0)) return true;
    const first = a.head.split(' ')[0];
    let best = -1;
    for (let d = 1; d < 20000 && best < 0; d++) {
      for (const w0 of [m.w0 - d, m.w0 + d]) {
        if (w0 >= 0 && w0 < words.length && words[w0] === first && fits(w0)) { best = w0; break; }
      }
    }
    if (best < 0) return false;
    m.w0 = best;
    m.w1 = best + a.n;
    return true;
  }

  load(json: SkipMapJSON): { sameBook: boolean; moved: number; lost: number; total: number } {
    if (!json || json.format !== SKIPMAP_FORMAT) throw new Error('Not a skipmap file.');
    const sameBook = json.docFingerprint === this.fingerprint;
    const sameParser = !!json.parser && json.parser.version === BLOCKS_PARSER.version && json.parser.name === BLOCKS_PARSER.name;
    let moved = 0, lost = 0;
    this.marks.clear();
    this.undoStack.length = 0;
    for (const raw of json.marks || []) {
      const m = { run: null, ...raw, review: raw.review ?? null } as Mark;
      if (!(sameBook && sameParser) || !m.anchor || !this.at(m.w0, m.anchor.head)) {
        const w0 = m.w0;
        if (this.reanchor(m)) { if (m.w0 !== w0) moved++; } else { m.status = 'orphan'; lost++; }
      }
      this.marks.set(m.id, m);
    }
    this.prefs = json.prefs || this.prefs;
    this.changed({ loaded: true });
    return { sameBook, moved, lost, total: this.marks.size };
  }
}
