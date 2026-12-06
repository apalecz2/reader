/* Server configuration, from the environment.
 *
 *   READER_HOST                 127.0.0.1           where to listen
 *   READER_PORT                 8787
 *   READER_OWNER_TOKEN          (none)              required unless listening on loopback
 *   READER_ALLOW_ORIGIN         (none)              comma list of origins allowed by CORS ('*' = any)
 *   READER_PROFILES             (none)              JSON file of AI profiles (replaces the defaults)
 *   READER_JOB_CONCURRENCY      2                   AI jobs running at once
 *   READER_CLAUDE_CONCURRENCY   1                   of which claude -p processes
 *   READER_MODULES              ai                  plugins to enable (comma list)
 *   ANTHROPIC_API_KEY, GEMINI_API_KEY, …            keys for server-side profiles
 */
export interface ServerConfig {
  host: string;
  port: number;
  token: string | null;
  allowOrigins: string[];
  profilesFile: string | null;
  jobConcurrency: number;
  claudeConcurrency: number;
  modules: string[];
  /** Finished jobs are forgotten after this long. */
  jobTtlMs: number;
}

const LOOPBACK = new Set(['127.0.0.1', '::1', 'localhost']);

export function loadConfig(env: NodeJS.ProcessEnv = process.env): ServerConfig {
  const host = env.READER_HOST || '127.0.0.1';
  const token = env.READER_OWNER_TOKEN || null;
  if (!token && !LOOPBACK.has(host)) {
    throw new Error(`READER_OWNER_TOKEN must be set when listening on ${host} (anyone who can reach the server could use its AI keys and Claude subscription)`);
  }
  const int = (v: string | undefined, d: number) => (v && /^\d+$/.test(v) ? parseInt(v, 10) : d);
  return {
    host,
    port: int(env.READER_PORT, 8787),
    token,
    allowOrigins: (env.READER_ALLOW_ORIGIN || '').split(',').map((s) => s.trim()).filter(Boolean),
    profilesFile: env.READER_PROFILES || null,
    jobConcurrency: Math.max(1, int(env.READER_JOB_CONCURRENCY, 2)),
    claudeConcurrency: Math.max(1, int(env.READER_CLAUDE_CONCURRENCY, 1)),
    modules: (env.READER_MODULES || 'ai').split(',').map((s) => s.trim()).filter(Boolean),
    jobTtlMs: 60 * 60 * 1000,
  };
}
