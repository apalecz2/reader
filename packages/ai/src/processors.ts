/* Strategies for turning a book into skip proposals. Port of skip_marker/ai/processors.py.
 *
 * JsonProcessor  The model reads blocks and returns one JSON list of marks. With a large
 *                window (the default for long-context models) that is a single call over
 *                the whole book. Invalid marks are dropped; the model gets one chance to fix them.
 * ToolProcessor  For small/cheap models: small windows worked through with tools (mark_skip,
 *                reword, unmark, view_blocks, search, list_marks, done). Every call is validated;
 *                errors go back to the model.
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
    const wins = windows(doc, this.windowChars);
    const found: Proposal[] = [];
    for (let k = 0; k < wins.length; k++) {
      ctx.check();
      ctx.emit('progress', { done: k, total: wins.length, msg: `${this.model.name}: part ${k + 1}/${wins.length}` });
      const user = windowIntro(doc, wins[k], k, wins.length) + prompts.render(doc, wins[k], this.blockLimit, covered) +
        '\n\nReturn every block (or part of a block) to skip as JSON: {"marks": [...]}. ' +
        'Return {"marks": []} if nothing should be skipped.';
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

/* ------------------------------------------------------------------ tools */
export const TOOL_GUIDE = `Work through the blocks shown. For each block (or part of a block) to skip, call mark_skip.
For words that should be spoken differently (reword categories only), call reword.
You may call several tools at once. Use view_blocks to see full text of shortened blocks, and search to
find repeated patterns. When this part is finished, call done. If nothing needs skipping, call done.`;

export const TOOLS: ToolSpec[] = [
  { name: 'mark_skip', description: 'Mark consecutive blocks (or words inside one block) to be skipped by the reader.', parameters: {
    type: 'object',
    properties: {
      from: { type: 'integer', description: 'first block id' },
      to: { type: 'integer', description: 'last block id, inclusive; same as from for one block' },
      words: { type: 'array', items: { type: 'integer' }, description: 'optional [first, last] 0-based word positions, only when from == to' },
      category: { type: 'string' },
      reason: { type: 'string', description: 'under 12 words' },
    },
    required: ['from', 'category', 'reason'],
  } },
  { name: 'reword', description: "Say a few words of one block differently (reword categories only), e.g. 'IV 13' → " +
    "'Book 4, discourse 13'. Use only words from the passage, number words, and the book's names for its parts.", parameters: {
    type: 'object',
    properties: {
      block: { type: 'integer', description: 'block id' },
      words: { type: 'array', items: { type: 'integer' }, description: '[first, last] 0-based positions of the words to replace' },
      say: { type: 'string', description: 'what to speak instead' },
      category: { type: 'string' },
      reason: { type: 'string', description: 'under 12 words' },
    },
    required: ['block', 'words', 'say', 'category', 'reason'],
  } },
  { name: 'unmark', description: 'Remove a mark you made earlier, by its id.',
    parameters: { type: 'object', properties: { id: { type: 'string' } }, required: ['id'] } },
  { name: 'view_blocks', description: 'Show the full text of blocks from..to (at most 40).', parameters: {
    type: 'object', properties: { from: { type: 'integer' }, to: { type: 'integer' } }, required: ['from'] } },
  { name: 'search', description: 'Find blocks anywhere in the book whose text matches a regular expression (case-insensitive).',
    parameters: { type: 'object', properties: { pattern: { type: 'string' } }, required: ['pattern'] } },
  { name: 'list_marks', description: 'List the marks in this part of the book.', parameters: { type: 'object', properties: {} } },
  { name: 'done', description: 'Finish this part of the book.', parameters: { type: 'object', properties: {} } },
];

export interface ToolProcessorOptions { windowChars?: number; maxSteps?: number; blockLimit?: number; temperature?: number }

class BadArgs extends Error {}

const intArg = (v: unknown): number => {
  const n = typeof v === 'number' ? v : typeof v === 'string' && /^\s*[+-]?\d+\s*$/.test(v) ? parseInt(v, 10) : NaN;
  if (!Number.isFinite(n)) throw new BadArgs(`invalid literal for int(): ${pyRepr(v)}`);
  return Math.trunc(n);
};

export class ToolProcessor implements Processor {
  readonly windowChars: number;
  readonly maxSteps: number;
  readonly blockLimit: number;
  readonly temperature?: number;

  constructor(readonly model: ChatModel, o: ToolProcessorOptions = {}) {
    if (!model.supportsTools) throw new Error(`${model.name} has no tool calling; use the json strategy`);
    this.windowChars = o.windowChars ?? 12_000;
    this.maxSteps = o.maxSteps ?? 14;
    this.blockLimit = o.blockLimit ?? 160;
    this.temperature = o.temperature;
  }

  async propose(doc: Doc, prefs: CleanPrefs, ctx: RunContext, known: Proposal[]): Promise<Proposal[]> {
    const allowed = prompts.allowedCategories(prefs);
    const wins = windows(doc, this.windowChars);
    const found = new Map<string, Proposal>();
    const system = prompts.systemPrompt(prefs) + '\n\n' + TOOL_GUIDE;
    for (let k = 0; k < wins.length; k++) {
      ctx.check();
      ctx.emit('progress', { done: k, total: wins.length, msg: `${this.model.name}: part ${k + 1}/${wins.length}` });
      const before = new Set(found.keys());
      const covered = coveredBlocks(doc, [...known, ...found.values()]);
      const user = windowIntro(doc, wins[k], k, wins.length) + prompts.render(doc, wins[k], this.blockLimit, covered);
      await this.runWindow(doc, wins[k], allowed, system, user, found, known, ctx);
      ctx.emit('proposals', { marks: [...found.keys()].filter((i) => !before.has(i)).map((i) => found.get(i)!.toJSON(doc)) });
    }
    ctx.emit('progress', { done: wins.length, total: wins.length, msg: `${this.model.name}: done` });
    return merge([...found.values()]);
  }

  private async runWindow(doc: Doc, win: Block[], allowed: Set<string>, system: string, user: string,
    found: Map<string, Proposal>, known: Proposal[], ctx: RunContext) {
    const lo = doc.indexOf(win[0].id), hi = doc.indexOf(win[win.length - 1].id);
    const mine = new Set<string>();
    const messages: Message[] = [{ role: 'system', content: system }, { role: 'user', content: user }];
    let nudged = false;
    for (let step = 0; step < this.maxSteps; step++) {
      ctx.check();
      const reply = await this.model.chat(messages, { tools: TOOLS, temperature: this.temperature, ctx });
      ctx.addUsage(reply.usage);
      messages.push({ role: 'assistant', content: reply.text, tool_calls: reply.toolCalls, raw: reply.raw });
      if (!reply.toolCalls.length) {
        if (nudged) return;
        nudged = true;
        messages.push({ role: 'user', content: 'Use the tools: call mark_skip for each block to skip, ' +
          'then call done. Call done if nothing needs skipping.' });
        continue;
      }
      let finished = false;
      for (const call of reply.toolCalls) {
        let result: string, err: boolean;
        if (call.name === 'done') { finished = true; result = 'ok'; err = false; }
        else [result, err] = this.exec(doc, call, lo, hi, allowed, found, mine, known);
        messages.push({ role: 'tool', tool_call_id: call.id, content: result, is_error: err });
      }
      if (finished) return;
    }
    ctx.log(`part ended after ${this.maxSteps} steps without done()`);
  }

  exec(doc: Doc, call: ToolCall, lo: number, hi: number, allowed: Set<string>, found: Map<string, Proposal>,
    mine: Set<string>, known: Proposal[]): [string, boolean] {
    let a = call.args || {};
    if (call.badJson != null) return [`Error: arguments were not valid JSON: ${call.badJson.slice(0, 200)}`, true];
    try {
      if (call.name === 'reword') {
        a = { ...a, from: a.block, to: a.block };
        if (!prompts.REPLACE.has(a.category as string)) {
          return [`Error: reword needs a reword category: ${[...prompts.REPLACE].filter((c) => allowed.has(c)).sort().join(', ')}`, true];
        }
      }
      if (call.name === 'mark_skip' || call.name === 'reword') {
        if (call.name === 'mark_skip' && prompts.REPLACE.has(a.category as string)) return ["Error: that category rewords text; call reword with 'say'.", true];
        const fid = a.from;
        if (typeof fid === 'number' && doc.byId.has(Math.trunc(fid))) {
          const i = doc.indexOf(Math.trunc(fid));
          if (!(lo - 2 <= i && i <= hi + 2)) {
            return [`Error: block #${Math.trunc(fid)} is outside this part (#${doc.blocks[lo].id}–#${doc.blocks[hi].id}).`, true];
          }
        }
        const p = resolve(doc, a, allowed, this.model.name);
        for (const q of known) if (q.w0 <= p.w0 && p.w1 <= q.w1) return [`Already marked as ${q.category}; nothing to do.`, false];
        found.set(p.id, p);
        mine.add(p.id);
        if (p.say !== null) return [`ok: ${p.id} says "${p.say}" for "${doc.textOf(p.w0, p.w1)}"`, false];
        return [`ok: ${p.id} marks ${p.w1 - p.w0} words: "${pySlice(doc.textOf(p.w0, p.w1), 0, 80)}"`, false];
      }
      if (call.name === 'unmark') {
        const mid = String(a.id ?? '');
        if (mine.has(mid)) {
          found.delete(mid);
          mine.delete(mid);
          return [`ok: removed ${mid}`, false];
        }
        return [`Error: no mark ${pyRepr(mid)} made in this part. Use list_marks.`, true];
      }
      if (call.name === 'view_blocks') {
        const f = intArg(a.from);
        const t = a.to === undefined ? f : intArg(a.to);
        if (!doc.byId.has(f)) throw new Invalid(`block #${f} does not exist`);
        const i = doc.indexOf(f);
        const j = doc.byId.has(t) ? doc.indexOf(t) : i;
        return [prompts.render(doc, doc.blocks.slice(i, Math.min(j, i + 39) + 1), 0), false];
      }
      if (call.name === 'search') {
        let rx: RegExp;
        try { rx = new RegExp(String(a.pattern ?? ''), 'i'); } catch (e) { throw new BadArgs((e as Error).message); }
        const hits = doc.blocks.filter((b) => rx.test(b.text));
        const more = hits.length > 25 ? `\n(${hits.length - 25} more not shown)` : '';
        return [(prompts.render(doc, hits.slice(0, 25), 100) || 'No matches.') + more, false];
      }
      if (call.name === 'list_marks') {
        if (!mine.size) return ['No marks in this part yet.', false];
        return [[...mine].map((i) => {
          const m = found.get(i)!;
          return `${i}: #${m.firstBlock}–#${m.lastBlock} ${m.category} "${pySlice(doc.textOf(m.w0, m.w1), 0, 60)}"`;
        }).join('\n'), false];
      }
      return [`Error: unknown tool ${pyRepr(call.name)}`, true];
    } catch (e) {
      if (e instanceof Invalid) return [`Error: ${e.message}`, true];
      if (e instanceof BadArgs || e instanceof TypeError) return [`Error: bad arguments: ${(e as Error).message}`, true];
      throw e;
    }
  }
}

/* ------------------------------------------------------------------ review */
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
