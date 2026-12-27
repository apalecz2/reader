/* Server configuration, from the environment. Self-hosting needs none of it; the cloud needs the
 * "cloud" block. Reference with examples: docs/self-hosting/configuration.md.
 *
 *   READER_MODE                 self              self: one owner, no login; cloud: accounts (Supabase)
 *   READER_HOST                 127.0.0.1         where to listen (0.0.0.0 in a container)
 *   READER_PORT                 8787              (PORT also works, as Cloud Run sets it)
 *   READER_DATA_DIR             ./data            self: the embedded database and the blob folder
 *   DATABASE_URL                (none)            Postgres; without it, PGlite in <data>/pg
 *   READER_WEB_DIR              apps/web/dist     the built app, served at / (self)
 *   READER_MODELS_DIR           (none)            voice model files, served at /models/ (self)
 *   READER_VOICE_URL            (none)            the voice server (workers/voice), proxied at /voice-api
 *   READER_ALLOWED_HOSTS        (none)            self: extra Host names to accept, comma-separated
 *                                                 (*.example.com allowed); IPs, localhost and *.ts.net always are
 *   CLAUDE_RUNNER_URL           (none)            claude-runner, e.g. http://claude-runner:8000 (self)
 *   CLAUDE_RUNNER_KEY           (none)            this app's runner key (or CLAUDE_RUNNER_KEY_FILE)
 *   READER_PROFILES             (none)            JSON file of AI profiles (replaces the defaults)
 *   READER_JOB_CONCURRENCY      1                 AI jobs running at once
 *
 * cloud:
 *   SUPABASE_URL                                  https://<project>.supabase.co (its JWT keys)
 *   SUPABASE_JWT_SECRET         (none)            only for projects still on the legacy shared secret
 *   SUPABASE_SERVICE_ROLE_KEY   (none)            lets account deletion remove the sign-in too
 *   READER_APP_ORIGIN                             the app's origin, for CORS (https://app.example.com)
 *   S3_ENDPOINT, S3_BUCKET, S3_ACCESS_KEY_ID, S3_SECRET_ACCESS_KEY, S3_REGION (auto)
 *                                                 the blob store (Cloudflare R2, or any S3 API); also
 *                                                 usable when self-hosting instead of the folder
 *   READER_FREE_STORAGE_MB      200               storage per account without a 'storage' entitlement
 *   READER_FREE_TEXT_MB         20                database space per account for clean-ups, notes and covers
 *   READER_RATE_LIMIT           600               requests per minute per account (or IP)
 *
 * Self-hosted, there is no login: the server is meant to be reachable only on your own network
 * (Tailscale, or a proxy that signs people in). Don't publish its port to the internet. */
import { existsSync, readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { S3Options } from './blobs';

export type Mode = 'self' | 'cloud';

export interface ServerConfig {
  mode: Mode;
  host: string;
  port: number;
  dataDir: string;
  databaseUrl: string | null;
  webDir: string | null;
  modelsDir: string | null;
  voiceUrl: string | null;
  allowedHosts: string[];
  runner: { url?: string; key?: string };
  profilesFile: string | null;
  jobConcurrency: number;
  /** Finished jobs are forgotten after this long. */
  jobTtlMs: number;
  /** A job nobody follows (tab closed) is cancelled after this long. */
  jobAbandonMs: number;
  s3: S3Options | null;
  supabase: { url: string; jwtSecret?: string; serviceRoleKey?: string } | null;
  appOrigin: string | null;
  freeStorageBytes: number;
  freeTextBytes: number;
  rateLimit: number;
}

const here = dirname(fileURLToPath(import.meta.url));

/** The id of the one owner when self-hosted (no accounts). */
export const SELF_OWNER = '00000000-0000-0000-0000-000000000000';

export function loadConfig(env: NodeJS.ProcessEnv = process.env): ServerConfig {
  const int = (v: string | undefined, d: number) => (v && /^\d+$/.test(v) ? parseInt(v, 10) : d);
  const mode: Mode = env.READER_MODE === 'cloud' ? 'cloud' : 'self';
  const web = env.READER_WEB_DIR ? resolve(env.READER_WEB_DIR) : resolve(here, '../../web/dist');
  let key = env.CLAUDE_RUNNER_KEY || undefined;
  if (!key && env.CLAUDE_RUNNER_KEY_FILE) key = readFileSync(env.CLAUDE_RUNNER_KEY_FILE, 'utf8').trim() || undefined;
  const s3 = env.S3_ENDPOINT && env.S3_BUCKET && env.S3_ACCESS_KEY_ID && env.S3_SECRET_ACCESS_KEY
    ? { endpoint: env.S3_ENDPOINT, bucket: env.S3_BUCKET, accessKeyId: env.S3_ACCESS_KEY_ID, secretAccessKey: env.S3_SECRET_ACCESS_KEY, region: env.S3_REGION || 'auto' }
    : null;
  const c: ServerConfig = {
    mode,
    host: env.READER_HOST || '127.0.0.1',
    port: int(env.READER_PORT || env.PORT, 8787),
    dataDir: resolve(env.READER_DATA_DIR || 'data'),
    databaseUrl: env.DATABASE_URL || null,
    webDir: existsSync(join(web, 'index.html')) ? web : null,
    modelsDir: env.READER_MODELS_DIR ? resolve(env.READER_MODELS_DIR) : null,
    voiceUrl: env.READER_VOICE_URL || null,
    allowedHosts: (env.READER_ALLOWED_HOSTS || '').split(',').map((h) => h.trim().toLowerCase()).filter(Boolean),
    runner: { url: env.CLAUDE_RUNNER_URL || undefined, key },
    profilesFile: env.READER_PROFILES || null,
    jobConcurrency: Math.max(1, int(env.READER_JOB_CONCURRENCY, 1)),
    jobTtlMs: 60 * 60 * 1000,
    jobAbandonMs: 2 * 60 * 1000,
    s3,
    supabase: env.SUPABASE_URL ? { url: env.SUPABASE_URL.replace(/\/$/, ''), jwtSecret: env.SUPABASE_JWT_SECRET || undefined, serviceRoleKey: env.SUPABASE_SERVICE_ROLE_KEY || undefined } : null,
    appOrigin: env.READER_APP_ORIGIN?.replace(/\/$/, '') || null,
    freeStorageBytes: int(env.READER_FREE_STORAGE_MB, 200) * 1e6,
    freeTextBytes: int(env.READER_FREE_TEXT_MB, 20) * 1e6,
    rateLimit: int(env.READER_RATE_LIMIT, 600),
  };
  if (mode === 'cloud') {
    const missing = [
      !c.databaseUrl && 'DATABASE_URL', !c.s3 && 'S3_ENDPOINT/S3_BUCKET/S3_ACCESS_KEY_ID/S3_SECRET_ACCESS_KEY',
      !c.supabase && 'SUPABASE_URL', !c.appOrigin && 'READER_APP_ORIGIN',
    ].filter(Boolean);
    if (missing.length) throw new Error(`READER_MODE=cloud needs ${missing.join(', ')}`);
  }
  return c;
}
