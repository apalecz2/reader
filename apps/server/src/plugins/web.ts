/* Everything the browser loads from this one origin:
 *
 *   /                 the built app (apps/web/dist), with index.html for app routes (/read/…)
 *   /models/          voice model files for the in-browser voice (READER_MODELS_DIR)
 *   /voice-api/       the voice server (READER_VOICE_URL), proxied
 *
 * Every response is cross-origin isolated (COOP/COEP): the in-browser voice needs
 * SharedArrayBuffer for WASM threads. */
import fastifyStatic from '@fastify/static';
import proxy from '@fastify/http-proxy';
import type { FastifyInstance, FastifyPluginAsync } from 'fastify';
import type { ServerConfig } from '../config';

export interface WebPluginOptions { config: ServerConfig }

export const webPlugin: FastifyPluginAsync<WebPluginOptions> = async (app: FastifyInstance, { config }) => {
  app.addHook('onSend', async (_req, reply) => {
    reply.header('Cross-Origin-Opener-Policy', 'same-origin');
    reply.header('Cross-Origin-Embedder-Policy', 'require-corp');
    reply.header('Cross-Origin-Resource-Policy', 'same-origin');
  });

  if (config.voiceUrl) {
    await app.register(proxy, { upstream: config.voiceUrl, prefix: '/voice-api', rewritePrefix: '' });
  } else {
    app.all('/voice-api/*', async (_req, reply) => reply.code(503).send({ status: 'off', error: 'no voice server configured (READER_VOICE_URL)' }));
  }

  if (config.modelsDir) {
    await app.register(fastifyStatic, {
      root: config.modelsDir, prefix: '/models/', decorateReply: false, cacheControl: false,
      // the browser keeps the model in Cache Storage; always check for a new one
      setHeaders: (reply) => { reply.header('Cache-Control', 'no-cache'); },
    });
  }

  if (config.webDir) {
    await app.register(fastifyStatic, {
      root: config.webDir, prefix: '/', wildcard: false,
      setHeaders: (reply, path) => {
        // hashed bundles never change; index.html must always be fresh
        reply.header('Cache-Control', /[\\/]assets[\\/]/.test(path) ? 'public, max-age=31536000, immutable' : 'no-cache');
      },
    });
  }

  app.setNotFoundHandler((req, reply) => {
    const path = req.url.split('?')[0];
    const api = /^\/(api|models|voice-api)(\/|$)/.test(path);
    if (req.method === 'GET' && !api && config.webDir && !/\.[a-z0-9]+$/i.test(path)) {
      return reply.header('Cache-Control', 'no-cache').sendFile('index.html', config.webDir);
    }
    return reply.code(404).send({ error: 'not found' });
  });
};
