/* The reader server. One image, two modes (config.ts):
 *
 *   self   one owner, no login, reachable only on your own network. Serves the app, /models/
 *          and the voice server too; the library is in Postgres (or embedded PGlite) and a folder.
 *   cloud  accounts (Supabase), the API only: the app is on a CDN, blobs in R2 (presigned URLs).
 *          Keeps nothing between requests, so it scales by running more instances. */
import { join } from 'node:path';
import { createGunzip } from 'node:zlib';
import rateLimit from '@fastify/rate-limit';
import Fastify, { type FastifyInstance } from 'fastify';
import { registerAuth } from './auth';
import { blobRoot, DiskBlobStore, S3BlobStore, type BlobStore } from './blobs';
import { SELF_OWNER, type ServerConfig } from './config';
import { openDb, type Db } from './db';
import { entitlementPolicy, Library, OPEN_POLICY } from './library';
import { accountPlugin } from './plugins/account';
import { aiPlugin, type AiPluginOptions } from './plugins/ai';
import { blobPlugin } from './plugins/blobs';
import { libraryPlugin } from './plugins/library';
import { webPlugin } from './plugins/web';
import { Sweeper } from './sweeper';

export interface BuildOptions {
  config: ServerConfig;
  logger?: boolean;
  ai?: Omit<AiPluginOptions, 'config'>;
  /** Tests: a database or blob store to use instead of the configured ones. */
  db?: Db;
  blobs?: BlobStore;
}

/** JSON bodies are small unless a route says otherwise (clean-up maps, notes, segments). */
const BODY_LIMIT = 1024 * 1024;

/** Host names the self-hosted server answers to: IPs, localhost, Tailscale, and READER_ALLOWED_HOSTS. */
export function hostAllowed(host: string, extra: string[]): boolean {
  const h = host.replace(/:\d+$/, '').toLowerCase();
  if (/^(localhost|[\d.]+|\[[\da-f:.]+\]|.+\.ts\.net)$/i.test(h)) return true;
  return extra.some((a) => (a.startsWith('*.') ? h.endsWith(a.slice(1)) : h === a));
}

export async function buildApp(o: BuildOptions): Promise<FastifyInstance> {
  const { config } = o;
  const cloud = config.mode === 'cloud';
  // maxParamLength: the disk store's signed upload tokens are ~250 characters
  const app = Fastify({ logger: o.logger ?? false, bodyLimit: BODY_LIMIT, trustProxy: cloud, routerOptions: { maxParamLength: 1000 } });

  const db = o.db ?? await openDb({ url: config.databaseUrl, pgliteDir: join(config.dataDir, 'pg') });
  const blobs = o.blobs ?? (config.s3 ? new S3BlobStore(config.s3) : new DiskBlobStore(blobRoot(config.dataDir), '/api'));
  const sweeper = new Sweeper(db, blobs, app.log);
  const library = new Library(db, blobs, {
    policy: cloud ? entitlementPolicy(config.freeStorageBytes, config.freeTextBytes) : OPEN_POLICY,
    requireFiles: !cloud,
    onDeletions: () => sweeper.kick(),
  });
  app.addHook('onClose', async () => { await sweeper.stop(); if (!o.db) await db.close(); });

  if (!cloud) {
    await library.ensureUser(SELF_OWNER);
    // no login, so refuse DNS rebinding: a page whose own domain was pointed at this server
    // sends that domain as Host. IP literals, localhost, Tailscale names and READER_ALLOWED_HOSTS are ours.
    app.addHook('onRequest', async (req, reply) => {
      if (!hostAllowed(req.headers.host ?? '', config.allowedHosts)) return reply.code(403).send({ error: 'unknown host (add it to READER_ALLOWED_HOSTS)' });
    });
  } else {
    // the app is on another origin (the CDN); only it may call
    app.addHook('onRequest', async (req, reply) => {
      if (req.headers.origin !== config.appOrigin) return;
      reply.header('Access-Control-Allow-Origin', config.appOrigin).header('Vary', 'Origin');
      if (req.method === 'OPTIONS') {
        return reply.code(204)
          .header('Access-Control-Allow-Methods', 'GET, HEAD, POST, PUT, PATCH, DELETE')
          .header('Access-Control-Allow-Headers', 'Authorization, Content-Type, Content-Encoding, If-Match, Last-Event-ID')
          .header('Access-Control-Max-Age', '86400').send();
      }
    });
  }

  // gzip request bodies (large clean-up maps); the body limit counts the unzipped bytes
  app.addHook('preParsing', async (req, _reply, payload) => {
    if (req.headers['content-encoding'] !== 'gzip') return payload;
    const out = createGunzip();
    let n = 0;
    // fastify compares Content-Length with this, not with the unzipped bytes
    payload.on('data', (c: Buffer) => { n += c.length; (out as { receivedEncodedLength?: number }).receivedEncodedLength = n; });
    payload.pipe(out);
    return out;
  });

  await app.register(async (api) => {
    // anyone may ask, so one check answers everyone for 30 s; a failure is checked again next time
    let health: { at: number; check: Promise<void> } | null = null;
    api.get('/v1/health', async (req, reply) => {
      if (!health || Date.now() - health.at > 30_000) {
        health = { at: Date.now(), check: (async () => { await db.query('SELECT 1'); await blobs.check(); })() };
      }
      const mine = health;
      try {
        await mine.check;
      } catch (e) {
        if (health === mine) health = null;
        req.log.error({ err: e }, 'health check failed');
        // the reason can name hosts: only the owner of a self-hosted server sees it
        return reply.code(503).send({ ok: false, error: cloud ? 'unavailable' : (e as Error).message });
      }
      return { ok: true, mode: config.mode, runner: !cloud && !!(config.runner.url && config.runner.key), voice: !cloud && !!config.voiceUrl };
    });
    await registerAuth(api, config, library);
    if (cloud) {
      await api.register(rateLimit, {
        max: config.rateLimit, timeWindow: '1 minute', hook: 'preHandler',
        // shortcut: counts are per instance; past ~5 instances give it a shared store (redis option)
        keyGenerator: (req) => req.owner || req.ip,
        allowList: (req) => req.url.startsWith('/api/v1/health'),
      });
    }
    if (blobs instanceof DiskBlobStore) await api.register(blobPlugin, { blobs });
    await api.register(libraryPlugin, { library });
    await api.register(accountPlugin, { library, config });
    await api.register(aiPlugin, { config, ...o.ai });
  }, { prefix: '/api' });

  if (!cloud) await app.register(webPlugin, { config });
  return app;
}
