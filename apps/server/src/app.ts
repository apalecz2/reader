/* The reader server: the library (documents, clean-ups, recordings), AI jobs through
 * claude-runner, and the app itself, all on one origin. No login: it is meant to be
 * reachable only on your Tailscale network (README, "Home server"). */
import Fastify, { type FastifyInstance } from 'fastify';
import type { ServerConfig } from './config';
import { Library } from './library';
import { aiPlugin, type AiPluginOptions } from './plugins/ai';
import { libraryPlugin } from './plugins/library';
import { webPlugin } from './plugins/web';

export interface BuildOptions {
  config: ServerConfig;
  logger?: boolean;
  ai?: Omit<AiPluginOptions, 'config'>;
}

export async function buildApp(o: BuildOptions): Promise<FastifyInstance> {
  const { config } = o;
  // blocks and clean-ups for a long book are a few MB of JSON
  const app = Fastify({ logger: o.logger ?? false, bodyLimit: 64 * 1024 * 1024 });
  const library = new Library(config.dataDir);
  app.addHook('onClose', async () => library.close());
  // no login, so refuse DNS rebinding: a page whose own domain was pointed at this server
  // sends that domain as Host. IP literals, localhost and Tailscale names are ours.
  app.addHook('onRequest', async (req, reply) => {
    const host = (req.headers.host ?? '').replace(/:\d+$/, '');
    if (!/^(localhost|[\d.]+|\[[\da-f:.]+\]|.+\.ts\.net)$/i.test(host)) return reply.code(403).send({ error: 'unknown host' });
  });

  await app.register(async (api) => {
    api.get('/v1/health', async () => ({ ok: true, runner: !!(config.runner.url && config.runner.key), voice: !!config.voiceUrl }));
    await api.register(libraryPlugin, { library });
    await api.register(aiPlugin, { config, ...o.ai });
  }, { prefix: '/api' });

  await app.register(webPlugin, { config });
  return app;
}
