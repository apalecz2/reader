/* The disk blob store's upload route (self-hosted; the cloud uploads straight to R2):
 *
 *   PUT /v1/blobs/:token     the bytes for the key the token names; streamed to disk, with the size
 *                            and SHA-256 the token carries checked on the way (400 if they differ)
 *
 * The token (blobs.ts uploadTarget) is the authorization: signed by this server and short-lived. */
import { Readable } from 'node:stream';
import type { FastifyPluginAsync } from 'fastify';
import { UploadError, type DiskBlobStore } from '../blobs';

export const blobPlugin: FastifyPluginAsync<{ blobs: DiskBlobStore }> = async (app, { blobs }) => {
  // the body as a stream: the store limits and checks it while writing
  app.addContentTypeParser('*', (_req, payload, done) => done(null, payload));

  app.put<{ Params: { token: string } }>('/v1/blobs/:token', async (req, reply) => {
    const t = blobs.openToken(req.params.token);
    if (!t) return reply.code(403).send({ error: 'this upload link is invalid or has expired' });
    try {
      await blobs.receive(t, (req.body as Readable | undefined) ?? Readable.from([])); // no body: an empty file
    } catch (e) {
      if (e instanceof UploadError) return reply.code(400).send({ error: e.message });
      throw e;
    }
    return reply.code(204).send();
  });
};
