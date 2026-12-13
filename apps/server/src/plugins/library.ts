/* The `library` routes (registered under /api):
 *
 *   PUT    /v1/files/:sha256                     a file (raw body; its SHA-256 must match)
 *   HEAD   /v1/files/:sha256                     is it stored?
 *
 *   GET    /v1/documents                         every document, with its clean-ups and recordings
 *   POST   /v1/documents                         add one for an uploaded file (DocumentCreate): 201, or
 *                                                200 with the existing document for that file
 *   GET    /v1/documents/:id                     one document
 *   GET    /v1/documents/:id/file                download its file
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
 *   GET    /v1/companions/:mid/file              an attached file
 *   DELETE /v1/companions/:mid
 *
 *   POST   /v1/documents/:id/recordings          new recording {cleanupId, voice, ks, format}
 *   GET    /v1/recordings/:rid                   details + which segments exist
 *   PUT    /v1/recordings/:rid/meta              save details (SavedMeta JSON)
 *   PUT    /v1/recordings/:rid/seg/:key          one segment (raw body)
 *   GET    /v1/recordings/:rid/seg/:key
 *   POST   /v1/recordings/:rid/prune             {keep: key[]}: delete the rest
 *   DELETE /v1/recordings/:rid */
import { createReadStream } from 'node:fs';
import { stat } from 'node:fs/promises';
import { CleanupCreate, COMPANION_BODY_MAX, CompanionCreate, DocumentCreate, DocumentPatch, RecordingCreate, SEGMENT_KEY } from '@reader/shared';
import type { FastifyInstance, FastifyPluginAsync, FastifyReply } from 'fastify';
import { z } from 'zod';
import { BadRequest, Conflict, Library, NotFound } from '../library';

export interface LibraryPluginOptions { library: Library }

/** Books can be large PDFs. */
const FILE_LIMIT = 512 * 1024 * 1024;

function fail(reply: FastifyReply, e: unknown) {
  if (e instanceof NotFound) return reply.code(404).send({ error: e.message });
  if (e instanceof Conflict) return reply.code(409).send({ error: e.message, current: e.current });
  if (e instanceof BadRequest) return reply.code(400).send({ error: e.message });
  throw e;
}

function parse<T>(schema: z.ZodType<T>, body: unknown, reply: FastifyReply): T | undefined {
  const r = schema.safeParse(body);
  if (r.success) return r.data;
  void reply.code(400).send({ error: `invalid body: ${r.error.issues.slice(0, 3).map((i) => `${i.path.join('.')}: ${i.message}`).join('; ')}` });
  return undefined;
}

type P<T extends string> = { Params: Record<T, string> };

export const libraryPlugin: FastifyPluginAsync<LibraryPluginOptions> = async (app: FastifyInstance, { library: lib }) => {
  // raw bodies: files and segments
  app.addContentTypeParser('application/octet-stream', { parseAs: 'buffer', bodyLimit: FILE_LIMIT }, (_req, body, done) => done(null, body));

  app.put<P<'sha'>>('/v1/files/:sha', { bodyLimit: FILE_LIMIT }, async (req, reply) => {
    if (!Buffer.isBuffer(req.body)) return reply.code(415).send({ error: 'send the file as application/octet-stream' });
    try { await lib.putFile(req.params.sha, req.body); return reply.code(204).send(); } catch (e) { return fail(reply, e); }
  });

  app.head<P<'sha'>>('/v1/files/:sha', async (req, reply) => reply.code(lib.hasFile(req.params.sha) ? 200 : 404).send());

  app.get('/v1/documents', async () => ({ documents: lib.list() }));

  app.post('/v1/documents', async (req, reply) => {
    const m = parse(DocumentCreate, req.body, reply);
    if (!m) return;
    try {
      const { info, created } = lib.createDocument(m);
      return reply.code(created ? 201 : 200).send(info);
    } catch (e) { return fail(reply, e); }
  });

  app.get<P<'id'>>('/v1/documents/:id', async (req, reply) => {
    try { return lib.get(req.params.id); } catch (e) { return fail(reply, e); }
  });

  /** A stored file: it never changes (it is stored by its hash). */
  async function sendFile(reply: FastifyReply, where: () => string) {
    let path: string, size: number;
    try { path = where(); size = (await stat(path)).size; } catch (e) {
      return e instanceof NotFound ? fail(reply, e) : reply.code(404).send({ error: 'no such file' });
    }
    return reply.header('Content-Type', 'application/octet-stream').header('Content-Length', size)
      .header('Cache-Control', 'private, max-age=31536000, immutable').send(createReadStream(path));
  }

  app.get<P<'id'>>('/v1/documents/:id/file', (req, reply) => sendFile(reply, () => lib.documentFile(req.params.id)));

  app.patch<P<'id'>>('/v1/documents/:id', async (req, reply) => {
    const p = parse(DocumentPatch, req.body, reply);
    if (!p) return;
    try { return lib.patch(req.params.id, p); } catch (e) { return fail(reply, e); }
  });

  app.delete<P<'id'>>('/v1/documents/:id', async (req, reply) => {
    try { await lib.remove(req.params.id); return reply.code(204).send(); } catch (e) { return fail(reply, e); }
  });

  /* clean-ups */
  app.post<P<'id'>>('/v1/documents/:id/cleanups', async (req, reply) => {
    const c = parse(CleanupCreate, req.body, reply);
    if (!c) return;
    try { return reply.code(201).send(lib.createCleanup(req.params.id, c)); } catch (e) { return fail(reply, e); }
  });

  app.get<P<'cid'>>('/v1/cleanups/:cid', async (req, reply) => {
    try { return lib.getCleanup(req.params.cid); } catch (e) { return fail(reply, e); }
  });

  app.put<P<'cid'>>('/v1/cleanups/:cid', async (req, reply) => {
    const rev = parseInt(String(req.headers['if-match'] ?? '').replace(/"/g, ''), 10);
    if (!Number.isInteger(rev)) return reply.code(428).send({ error: 'send If-Match: <rev> of the clean-up you changed' });
    if (!req.body || typeof req.body !== 'object') return reply.code(400).send({ error: 'expected the marks (SkipMapJSON)' });
    try { return lib.saveCleanup(req.params.cid, rev, req.body); } catch (e) { return fail(reply, e); }
  });

  app.patch<P<'cid'>>('/v1/cleanups/:cid', async (req, reply) => {
    const b = parse(z.object({ name: z.string().min(1).max(200) }), req.body, reply);
    if (!b) return;
    try { return lib.renameCleanup(req.params.cid, b.name); } catch (e) { return fail(reply, e); }
  });

  app.delete<P<'cid'>>('/v1/cleanups/:cid', async (req, reply) => {
    try { await lib.removeCleanup(req.params.cid); return reply.code(204).send(); } catch (e) { return fail(reply, e); }
  });

  /* companions */
  app.post<P<'id'>>('/v1/documents/:id/companions', { bodyLimit: COMPANION_BODY_MAX * 4 }, async (req, reply) => {
    const c = parse(CompanionCreate, req.body, reply);
    if (!c) return;
    try { return reply.code(201).send(lib.createCompanion(req.params.id, c)); } catch (e) { return fail(reply, e); }
  });

  app.get<P<'mid'>>('/v1/companions/:mid', async (req, reply) => {
    try { return lib.getCompanion(req.params.mid); } catch (e) { return fail(reply, e); }
  });

  app.put<P<'mid'>>('/v1/companions/:mid', { bodyLimit: COMPANION_BODY_MAX * 4 }, async (req, reply) => {
    const rev = parseInt(String(req.headers['if-match'] ?? '').replace(/"/g, ''), 10);
    if (!Number.isInteger(rev)) return reply.code(428).send({ error: 'send If-Match: <rev> of the text you changed' });
    const b = parse(z.object({ body: z.string().max(COMPANION_BODY_MAX) }), req.body, reply);
    if (!b) return;
    try { return lib.saveCompanion(req.params.mid, rev, b.body); } catch (e) { return fail(reply, e); }
  });

  app.patch<P<'mid'>>('/v1/companions/:mid', async (req, reply) => {
    const b = parse(z.object({ title: z.string().min(1).max(200) }), req.body, reply);
    if (!b) return;
    try { return lib.renameCompanion(req.params.mid, b.title); } catch (e) { return fail(reply, e); }
  });

  app.get<P<'mid'>>('/v1/companions/:mid/file', (req, reply) => sendFile(reply, () => lib.companionFile(req.params.mid)));

  app.delete<P<'mid'>>('/v1/companions/:mid', async (req, reply) => {
    try { await lib.removeCompanion(req.params.mid); return reply.code(204).send(); } catch (e) { return fail(reply, e); }
  });

  /* recordings */
  app.post<P<'id'>>('/v1/documents/:id/recordings', async (req, reply) => {
    const c = parse(RecordingCreate, req.body, reply);
    if (!c) return;
    try {
      const { info, created } = lib.createRecording(req.params.id, c);
      return reply.code(created ? 201 : 200).send(info);
    } catch (e) { return fail(reply, e); }
  });

  app.get<P<'rid'>>('/v1/recordings/:rid', async (req, reply) => {
    try { return lib.recordingIndex(req.params.rid); } catch (e) { return fail(reply, e); }
  });

  app.put<P<'rid'>>('/v1/recordings/:rid/meta', async (req, reply) => {
    if (!req.body || typeof req.body !== 'object') return reply.code(400).send({ error: 'expected the recording’s details' });
    try { return lib.saveRecordingMeta(req.params.rid, req.body); } catch (e) { return fail(reply, e); }
  });

  app.put<P<'rid' | 'key'>>('/v1/recordings/:rid/seg/:key', async (req, reply) => {
    if (!SEGMENT_KEY.test(req.params.key)) return reply.code(400).send({ error: 'bad segment key' });
    if (!Buffer.isBuffer(req.body)) return reply.code(415).send({ error: 'send the segment as application/octet-stream' });
    try { await lib.putSegment(req.params.rid, req.params.key, req.body); return reply.code(204).send(); } catch (e) { return fail(reply, e); }
  });

  app.get<P<'rid' | 'key'>>('/v1/recordings/:rid/seg/:key', async (req, reply) => {
    if (!SEGMENT_KEY.test(req.params.key)) return reply.code(400).send({ error: 'bad segment key' });
    try {
      const data = await lib.getSegment(req.params.rid, req.params.key);
      return reply.header('Content-Type', 'application/octet-stream').header('Cache-Control', 'no-cache').send(data);
    } catch (e) { return fail(reply, e); }
  });

  app.post<P<'rid'>>('/v1/recordings/:rid/prune', async (req, reply) => {
    const b = parse(z.object({ keep: z.array(z.string()).max(1_000_000) }), req.body, reply);
    if (!b) return;
    try { return { removed: await lib.pruneRecording(req.params.rid, b.keep) }; } catch (e) { return fail(reply, e); }
  });

  app.delete<P<'rid'>>('/v1/recordings/:rid', async (req, reply) => {
    try { await lib.removeRecording(req.params.rid); return reply.code(204).send(); } catch (e) { return fail(reply, e); }
  });
};
