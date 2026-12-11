/* What the reader server offers: its AI profiles and how to tell whether they can run.
 * Every profile goes through claude-runner, a separate service that runs `claude -p` on the
 * home server's Claude subscription (README, "AI clean-up"). */
import type { AIProfile } from '@reader/shared';

/** Default profiles. Each names a runner profile (its profiles.yaml) and a model alias. */
export const SERVER_PROFILES: AIProfile[] = [
  { id: 'runner-haiku', label: 'Claude Haiku', type: 'claude-runner', runnerProfile: 'reader-clean', model: 'haiku',
    priceIn: 0.10, priceOut: 0.50, note: 'Recommended: the whole book in one call.' },
  { id: 'runner-sonnet', label: 'Claude Sonnet', type: 'claude-runner', runnerProfile: 'reader-clean', model: 'sonnet',
    priceIn: 2, priceOut: 10, note: 'No more accurate than Haiku in tests; uses more of the plan’s limits.' },
];

export interface RunnerConfig { url?: string; key?: string }

/** Can this profile run here? (Its provider is configured.) Reachability is checked separately. */
export function readiness(p: AIProfile, runner: RunnerConfig, health?: { ok: boolean; status: string }): AIProfile {
  if (p.type === 'claude-runner') {
    if (!runner.url || !runner.key) return { ...p, ready: false, status: 'set CLAUDE_RUNNER_URL and CLAUDE_RUNNER_KEY on the server' };
    if (health && !health.ok) return { ...p, ready: false, status: health.status };
  }
  return { ...p, ready: true, status: 'ready' };
}

/** Ask claude-runner's /healthz (no key needed). */
export async function runnerHealth(url: string, f: typeof fetch = fetch): Promise<{ ok: boolean; status: string }> {
  try {
    const r = await f(url.replace(/\/+$/, '') + '/healthz', { signal: AbortSignal.timeout(4000) });
    let body: { status?: string } = {};
    try { body = await r.json() as { status?: string }; } catch { /* not JSON */ }
    if (r.ok) return { ok: true, status: body.status === 'warn' ? 'ready (claude-runner reports a warning)' : 'ready' };
    return { ok: false, status: `claude-runner is unhealthy (${body.status ?? `HTTP ${r.status}`})` };
  } catch (e) {
    return { ok: false, status: `claude-runner is unreachable at ${url}` };
  }
}
