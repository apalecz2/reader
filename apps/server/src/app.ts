/* The reader server: Fastify with one plugin per module. Phase 3 has `ai` (jobs,
 * claude -p, server-held keys) behind a single owner token; accounts replace the token
 * in Phase 6 without changing the job API. */
import { timingSafeEqual } from 'node:crypto';
import Fastify, { type FastifyInstance } from 'fastify';
import type { ServerConfig } from './config';
import { aiPlugin, type AiPluginOptions } from './plugins/ai';

export interface BuildOptions {
  config: ServerConfig;
  logger?: boolean;
  ai?: Omit<AiPluginOptions, 'config'>;
}

function tokenOk(header: string | undefined, token: string): boolean {
  const m = /^Bearer\s+(.+)$/i.exec(header ?? '');
  if (!m) return false;
  const a = Buffer.from(m[1]), b = Buffer.from(token);
  return a.length === b.length && timingSafeEqual(a, b);
}

export async function buildApp(o: BuildOptions): Promise<FastifyInstance> {
  const { config } = o;
  // blocks for a long book are a few MB of JSON
  const app = Fastify({ logger: o.logger ?? false, bodyLimit: 64 * 1024 * 1024 });

  // CORS for an app served from another origin (the dev and preview servers proxy instead)
  app.addHook('onRequest', async (req, reply) => {
    const origin = req.headers.origin;
    if (origin && (config.allowOrigins.includes('*') || config.allowOrigins.includes(origin))) {
      reply.header('Access-Control-Allow-Origin', origin);
      reply.header('Vary', 'Origin');
      reply.header('Access-Control-Allow-Headers', 'Authorization, Content-Type, Last-Event-ID');
      reply.header('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
      if (req.method === 'OPTIONS') return reply.code(204).send();
    }
  });

  app.addHook('onRequest', async (req, reply) => {
    if (req.method === 'OPTIONS' || req.url === '/v1/health') return;
    if (config.token && !tokenOk(req.headers.authorization, config.token)) return reply.code(401).send({ error: 'unauthorized' });
  });

  app.get('/v1/health', async () => ({ ok: true, modules: config.modules, auth: !!config.token }));

  if (config.modules.includes('ai')) await app.register(aiPlugin, { config, ...o.ai });
  return app;
}
