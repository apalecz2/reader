/* Provider profiles and the provider registry.
 *
 * Profiles are data (packages/shared AIProfile). A provider type maps to a factory. The only
 * provider is claude-runner, called by the reader server ('@reader/ai/server' lists the
 * profiles it offers); browsers run AI only as server jobs. */
import type { AIProfile } from '@reader/shared';
import { ModelError, type ChatModel, type Processor } from './base';
import { JsonProcessor, Voting } from './processors';
import { ClaudeRunner } from './providers/claudeRunner';

export interface BuildEnv {
  /** Where claude-runner is and this app's key (server side). */
  runner?: { url: string; key: string };
  /** Recorded with each call in the provider's own log (job id, document). */
  metadata?: Record<string, unknown>;
  fetch?: typeof fetch;
}

export type ProviderFactory = (p: AIProfile, env: BuildEnv) => ChatModel;

const providers = new Map<string, ProviderFactory>();

export function registerProvider(type: string, factory: ProviderFactory): void {
  providers.set(type, factory);
}

registerProvider('claude-runner', (p, env) => {
  if (!env.runner?.url || !env.runner.key) throw new ModelError('claude-runner isn’t configured on the server (CLAUDE_RUNNER_URL, CLAUDE_RUNNER_KEY)', true);
  return new ClaudeRunner({
    url: env.runner.url, key: env.runner.key, profile: p.runnerProfile ?? 'reader-clean', model: p.model,
    metadata: env.metadata, fetch: env.fetch,
  });
});

export function buildModel(p: AIProfile, env: BuildEnv = {}): ChatModel {
  const f = providers.get(p.type);
  if (!f) throw new ModelError(`no provider for '${p.type}'`, true);
  return f(p, env);
}

export function buildProcessor(p: AIProfile, env: BuildEnv = {}, votes = 1): Processor {
  const proc = new JsonProcessor(buildModel(p, env), { windowChars: p.windowChars ?? 1_500_000 });
  return votes > 1 ? new Voting(proc, votes) : proc;
}
