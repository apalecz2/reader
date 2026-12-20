/* Who is asking: sets req.owner on every /api request.
 *
 *   self   the one owner (SELF_OWNER); no login, the network decides who gets in
 *   cloud  a Supabase access token (Authorization: Bearer <jwt>), checked here against the
 *          project's public keys (fetched once, then cached) or, for older projects, the shared
 *          secret. No call to Supabase per request.
 *
 * Unauthenticated routes: the health check and the disk store's signed upload links. */
import type { FastifyInstance, FastifyRequest } from 'fastify';
import { createRemoteJWKSet, jwtVerify, type JWTVerifyGetKey } from 'jose';
import { SELF_OWNER, type ServerConfig } from './config';
import type { Library } from './library';

declare module 'fastify' {
  interface FastifyRequest { owner: string }
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const OPEN = /^\/api\/v1\/(health|blobs\/[^/]+)$/;

export async function registerAuth(app: FastifyInstance, config: ServerConfig, library: Library) {
  app.decorateRequest('owner', '');
  if (config.mode === 'self') {
    await library.ensureUser(SELF_OWNER);
    app.addHook('onRequest', async (req) => { req.owner = SELF_OWNER; });
    return;
  }

  const sb = config.supabase!;
  const issuer = `${sb.url}/auth/v1`;
  const key: JWTVerifyGetKey | Uint8Array = sb.jwtSecret
    ? new TextEncoder().encode(sb.jwtSecret)
    : createRemoteJWKSet(new URL(`${issuer}/.well-known/jwks.json`));

  const verify = async (req: FastifyRequest): Promise<string | null> => {
    const h = req.headers.authorization;
    if (!h?.startsWith('Bearer ')) return null;
    try {
      const { payload } = await jwtVerify(h.slice(7), key as any, { issuer, audience: 'authenticated' });
      return typeof payload.sub === 'string' && UUID.test(payload.sub) ? payload.sub.toLowerCase() : null;
    } catch { return null; }
  };

  app.addHook('onRequest', async (req, reply) => {
    if (req.method === 'OPTIONS' || OPEN.test(req.url.split('?')[0])) return;
    const owner = await verify(req);
    if (!owner) return reply.code(401).send({ error: 'sign in again' });
    req.owner = owner;
    await library.ensureUser(owner);
    // the user's id, hashed by the log pipeline if needed; never their email
    req.log = req.log.child({ user: owner.slice(0, 8) });
  });
}
