/* The task registry. Callers run a task by id with an input; where it runs (a reader
 * server job, or in-process for the eval script and tests) is the transport's business. New AI features (summaries,
 * quizzes) register a task here: input schema, run function. */
import { SkipCleanInput, SkipCleanResult, SummarizeInput, SummarizeResult, type AIProfile, type TaskId } from '@reader/shared';
import type { z } from 'zod';
import { ModelError, RunContext } from './base';
import { Doc } from './doc';
import { knownFromClient, runPipeline } from './pipeline';
import { buildModel, buildProcessor, type BuildEnv } from './profiles';
import { SUMMARY_SYSTEM, summaryPrompt } from './prompts';

/** What a task needs from where it runs: the profiles available there and how to build them. */
export interface TaskEnv extends BuildEnv {
  profile(id: string): AIProfile | undefined;
}

export interface AITask<I = unknown, O = unknown> {
  id: TaskId;
  input: z.ZodType<I>;
  run(input: I, ctx: RunContext, env: TaskEnv): Promise<O>;
}

const tasks = new Map<string, AITask<any, any>>();

export function registerTask<I, O>(task: AITask<I, O>): void { tasks.set(task.id, task); }
export function getTask(id: string): AITask | undefined { return tasks.get(id); }

function need(env: TaskEnv, id: string): AIProfile {
  const p = env.profile(id);
  if (!p) throw new ModelError(`unknown AI profile '${id}'`, true);
  return p;
}

export const skipClean: AITask<SkipCleanInput, SkipCleanResult> = {
  id: 'skip-clean',
  input: SkipCleanInput as z.ZodType<SkipCleanInput>,
  async run(input, ctx, env) {
    const doc = Doc.fromJSON(input.doc);
    const prof = input.profile ? need(env, input.profile) : undefined;
    const rev = input.reviewer ? need(env, input.reviewer) : undefined;
    const votes = input.votes ?? 1;
    const marks = await runPipeline(doc, input.prefs, ctx, {
      processor: prof ? buildProcessor(prof, env, votes) : undefined,
      processorLabel: prof ? `${prof.id} (${prof.type}${prof.model ? `, ${prof.model}` : ''})${votes > 1 ? `, ${votes} votes` : ''}` : undefined,
      reviewer: rev ? buildModel(rev, env) : undefined,
      useRules: input.useRules ?? true,
      reviewRules: input.reviewRules,
      known: knownFromClient(input.known),
    });
    return { fingerprint: doc.fingerprint, marks: marks.map((p) => p.toJSON(doc)), usage: { ...ctx.usage } };
  },
};
registerTask(skipClean);

export const summarize: AITask<SummarizeInput, SummarizeResult> = {
  id: 'summarize',
  input: SummarizeInput,
  async run(input, ctx, env) {
    const model = buildModel(need(env, input.profile), env);
    ctx.emit('progress', { done: 0, total: 1, msg: `${model.name}: summarising` });
    ctx.check();
    // the model retries by itself (ClaudeRunner.chat)
    const reply = await model.chat([{ role: 'system', content: SUMMARY_SYSTEM }, { role: 'user', content: summaryPrompt(input.title, input.text) }], { ctx });
    ctx.addUsage(reply.usage);
    const text = reply.text.trim();
    if (!text) throw new ModelError('the model returned an empty summary', true);
    ctx.emit('progress', { done: 1, total: 1, msg: `${model.name}: done` });
    return { text, usage: { ...ctx.usage } };
  },
};
registerTask(summarize);
