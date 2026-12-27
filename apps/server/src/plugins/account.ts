/* The `account` routes (registered under /api), for the signed-in owner:
 *
 *   GET    /v1/me              the account (Me): what it may do, storage used and quota
 *   GET    /v1/settings        settings saved from any device: {settings, updatedAt}, or 404
 *   PUT    /v1/settings        save them (any JSON object, at most 256 KB)
 *   GET    /v1/me/export       everything the account holds, as JSON (files stay in the store)
 *   DELETE /v1/me              delete the account and all its data (cloud only)
 *
 * Granting entitlements has no route: an admin inserts rows into reader.entitlements. */
import { Readable } from 'node:stream';
import type { FastifyPluginAsync } from 'fastify';
import type { ServerConfig } from '../config';
import type { Library } from '../library';

export const accountPlugin: FastifyPluginAsync<{ library: Library; config: ServerConfig }> = async (app, { library: lib, config }) => {
  app.get('/v1/me', async (req) => ({ ...(await lib.me(req.owner)), mode: config.mode }));

  app.get('/v1/settings', async (req, reply) => (await lib.settings(req.owner)) ?? reply.code(404).send({ error: 'no settings saved yet' }));

  app.put('/v1/settings', { bodyLimit: 256 * 1024 }, async (req, reply) => {
    if (!req.body || typeof req.body !== 'object' || Array.isArray(req.body)) return reply.code(400).send({ error: 'expected the settings object' });
    return lib.saveSettings(req.owner, req.body);
  });

  app.get('/v1/me/export', async (req, reply) => {
    reply.header('Content-Disposition', 'attachment; filename="reader-export.json"');
    return reply.type('application/json; charset=utf-8').send(Readable.from(lib.exportAll(req.owner)));
  });

  app.delete('/v1/me', async (req, reply) => {
    if (config.mode !== 'cloud') return reply.code(400).send({ error: 'a self-hosted server has no accounts to delete' });
    await lib.removeAccount(req.owner);
    // the sign-in itself, when the server may (otherwise the next sign-in starts an empty account)
    const sb = config.supabase;
    if (sb?.serviceRoleKey) {
      const r = await fetch(`${sb.url}/auth/v1/admin/users/${req.owner}`, {
        method: 'DELETE', headers: { apikey: sb.serviceRoleKey, Authorization: `Bearer ${sb.serviceRoleKey}` },
      }).catch((e) => e as Error);
      if (r instanceof Error || !r.ok) req.log.warn({ status: r instanceof Error ? r.message : r.status }, 'account deleted, but not its sign-in');
    }
    return reply.code(204).send();
  });
};
