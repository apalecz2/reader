/* Strategies for turning a book into skip proposals. Port of skip_marker/ai/processors.py.
 *
 * JsonProcessor  The model reads blocks and returns one JSON list of marks. With a large
 *                window (the default for long-context models) that is a single call over
 *                the whole book. Invalid marks are dropped; the model gets one chance to fix them.
 * Reviewer       A second model checks each AI proposal: agree/disagree.
 * Voting         Runs a processor K times and keeps marks most runs agree on. */
import { ModelError, RunContext, type ChatModel, type Message, type Processor, type Reply, type ToolCall, type ToolSpec } from './base';
import type { Block, Doc, Proposal } from './doc';
import * as prompts from './prompts';
import type { CleanPrefs } from './prompts';
import { pyJson, pyLen, pyRepr, pyRound, pySlice } from './py';
import { Invalid, merge, resolve, resolveAll } from './validate';

/** Blocks wholly inside an existing mark, shown to the model as ⟨skip:category⟩. */
export function coveredBlocks(doc: Doc, known: Proposal[]): Map<number, string> {
  const out = new Map<number, string>();
  for (const p of known) for (const b of doc.blocksBetween(p.w0, p.w1)) if (p.w0 <= b.w0 && b.w1 <= p.w1) out.set(b.id, p.category);
  return out;
}

export function windows(doc: Doc, maxChars: number, overlap = 4): Block[][] {
  const out: Block[][] = [];
  let cur: Block[] = [], size = 0;
  const cost = (b: Block) => Math.min(pyLen(b.text), 240) + 30;
  for (const b of doc.blocks) {
    const n = cost(b);
    if (cur.length && size + n > maxChars) {
      out.push(cur);
      cur = overlap ? cur.slice(-overlap) : [];
      size = cur.reduce((s, x) => s + cost(x), 0);
    }
    cur.push(b);
    size += n;
  }
  if (cur.length && (!out.length || cur[cur.length - 1] !== out[out.length - 1][out[out.length - 1].length - 1])) out.push(cur);
  return out;
}

function windowIntro(doc: Doc, win: Block[], k: number, n: number): string {
  const pages = win.map((b) => b.page).filter((p): p is number => p !== null);
  const where = pages.length ? `, pages ${Math.min(...pages)}–${Math.max(...pages)}` : '';
  const part = n > 1 ? `Part ${k + 1} of ${n}: ` : '';
  return `${prompts.docSummary(doc)}\n\n${part}blocks #${win[0].id}–#${win[win.length - 1].id}${where}:\n`;
}

const marksOf = (data: unknown): unknown[] =>
  data && typeof data === 'object' && !Array.isArray(data) ? ((data as { marks?: unknown[] }).marks ?? []) : Array.isArray(data) ? data : [];

/** Characters per call in "Read aloud in full": it returns a mark for nearly every number and
 *  short form, so a whole book in one call would run past the reply's length limit. */
export const FULL_SPOKEN_WINDOW = 60_000;

/** Window size and block shortening for these prefs. Full spoken mode needs every block whole:
 *  the model can only reword words it can see. */
export function shape(prefs: CleanPrefs, windowChars: number, blockLimit: number): { windowChars: number; blockLimit: number } {
  return prompts.isFullSpoken(prefs)
    ? { windowChars: Math.min(windowChars, FULL_SPOKEN_WINDOW), blockLimit: 0 }
    : { windowChars, blockLimit };
}

/* ------------------------------------------------------------------ JSON */
export interface JsonProcessorOptions { windowChars?: number; blockLimit?: number; repair?: boolean; temperature?: number }

export class JsonProcessor implements Processor {
  readonly windowChars: number;
  readonly blockLimit: number;
  readonly repair: boolean;
  readonly temperature?: number;

  constructor(readonly model: ChatModel, o: JsonProcessorOptions = {}) {
    this.windowChars = o.windowChars ?? 1_500_000;
    this.blockLimit = o.blockLimit ?? 220;
    this.repair = o.repair ?? true;
    this.temperature = o.temperature;
  }

  async propose(doc: Doc, prefs: CleanPrefs, ctx: RunContext, known: Proposal[]): Promise<Proposal[]> {
    const allowed = prompts.allowedCategories(prefs);
    const schema = prompts.marksSchema(allowed);
    const covered = coveredBlocks(doc, known);
    const { windowChars, blockLimit } = shape(prefs, this.windowChars, this.blockLimit);
    const full = prompts.isFullSpoken(prefs);
    const wins = windows(doc, windowChars);
    const found: Proposal[] = [];
    for (let k = 0; k < wins.length; k++) {
      ctx.check();
      ctx.emit('progress', { done: k, total: wins.length, msg: `${this.model.name}: part ${k + 1}/${wins.length}` });
      const user = windowIntro(doc, wins[k], k, wins.length) + prompts.render(doc, wins[k], blockLimit, covered) +
        (full
          ? '\n\nReturn every block (or part of a block) to skip, and every word to speak differently, as JSON: ' +
            '{"marks": [...]}. Return {"marks": []} if nothing needs a mark.'
          : '\n\nReturn every block (or part of a block) to skip as JSON: {"marks": [...]}. ' +
            'Return {"marks": []} if nothing should be skipped.');
      const messages: Message[] = [{ role: 'system', content: prompts.systemPrompt(prefs) }, { role: 'user', content: user }];
      const props = await this.ask(doc, messages, schema, allowed, ctx);
      found.push(...props);
      ctx.emit('proposals', { marks: props.map((p) => p.toJSON(doc)) });
    }
    ctx.emit('progress', { done: wins.length, total: wins.length, msg: `${this.model.name}: done` });
    return merge(found);
  }

  private async ask(doc: Doc, messages: Message[], schema: Record<string, unknown>, allowed: Set<string>, ctx: RunContext): Promise<Proposal[]> {
    const opts = { jsonSchema: schema, temperature: this.temperature, ctx };
    let reply: Reply;
    try {
      reply = await this.model.chat(messages, opts);
    } catch (e) {
      if (!(e instanceof ModelError) || e.fatal || !e.message.includes('JSON') || !this.repair) throw e;
      ctx.log(`${e.message}; asking again`);
      messages = [...messages, { role: 'user', content: 'Your last reply was not valid JSON. Reply with only the JSON object.' }];
      reply = await this.model.chat(messages, opts);
    }
    ctx.addUsage(reply.usage);
    const [props, errors] = resolveAll(doc, marksOf(reply.data), allowed, this.model.name);
    if (errors.length) ctx.log(`${errors.length} invalid mark(s) from ${this.model.name}: ${errors[0]}`);
    if (errors.length && this.repair && errors.length <= 40) {
      const fix: Message[] = [
        ...messages,
        { role: 'assistant', content: pyJson(reply.data ?? null) },
        { role: 'user', content: 'These marks were invalid and were dropped:\n- ' + errors.join('\n- ') +
          '\nReturn JSON with corrected versions of only those marks, or {"marks": []}.' },
      ];
      try {
        const r2 = await this.model.chat(fix, opts);
        ctx.addUsage(r2.usage);
        const [more, errors2] = resolveAll(doc, marksOf(r2.data), allowed, this.model.name);
        props.push(...more);
        if (errors2.length) ctx.log(`${errors2.length} mark(s) still invalid after repair; dropped`);
      } catch (e) {
        if (!(e instanceof ModelError)) throw e;
        ctx.log(`repair failed: ${e.message}`);
      }
    }
    return props;
  }
}

/* --------------------------------------------------------------- reviewer */
export interface ReviewerOptions { batch?: number; includeRules?: boolean }

export class Reviewer {
  readonly batch: number;
  readonly includeRules: boolean;
  constructor(readonly model: ChatModel, o: ReviewerOptions = {}) {
    this.batch = o.batch ?? 12;
    this.includeRules = o.includeRules ?? false;
  }

  async review(doc: Doc, prefs: CleanPrefs, props: Proposal[], ctx: RunContext): Promise<void> {
    const todo = props.filter((p) => this.includeRules || !(p.sources.length === 1 && p.sources[0] === 'rule'));
    if (!todo.length) return;
    const n = Math.ceil(todo.length / this.batch);
    for (let k = 0; k < n; k++) {
      ctx.check();
      const chunk = todo.slice(k * this.batch, (k + 1) * this.batch);
      ctx.emit('progress', { done: k, total: n, msg: `reviewer ${this.model.name}: ${k + 1}/${n}` });
      const body = chunk.map((p) => Reviewer.show(doc, p)).join('\n\n');
      const messages: Message[] = [
        { role: 'system', content: prompts.reviewerSystem(prefs) },
        { role: 'user', content: 'Proposals (marked text is between ⟦ and ⟧):\n\n' + body + '\n\nReturn a review for every id.' },
      ];
      let reply: Reply;
      try {
        reply = await this.model.chat(messages, { jsonSchema: prompts.REVIEW_SCHEMA, ctx });
      } catch (e) {
        if (!(e instanceof ModelError) || e.fatal) throw e;
        ctx.log(`review batch ${k + 1} failed: ${e.message}`);
        continue;
      }
      ctx.addUsage(reply.usage);
      const byId = new Map(chunk.map((p) => [p.id, p]));
      const reviews = (reply.data as { reviews?: { id?: unknown; verdict?: unknown; note?: unknown }[] } | null)?.reviews ?? [];
      for (const r of Array.isArray(reviews) ? reviews : []) {
        const p = byId.get(String(r.id));
        if (p && (r.verdict === 'agree' || r.verdict === 'disagree')) {
          p.review = { verdict: r.verdict, note: String(r.note ?? '').slice(0, 200), by: this.model.name };
        }
      }
      ctx.emit('proposals', { marks: chunk.filter((p) => p.review).map((p) => p.toJSON(doc)) });
    }
    ctx.emit('progress', { done: n, total: n, msg: 'review done' });
  }

  static show(doc: Doc, p: Proposal): string {
    const blocks = doc.blocksBetween(p.w0, p.w1);
    const i = doc.indexOf(blocks[0].id), j = doc.indexOf(blocks[blocks.length - 1].id);
    const before = doc.blocks.slice(Math.max(0, i - 2), i), after = doc.blocks.slice(j + 1, j + 3);
    const lines = [`id ${p.id} · category ${p.category} · reason: ${p.reason}` + (p.say !== null ? ` · say instead: "${p.say}"` : ''), 'context:'];
    for (const b of before) lines.push('  ' + prompts.renderBlock(b, doc.kind, 160));
    const shown = blocks.length <= 6 ? blocks : [...blocks.slice(0, 3), ...blocks.slice(-2)];
    for (const b of shown) {
      const ws = b.words;
      const s = Math.max(0, p.w0 - b.w0), e = Math.min(ws.length, p.w1 - b.w0);
      const text = [...ws.slice(0, s), '⟦' + ws.slice(s, e).join(' ') + '⟧', ...ws.slice(e)].join(' ');
      lines.push(`  #${b.id} [${prompts.tags(b, doc.kind)}] ${prompts.shorten(text, 400)}`);
      if (blocks.length > 6 && b === blocks[2]) lines.push(`  … ${blocks.length - 5} more marked blocks …`);
    }
    for (const b of after) lines.push('  ' + prompts.renderBlock(b, doc.kind, 160));
    return lines.join('\n');
  }
}

/* ------------------------------------------------------------------ voting */
/** Run `inner` k times; keep a mark only if at least half the runs proposed the same range. */
export class Voting implements Processor {
  constructor(readonly inner: Processor, readonly k = 3) {}

  async propose(doc: Doc, prefs: CleanPrefs, ctx: RunContext, known: Proposal[]): Promise<Proposal[]> {
    const runs: Proposal[][] = [];
    const quiet = new RunContext((e) => {
      if (e.type === 'proposals') return;
      ctx.onEvent('msg' in e ? { ...e, msg: `vote ${runs.length + 1}/${this.k}: ${e.msg ?? ''}` } : e);
    }, ctx.signal, ctx.usage);
    for (let r = 0; r < this.k; r++) runs.push(await this.inner.propose(doc, prefs, quiet, known));
    const votes = new Map<string, number>();
    for (const run of runs) for (const id of new Set(run.map((p) => p.id))) votes.set(id, (votes.get(id) ?? 0) + 1);
    const need = Math.ceil(this.k / 2);
    const keep = new Map<string, Proposal>();
    for (const run of runs) {
      for (const p of run) {
        const v = votes.get(p.id)!;
        if (v >= need && !keep.has(p.id)) {
          p.confidence = pyRound((p.confidence * v) / this.k, 2);
          p.reason += ` (${v}/${this.k} votes)`;
          keep.set(p.id, p);
        }
      }
    }
    ctx.log(`voting kept ${keep.size} of ${votes.size} distinct marks`);
    return [...keep.values()];
  }
}
