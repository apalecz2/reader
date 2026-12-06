/* The skip-clean pipeline: rules → AI processor (told about rule marks) → merge →
 * optional reviewer. Port of skip_marker/process.py. Runs unchanged in the browser
 * (direct transport) and on the server (job). */
import type { Processor, RunContext } from './base';
import type { ChatModel } from './base';
import { Proposal, type Doc } from './doc';
import type { CleanPrefs } from './prompts';
import { Reviewer } from './processors';
import * as rules from './rules';
import { merge } from './validate';

export interface KnownMarkInput { w0: number; w1: number; category?: string; reason?: string; source?: string }

export function knownFromClient(marks: KnownMarkInput[] | undefined): Proposal[] {
  const out: Proposal[] = [];
  for (const m of marks ?? []) {
    if (!Number.isInteger(m.w0) || !Number.isInteger(m.w1)) continue;
    out.push(new Proposal(m.w0, m.w1, m.category ?? 'other', m.reason ?? '', m.source ?? 'earlier'));
  }
  return out;
}

export interface PipelineOptions {
  processor?: Processor;
  /** Label for the log line. */
  processorLabel?: string;
  reviewer?: ChatModel;
  useRules?: boolean;
  known?: Proposal[];
  reviewRules?: boolean;
}

export async function runPipeline(doc: Doc, prefs: CleanPrefs, ctx: RunContext, o: PipelineOptions = {}): Promise<Proposal[]> {
  const known = [...(o.known ?? [])];
  let out: Proposal[] = [];
  const started = Date.now();
  if (o.useRules ?? true) {
    const found = rules.run(doc, prefs);
    ctx.log(`rules: ${found.length} marks`);
    ctx.emit('proposals', { marks: found.map((p) => p.toJSON(doc)) });
    out.push(...found);
  }
  if (o.processor) {
    if (o.processorLabel) ctx.log(`AI: ${o.processorLabel}`);
    out.push(...await o.processor.propose(doc, prefs, ctx, merge([...known, ...out])));
  }
  out = merge(out);
  if (o.reviewer) {
    ctx.log(`reviewing with ${o.reviewer.name}`);
    await new Reviewer(o.reviewer, { includeRules: o.reviewRules }).review(doc, prefs, out, ctx);
  }
  ctx.log(`finished in ${((Date.now() - started) / 1000).toFixed(1)}s, ${out.length} marks`);
  return out;
}
