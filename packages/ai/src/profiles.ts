/* Provider profiles and the provider registry. Port of skip_marker/config.py.
 *
 * Profiles are data (packages/shared AIProfile). A provider type maps to a factory;
 * '@reader/ai' registers the browser-safe ones (anthropic, openai-compat) and
 * '@reader/ai/node' adds claude-cli, so the browser bundle never pulls in child_process. */
import type { AIProfile } from '@reader/shared';
import { ModelError, type ChatModel, type Processor } from './base';
import { JsonProcessor, ToolProcessor, Voting } from './processors';
import { AnthropicAPI } from './providers/anthropic';
import { OpenAICompat } from './providers/openaiCompat';

export const GEMINI = 'https://generativelanguage.googleapis.com/v1beta/openai/';

/** Profiles the browser can run with the user's own key. Tuned defaults from the prototype. */
export const DIRECT_PROFILES: AIProfile[] = [
  { id: 'anthropic-haiku', label: 'Claude Haiku (your Anthropic key)', type: 'anthropic', model: 'claude-haiku-5-5',
    strategy: 'json', transport: 'direct', keyRef: 'anthropic', priceIn: 0.10, priceOut: 0.50,
    note: 'Whole book in one call. 100% precision and recall on the prototype’s test book.' },
  { id: 'anthropic-sonnet', label: 'Claude Sonnet (your Anthropic key)', type: 'anthropic', model: 'claude-sonnet-5-5',
    strategy: 'json', transport: 'direct', keyRef: 'anthropic', priceIn: 2, priceOut: 10,
    note: 'No more accurate than Haiku in tests; costs more.' },
  { id: 'gemini-flash-lite', label: 'Gemini Flash-Lite, tools (your Gemini key)', type: 'openai-compat', baseUrl: GEMINI,
    model: 'gemini-2.5-flash-lite', strategy: 'tools', windowChars: 12000, transport: 'direct', keyRef: 'gemini',
    priceIn: 0.10, priceOut: 0.40, note: 'Cheap; small windows with tools.' },
  { id: 'gemini-flash-lite-json', label: 'Gemini Flash-Lite, JSON (your Gemini key)', type: 'openai-compat', baseUrl: GEMINI,
    model: 'gemini-2.5-flash-lite', strategy: 'json', windowChars: 40000, transport: 'direct', keyRef: 'gemini',
    priceIn: 0.10, priceOut: 0.40, note: 'Cheap; JSON per window, no tools.' },
  { id: 'ollama', label: 'Ollama (local model)', type: 'openai-compat', baseUrl: 'http://localhost:11434/v1', model: 'qwen3:4b',
    strategy: 'json', schema: true, windowChars: 8000, transport: 'direct', note: 'A model running on this computer.' },
];

export interface BuildEnv {
  /** Keys by KeyRef (browser: from local storage; server: from the environment). */
  keys?: Partial<Record<string, string>>;
  /** Running in a browser. */
  browser?: boolean;
  fetch?: typeof fetch;
}

export type ProviderFactory = (p: AIProfile, env: BuildEnv) => ChatModel;

const providers = new Map<string, ProviderFactory>();

export function registerProvider(type: string, factory: ProviderFactory): void {
  providers.set(type, factory);
}

function keyFor(p: AIProfile, env: BuildEnv): string | undefined {
  if (!p.keyRef) return undefined;
  const k = env.keys?.[p.keyRef];
  if (!k) throw new ModelError(`${p.label} needs a ${p.keyRef} API key (Settings → AI)`, true);
  return k;
}

registerProvider('anthropic', (p, env) => new AnthropicAPI({
  model: p.model, apiKey: keyFor(p, env), browser: env.browser, maxTokens: p.maxTokens, effort: p.effort,
}));
registerProvider('openai-compat', (p, env) => new OpenAICompat({
  model: p.model, baseUrl: p.baseUrl ?? '', apiKey: keyFor(p, env), tools: p.tools, schema: p.schema,
  maxTokens: p.maxTokens, priceIn: p.priceIn, priceOut: p.priceOut, fetch: env.fetch,
}));

export function buildModel(p: AIProfile, env: BuildEnv = {}): ChatModel {
  const f = providers.get(p.type);
  if (!f) throw new ModelError(`no provider for '${p.type}' here${p.type === 'claude-cli' ? ' (claude -p runs on the server)' : ''}`, true);
  return f(p, env);
}

export function buildProcessor(p: AIProfile, env: BuildEnv = {}, votes = 1): Processor {
  const model = buildModel(p, env);
  // current Claude models reject sampling parameters; others vote with some randomness
  const temperature = p.type === 'openai-compat' ? (p.temperature ?? (votes > 1 ? 0.8 : undefined)) : undefined;
  const proc = p.strategy === 'tools'
    ? new ToolProcessor(model, { windowChars: p.windowChars ?? 12000, temperature })
    : new JsonProcessor(model, { windowChars: p.windowChars ?? 1_500_000, temperature });
  return votes > 1 ? new Voting(proc, votes) : proc;
}
