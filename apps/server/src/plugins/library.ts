/* The `library` routes (registered under /api), all for the signed-in owner (req.owner):
 *
 *   POST   /v1/files/:sha256/upload              {size} → where to send the file (FileUploadTarget;
 *                                                null when it is already stored), then:
 *   POST   /v1/files/:sha256/commit              record the uploaded file (204)
 *   HEAD   /v1/files/:sha256                     is it stored (for this owner)?
 *
 *   GET    /v1/documents                         every document, with its clean-ups and recordings
 *   POST   /v1/documents                         add one (DocumentCreate): 201, or 200 with the
 *                                                existing document for that file. Self-hosted the
 *                                                file must be stored first; in the cloud it may stay on the devices
 *   GET    /v1/documents/:id                     one document
 *   GET    /v1/documents/:id/file                its file (a redirect to the blob store, or the bytes)
 *   PATCH  /v1/documents/:id                     reading state (DocumentPatch)
 *   DELETE /v1/documents/:id                     with its clean-ups and recordings
 *
 *   POST   /v1/documents/:id/cleanups            new clean-up {name, origin?, from?}
 *   GET    /v1/cleanups/:cid                     with its marks
 *   PUT    /v1/cleanups/:cid                     save marks; If-Match: <rev> (409 if it moved on)
 *   PATCH  /v1/cleanups/:cid                     rename {name}
 *   DELETE /v1/cleanups/:cid                     with the recordings made from it
 *
 *   POST   /v1/documents/:id/companions          new companion (CompanionCreate): summary, note, or file
 *                                                (upload the file first)
 *   GET    /v1/companions/:mid                   with its body
 *   PUT    /v1/companions/:mid                   save the body {body}; If-Match: <rev> (409 if it moved on)
 *   PATCH  /v1/companions/:mid                   rename {title}
 *   GET    /v1/companions/:mid/file              an attached file (redirect or bytes)
 *   DELETE /v1/companions/:mid
 *
 *   POST   /v1/documents/:id/recordings          new recording {cleanupId, voice, ks, format}
 *   GET    /v1/recordings/:rid                   details + which segments exist
 *   PUT    /v1/recordings/:rid/meta              save details (SavedMeta JSON)
 *   PUT    /v1/recordings/:rid/seg/:key          one segment (raw body, at most 4 MB)
 *   GET    /v1/recordings/:rid/seg/:key          (redirect or bytes)
 *   POST   /v1/recordings/:rid/prune             {keep: key[]}: delete the rest
 *   DELETE /v1/recordings/:rid
 *
 * 404 for anything that isn't the owner's; 403 for what the account may not do; 413 over quota. */
import { CleanupCreate, COMPANION_BODY_MAX, CompanionCreate, DocumentCreate, DocumentPatch, FileUploadRequest, RecordingCreate, SEGMENT_KEY } from '@reader/shared';
import type { FastifyInstance, FastifyPluginAsync, FastifyReply } from 'fastify';
import { z } from 'zod';
import type { BlobRead } from '../blobs';
import { BadRequest, Conflict, Forbidden, Library, NotFound, OverQuota } from '../library';

export interface LibraryPluginOptions { library: Library }

/** A segment is a sentence or a few of Opus (tens of KB), or of PCM (up to ~1 MB). */
const SEGMENT_LIMIT = 4 * 1024 * 1024;
/** A long book's marks are a few MB of JSON. */
const CLEANUP_LIMIT = 32 * 1024 * 1024;
/** A document's details: the cover (≤ 400 KB as a data URL) and the table of contents. */
const DOCUMENT_LIMIT = 2 * 1024 * 1024;

export function fail(reply: FastifyReply, e: unknown) {
  if (e instanceof NotFound) return reply.code(404).send({ error: e.message });
  if (e instanceof Conflict) return reply.code(409).send({ error: e.message, current: e.current });
  if (e instanceof BadRequest) return reply.code(400).send({ error: e.message });
  if (e instanceof Forbidden) return reply.code(403).send({ error: e.message });
  if (e instanceof OverQuota) return reply.code(413).send({ error: e.message });
  throw e;
}

export function parse<T>(schema: z.ZodType<T>, body: unknown, reply: FastifyReply): T | undefined {
  const r = schema.safeParse(body);
  if (r.success) return r.data;
  void reply.code(400).send({ error: `invalid body: ${r.error.issues.slice(0, 3).map((i) => `${i.path.join('.')}: ${i.message}`).join('; ')}` });
  return undefined;
}

type P<T extends string> = { Params: Record<T, string> };

/** Send a stored object: a redirect to the blob store, or the bytes. */
function sendBlob(reply: FastifyReply, r: BlobRead, immutable: boolean) {
  if ('redirect' in r) return reply.header('Cache-Control', 'no-store').redirect(r.redirect, 302);
  return reply.header('Content-Type', 'application/octet-stream').header('Content-Length', r.size)
    .header('Cache-Control', immutable ? 'private, max-age=31536000, immutable' : 'no-cache').send(r.stream);
}

const ifMatch = (h: unknown) => parseInt(String(h ?? '').replace(/"/g, ''), 10);

export const libraryPlugin: FastifyPluginAsync<LibraryPluginOptions> = async (app: FastifyInstance, { library: lib }) => {
  // raw bodies: segments
  app.addContentTypeParser('application/octet-stream', { parseAs: 'buffer', bodyLimit: SEGMENT_LIMIT }, (_req, body, done) => done(null, body));

  /* files */
  app.post<P<'sha'>>('/v1/files/:sha/upload', async (req, reply) => {
    const b = parse(FileUploadRequest, req.body, reply);
    if (!b) return;
    try { return reply.send(await lib.fileUploadTarget(req.owner, req.params.sha, b.size)); } catch (e) { return fail(reply, e); }
  });

  app.post<P<'sha'>>('/v1/files/:sha/commit', async (req, reply) => {
    try { await lib.commitFile(req.owner, req.params.sha); return reply.code(204).send(); } catch (e) { return fail(reply, e); }
  });

  app.head<P<'sha'>>('/v1/files/:sha', async (req, reply) => reply.code(await lib.hasFile(req.owner, req.params.sha) ? 200 : 404).send());

  /* documents */
  app.get('/v1/documents', async (req) => ({ documents: await lib.list(req.owner) }));

  app.post('/v1/documents', { bodyLimit: DOCUMENT_LIMIT }, async (req, reply) => {
    const m = parse(DocumentCreate, req.body, reply);
    if (!m) return;
    try {
      const { info, created } = await lib.createDocument(req.owner, m);
      return reply.code(created ? 201 : 200).send(info);
    } catch (e) { return fail(reply, e); }
  });

  app.get<P<'id'>>('/v1/documents/:id', async (req, reply) => {
    try { return await lib.get(req.owner, req.params.id); } catch (e) { return fail(reply, e); }
  });

  app.get<P<'id'>>('/v1/documents/:id/file', async (req, reply) => {
    try { return sendBlob(reply, await lib.documentFile(req.owner, req.params.id), true); } catch (e) { return fail(reply, e); }
  });

  app.patch<P<'id'>>('/v1/documents/:id', async (req, reply) => {
    const p = parse(DocumentPatch, req.body, reply);
    if (!p) return;
    try { return await lib.patch(req.owner, req.params.id, p); } catch (e) { return fail(reply, e); }
  });

  app.delete<P<'id'>>('/v1/documents/:id', async (req, reply) => {
    try { await lib.remove(req.owner, req.params.id); return reply.code(204).send(); } catch (e) { return fail(reply, e); }
  });

  /* clean-ups */
  app.post<P<'id'>>('/v1/documents/:id/cleanups', async (req, reply) => {
    const c = parse(CleanupCreate, req.body, reply);
    if (!c) return;
    try { return reply.code(201).send(await lib.createCleanup(req.owner, req.params.id, c)); } catch (e) { return fail(reply, e); }
  });

  app.get<P<'cid'>>('/v1/cleanups/:cid', async (req, reply) => {
    try { return await lib.getCleanup(req.owner, req.params.cid); } catch (e) { return fail(reply, e); }
  });

  app.put<P<'cid'>>('/v1/cleanups/:cid', { bodyLimit: CLEANUP_LIMIT }, async (req, reply) => {
    const rev = ifMatch(req.headers['if-match']);
    if (!Number.isInteger(rev)) return reply.code(428).send({ error: 'send If-Match: <rev> of the clean-up you changed' });
    if (!req.body || typeof req.body !== 'object') return reply.code(400).send({ error: 'expected the marks (SkipMapJSON)' });
    try { return await lib.saveCleanup(req.owner, req.params.cid, rev, req.body); } catch (e) { return fail(reply, e); }
  });

  app.patch<P<'cid'>>('/v1/cleanups/:cid', async (req, reply) => {
    const b = parse(z.object({ name: z.string().min(1).max(200) }), req.body, reply);
    if (!b) return;
    try { return await lib.renameCleanup(req.owner, req.params.cid, b.name); } catch (e) { return fail(reply, e); }
  });

  app.delete<P<'cid'>>('/v1/cleanups/:cid', async (req, reply) => {
    try { await lib.removeCleanup(req.owner, req.params.cid); return reply.code(204).send(); } catch (e) { return fail(reply, e); }
  });

  /* companions */
  app.post<P<'id'>>('/v1/documents/:id/companions', { bodyLimit: COMPANION_BODY_MAX * 4 }, async (req, reply) => {
    const c = parse(CompanionCreate, req.body, reply);
    if (!c) return;
    try { return reply.code(201).send(await lib.createCompanion(req.owner, req.params.id, c)); } catch (e) { return fail(reply, e); }
  });

  app.get<P<'mid'>>('/v1/companions/:mid', async (req, reply) => {
    try { return await lib.getCompanion(req.owner, req.params.mid); } catch (e) { return fail(reply, e); }
  });

  app.put<P<'mid'>>('/v1/companions/:mid', { bodyLimit: COMPANION_BODY_MAX * 4 }, async (req, reply) => {
    const rev = ifMatch(req.headers['if-match']);
    if (!Number.isInteger(rev)) return reply.code(428).send({ error: 'send If-Match: <rev> of the text you changed' });
    const b = parse(z.object({ body: z.string().max(COMPANION_BODY_MAX) }), req.body, reply);
    if (!b) return;
    try { return await lib.saveCompanion(req.owner, req.params.mid, rev, b.body); } catch (e) { return fail(reply, e); }
  });

  app.patch<P<'mid'>>('/v1/companions/:mid', async (req, reply) => {
    const b = parse(z.object({ title: z.string().min(1).max(200) }), req.body, reply);
    if (!b) return;
    try { return await lib.renameCompanion(req.owner, req.params.mid, b.title); } catch (e) { return fail(reply, e); }
  });

  app.get<P<'mid'>>('/v1/companions/:mid/file', async (req, reply) => {
    try { return sendBlob(reply, await lib.companionFile(req.owner, req.params.mid), true); } catch (e) { return fail(reply, e); }
  });

  app.delete<P<'mid'>>('/v1/companions/:mid', async (req, reply) => {
    try { await lib.removeCompanion(req.owner, req.params.mid); return reply.code(204).send(); } catch (e) { return fail(reply, e); }
  });

  /* recordings */
  app.post<P<'id'>>('/v1/documents/:id/recordings', async (req, reply) => {
    const c = parse(RecordingCreate, req.body, reply);
    if (!c) return;
    try {
      const { info, created } = await lib.createRecording(req.owner, req.params.id, c);
      return reply.code(created ? 201 : 200).send(info);
    } catch (e) { return fail(reply, e); }
  });

  app.get<P<'rid'>>('/v1/recordings/:rid', async (req, reply) => {
    try { return await lib.recordingIndex(req.owner, req.params.rid); } catch (e) { return fail(reply, e); }
  });

  app.put<P<'rid'>>('/v1/recordings/:rid/meta', async (req, reply) => {
    if (!req.body || typeof req.body !== 'object') return reply.code(400).send({ error: 'expected the recording’s details' });
    try { return await lib.saveRecordingMeta(req.owner, req.params.rid, req.body); } catch (e) { return fail(reply, e); }
  });

  app.put<P<'rid' | 'key'>>('/v1/recordings/:rid/seg/:key', { bodyLimit: SEGMENT_LIMIT }, async (req, reply) => {
    if (!SEGMENT_KEY.test(req.params.key)) return reply.code(400).send({ error: 'bad segment key' });
    if (!Buffer.isBuffer(req.body)) return reply.code(415).send({ error: 'send the segment as application/octet-stream' });
    try { await lib.putSegment(req.owner, req.params.rid, req.params.key, req.body); return reply.code(204).send(); } catch (e) { return fail(reply, e); }
  });

  app.get<P<'rid' | 'key'>>('/v1/recordings/:rid/seg/:key', async (req, reply) => {
    if (!SEGMENT_KEY.test(req.params.key)) return reply.code(400).send({ error: 'bad segment key' });
    try { return sendBlob(reply, await lib.segment(req.owner, req.params.rid, req.params.key), false); } catch (e) { return fail(reply, e); }
  });

  app.post<P<'rid'>>('/v1/recordings/:rid/prune', { bodyLimit: 16 * 1024 * 1024 }, async (req, reply) => {
    const b = parse(z.object({ keep: z.array(z.string()).max(1_000_000) }), req.body, reply);
    if (!b) return;
    try { return { removed: await lib.pruneRecording(req.owner, req.params.rid, b.keep) }; } catch (e) { return fail(reply, e); }
  });

  app.delete<P<'rid'>>('/v1/recordings/:rid', async (req, reply) => {
    try { await lib.removeRecording(req.owner, req.params.rid); return reply.code(204).send(); } catch (e) { return fail(reply, e); }
  });
};
