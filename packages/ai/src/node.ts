/* Node-only additions: the claude -p provider and its readiness check. Importing this
 * registers the 'claude-cli' provider type. */
import type { AIProfile } from '@reader/shared';
import { registerProvider } from './profiles';
import { ClaudeCli } from './providers/claudeCli';

export { ClaudeCli, claudeArgs, claudePrompt, parseClaudeOutput } from './providers/claudeCli';

registerProvider('claude-cli', (p) => new ClaudeCli({
  model: p.model, binary: p.binary, maxBudgetUsd: p.maxBudgetUsd, effort: p.effort,
}));

/** Profiles a server typically offers. Readiness is filled in by the server (serverProfiles). */
export const SERVER_PROFILES: AIProfile[] = [
  { id: 'claude-cli-haiku', label: 'Claude Haiku via Claude Code (server)', type: 'claude-cli', model: 'haiku', strategy: 'json',
    transport: 'server', subscription: true, priceIn: 0.10, priceOut: 0.50,
    note: 'Recommended: the server’s Claude subscription via claude -p; whole book in one call.' },
  { id: 'claude-cli', label: 'Claude Sonnet via Claude Code (server)', type: 'claude-cli', model: 'sonnet', strategy: 'json',
    transport: 'server', subscription: true, priceIn: 2, priceOut: 10,
    note: 'No more accurate than Haiku in tests; uses more of the subscription’s limits.' },
  { id: 'server-anthropic-haiku', label: 'Claude Haiku (server key)', type: 'anthropic', model: 'claude-haiku-5-5', strategy: 'json',
    transport: 'server', keyRef: 'anthropic', priceIn: 0.10, priceOut: 0.50, note: 'The server’s ANTHROPIC_API_KEY.' },
  { id: 'server-gemini-flash-lite', label: 'Gemini Flash-Lite, tools (server key)', type: 'openai-compat',
    baseUrl: 'https://generativelanguage.googleapis.com/v1beta/openai/', model: 'gemini-2.5-flash-lite', strategy: 'tools',
    windowChars: 12000, transport: 'server', keyRef: 'gemini', priceIn: 0.10, priceOut: 0.40, note: 'The server’s GEMINI_API_KEY.' },
];

/** Environment variable for each key reference. */
export const KEY_ENV: Record<string, string> = {
  anthropic: 'ANTHROPIC_API_KEY', gemini: 'GEMINI_API_KEY', openai: 'OPENAI_API_KEY', openrouter: 'OPENROUTER_API_KEY',
};

/** Fill in readiness the way config.py's readiness() does. */
export function readiness(p: AIProfile, env: NodeJS.ProcessEnv = process.env, claudeFound?: boolean): AIProfile {
  if (p.type === 'claude-cli') {
    const ok = claudeFound ?? ClaudeCli.available(p.binary ?? 'claude');
    return { ...p, ready: ok, status: ok ? 'claude found' : 'claude is not on the server’s PATH' };
  }
  if (p.keyRef) {
    const name = KEY_ENV[p.keyRef];
    const ok = !!env[name];
    return { ...p, ready: ok, status: ok ? 'ready' : `set ${name} on the server` };
  }
  return { ...p, ready: true, status: 'ready' };
}

/** Keys for server-side profiles, from the environment. */
export function envKeys(env: NodeJS.ProcessEnv = process.env): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [ref, name] of Object.entries(KEY_ENV)) if (env[name]) out[ref] = env[name]!;
  return out;
}
