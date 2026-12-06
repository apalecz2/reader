/* AI profiles and the job API (v1), shared by the web app, packages/ai and the server.
 *
 * A profile says which model to use and how: provider type, model, strategy, where it
 * runs (transport). Browser profiles run "direct" with the user's own key (BYOK); the
 * server reports the profiles it can run (GET /v1/ai/profiles), including claude -p.
 * A future "managed" profile is just a server profile whose key the operator holds and
 * meters per user: callers don't change. */
import { z } from 'zod';

export const ProviderType = z.enum(['anthropic', 'openai-compat', 'claude-cli']);
export type ProviderType = z.infer<typeof ProviderType>;

/** Which stored key a direct profile needs (keys live only in this browser). */
export const KeyRef = z.enum(['anthropic', 'gemini', 'openai', 'openrouter']);
export type KeyRef = z.infer<typeof KeyRef>;

export const AIProfile = z.object({
  id: z.string(),
  label: z.string(),
  note: z.string().optional(),
  type: ProviderType,
  model: z.string(),
  /** json: one JSON reply per window (long-context models); tools: small windows with tool calls. */
  strategy: z.enum(['json', 'tools']).default('json'),
  windowChars: z.number().optional(),
  transport: z.enum(['direct', 'server']),
  keyRef: KeyRef.optional(),
  baseUrl: z.string().optional(),
  tools: z.boolean().optional(),
  schema: z.boolean().optional(),
  maxTokens: z.number().optional(),
  effort: z.enum(['low', 'medium', 'high', 'xhigh', 'max']).optional(),
  /** USD per 1M tokens, for estimates. */
  priceIn: z.number().optional(),
  priceOut: z.number().optional(),
  /** Usage is billed to a subscription (claude -p): cost shown is list price only. */
  subscription: z.boolean().optional(),
  temperature: z.number().optional(),
  /** Server profiles: can it run right now, and why not. */
  ready: z.boolean().optional(),
  status: z.string().optional(),
  /** claude-cli only (server side). */
  binary: z.string().optional(),
  maxBudgetUsd: z.number().optional(),
});
export type AIProfile = z.infer<typeof AIProfile>;

export const CleanPrefs = z.object({
  categories: z.array(z.string()).optional(),
  instructions: z.string().optional(),
});

/** A mark the client already has (rules, earlier runs), so the model doesn't repeat it. */
export const KnownMark = z.object({
  w0: z.number().int(), w1: z.number().int(), category: z.string().default('other'),
  reason: z.string().optional(), source: z.string().optional(),
});

export const BlockSchema = z.object({
  id: z.number().int(), w0: z.number().int(), w1: z.number().int(), text: z.string(),
  kind: z.string().optional(), page: z.number().nullable().optional(), y: z.number().nullable().optional(),
  y2: z.number().nullable().optional(), size: z.number().nullable().optional(), ctx: z.string().optional(),
  repeats: z.number().optional(),
});

export const DocSchema = z.object({
  version: z.number().optional(),
  parser: z.object({ name: z.string(), version: z.number() }).optional(),
  kind: z.string(),
  title: z.string().optional(),
  fingerprint: z.string().optional(),
  nWords: z.number().optional(),
  pages: z.number().optional(),
  blocks: z.array(BlockSchema),
  small: z.record(z.string(), z.number()).optional(),
});

export const SkipCleanInput = z.object({
  doc: DocSchema,
  prefs: CleanPrefs,
  /** Profile id for the AI pass; omit for rules only. */
  profile: z.string().optional(),
  reviewer: z.string().optional(),
  votes: z.number().int().min(1).max(7).optional(),
  useRules: z.boolean().optional(),
  reviewRules: z.boolean().optional(),
  known: z.array(KnownMark).optional(),
});
export type SkipCleanInput = z.infer<typeof SkipCleanInput>;

export const ReviewSchema = z.object({ verdict: z.enum(['agree', 'disagree']), note: z.string(), by: z.string() });

export const ProposalSchema = z.object({
  id: z.string(), w0: z.number().int(), w1: z.number().int(), category: z.string(), reason: z.string(),
  source: z.string(), confidence: z.number(), blocks: z.tuple([z.number().nullable(), z.number().nullable()]),
  review: ReviewSchema.optional(), say: z.string().optional(), text: z.string().optional(),
});

export const UsageTotals = z.object({ input_tokens: z.number(), output_tokens: z.number(), cost_usd: z.number(), calls: z.number() });

export const SkipCleanResult = z.object({
  fingerprint: z.string(),
  marks: z.array(ProposalSchema),
  usage: UsageTotals,
});
export type SkipCleanResult = z.infer<typeof SkipCleanResult>;

/** Registered task ids. 'summarize' is reserved (Phase 7). */
export const TaskId = z.enum(['skip-clean', 'summarize']);
export type TaskId = z.infer<typeof TaskId>;

export const JobCreate = z.object({ task: TaskId, input: z.unknown() });
export type JobCreate = z.infer<typeof JobCreate>;

export const JobState = z.enum(['queued', 'running', 'done', 'error', 'cancelled']);
export type JobState = z.infer<typeof JobState>;

export const JobInfo = z.object({
  id: z.string(), task: TaskId, state: JobState, created: z.number(),
  error: z.string().optional(), result: z.unknown().optional(),
});
export type JobInfo = z.infer<typeof JobInfo>;

/** Events streamed over SSE (GET /v1/jobs/:id/events). Pipeline events pass through as is. */
export interface JobEvent {
  type: 'log' | 'progress' | 'proposals' | 'usage' | 'state' | 'done' | 'error' | 'cancelled' | string;
  [k: string]: unknown;
}

export const ProfilesResponse = z.object({ profiles: z.array(AIProfile) });
