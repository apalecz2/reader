/* Server configuration, from the environment.
 *
 *   READER_HOST                 127.0.0.1         where to listen (0.0.0.0 in a container)
 *   READER_PORT                 8787
 *   READER_DATA_DIR             ./data            library database and files
 *   READER_WEB_DIR              apps/web/dist     the built app, served at / (when it exists)
 *   READER_MODELS_DIR           (none)            voice model files for the browser, served at /models/
 *   READER_VOICE_URL            (none)            the voice server (workers/voice), proxied at /voice-api
 *   CLAUDE_RUNNER_URL           (none)            claude-runner, e.g. http://claude-runner:8000
 *   CLAUDE_RUNNER_KEY           (none)            this app's runner key (or CLAUDE_RUNNER_KEY_FILE)
 *   READER_PROFILES             (none)            JSON file of AI profiles (replaces the defaults)
 *   READER_JOB_CONCURRENCY      1                 AI jobs running at once
 *
 * There is no login: the server is meant to be reachable only on your Tailscale network
 * (README, "Home server"). Don't publish its port to the internet. */
import { existsSync, readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

export interface ServerConfig {
  host: string;
  port: number;
  dataDir: string;
  webDir: string | null;
  modelsDir: string | null;
  voiceUrl: string | null;
  runner: { url?: string; key?: string };
  profilesFile: string | null;
  jobConcurrency: number;
  /** Finished jobs are forgotten after this long. */
  jobTtlMs: number;
  /** A job nobody follows (tab closed) is cancelled after this long. */
  jobAbandonMs: number;
}

const here = dirname(fileURLToPath(import.meta.url));

export function loadConfig(env: NodeJS.ProcessEnv = process.env): ServerConfig {
  const int = (v: string | undefined, d: number) => (v && /^\d+$/.test(v) ? parseInt(v, 10) : d);
  const web = env.READER_WEB_DIR ? resolve(env.READER_WEB_DIR) : resolve(here, '../../web/dist');
  let key = env.CLAUDE_RUNNER_KEY || undefined;
  if (!key && env.CLAUDE_RUNNER_KEY_FILE) key = readFileSync(env.CLAUDE_RUNNER_KEY_FILE, 'utf8').trim() || undefined;
  return {
    host: env.READER_HOST || '127.0.0.1',
    port: int(env.READER_PORT, 8787),
    dataDir: resolve(env.READER_DATA_DIR || 'data'),
    webDir: existsSync(join(web, 'index.html')) ? web : null,
    modelsDir: env.READER_MODELS_DIR ? resolve(env.READER_MODELS_DIR) : null,
    voiceUrl: env.READER_VOICE_URL || null,
    runner: { url: env.CLAUDE_RUNNER_URL || undefined, key },
    profilesFile: env.READER_PROFILES || null,
    jobConcurrency: Math.max(1, int(env.READER_JOB_CONCURRENCY, 1)),
    jobTtlMs: 60 * 60 * 1000,
    jobAbandonMs: 2 * 60 * 1000,
  };
}
