/* AI profiles and the job API (v1), shared by the web app, packages/ai and the server.
 *
 * AI runs only on the reader server, as jobs (POST /api/v1/jobs); the server forwards model
 * calls to claude-runner (README, "AI clean-up"). A profile names the model and how to call
 * it; the server reports the profiles it can run (GET /api/v1/ai/profiles). Browsers never
 * hold keys. */
import { z } from 'zod';

export const ProviderType = z.enum(['claude-runner']);
export type ProviderType = z.infer<typeof ProviderType>;

export const AIProfile = z.object({
  id: z.string(),
  label: z.string(),
  note: z.string().optional(),
  type: ProviderType,
  /** Model alias or id (haiku, sonnet, …); the runner profile's default when unset. */
  model: z.string().optional(),
  /** claude-runner: the runner profile to call (its profiles.yaml). */
  runnerProfile: z.string().optional(),
  /** Characters of blocks per call (default: the whole book in one call). */
  windowChars: z.number().optional(),
  /** USD per 1M tokens at API prices, for estimates (a subscription doesn't bill this). */
  priceIn: z.number().optional(),
  priceOut: z.number().optional(),
  /** Can it run right now, and why not (filled in by the server). */
  ready: z.boolean().optional(),
  status: z.string().optional(),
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

/** Summarize a stretch of a book (the client cuts the text: a chapter or the whole book). */
export const SummarizeInput = z.object({
  title: z.string().max(1000),
  text: z.string().min(1).max(4_000_000),
  profile: z.string(),
});
export type SummarizeInput = z.infer<typeof SummarizeInput>;

export const SummarizeResult = z.object({ text: z.string(), usage: UsageTotals });
export type SummarizeResult = z.infer<typeof SummarizeResult>;

/** Registered task ids. */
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

/** Events streamed over SSE (GET /api/v1/jobs/:id/events). Pipeline events pass through as is. */
export interface JobEvent {
  type: 'log' | 'progress' | 'proposals' | 'usage' | 'state' | 'done' | 'error' | 'cancelled' | string;
  [k: string]: unknown;
}

export const ProfilesResponse = z.object({ profiles: z.array(AIProfile) });
