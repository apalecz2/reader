/* The `ai` routes (registered under /api): AI profiles, and AI tasks as jobs.
 *
 *   GET  /v1/ai/profiles          profiles this server can run, with readiness
 *   POST /v1/jobs                 {task, input} → {id}
 *   GET  /v1/jobs/:id             state (+ result when done)
 *   GET  /v1/jobs/:id/events      SSE: every event from the start (or after Last-Event-ID)
 *   POST /v1/jobs/:id/cancel      stop it
 *
 * The pipeline is packages/ai's; model calls go to claude-runner (config.runner). Jobs belong to
 * whoever started them. In the cloud there are no jobs (they live in this process, and the cloud
 * keeps nothing between requests) and no profiles: AI there is the copy-paste flow. A hosted
 * provider (the planned Gemini demo, docs/cloud-plan.md P4) adds its profiles in `current` and
 * runs within one request instead of as a job. */
import { readFileSync } from 'node:fs';
import { getTask, RunContext } from '@reader/ai';
import { readiness, runnerHealth, SERVER_PROFILES } from '@reader/ai/server';
import { AIProfile, JobCreate } from '@reader/shared';
import type { FastifyInstance, FastifyPluginAsync } from 'fastify';
import { z } from 'zod';
import type { ServerConfig } from '../config';
import { JobManager } from '../jobs';

export interface AiPluginOptions {
  config: ServerConfig;
  /** Profiles to offer (tests); default: READER_PROFILES file or SERVER_PROFILES. */
  profiles?: AIProfile[];
  /** Readiness override (tests). */
  ready?: (p: AIProfile) => AIProfile;
  /** fetch for claude-runner (tests). */
  fetch?: typeof fetch;
}

function loadProfiles(o: AiPluginOptions): AIProfile[] {
  if (o.profiles) return o.profiles;
  if (o.config.profilesFile) {
    const raw = JSON.parse(readFileSync(o.config.profilesFile, 'utf8'));
    const list = Array.isArray(raw) ? raw : Object.entries(raw).map(([id, p]) => ({ id, label: id, ...(p as object) }));
    return z.array(AIProfile).parse(list);
  }
  return SERVER_PROFILES;
}

export const aiPlugin: FastifyPluginAsync<AiPluginOptions> = async (app: FastifyInstance, o) => {
  if (o.config.mode === 'cloud') {
    app.get('/v1/ai/profiles', async () => ({ profiles: [] }));
    return;
  }
  const runner = o.config.runner;
  const profiles = loadProfiles(o);
  const jobs = new JobManager(o.config.jobConcurrency, o.config.jobTtlMs, o.config.jobAbandonMs);
  app.addHook('onClose', async () => jobs.close());

  // readiness (runner configured and healthy), re-checked at most once a minute
  let checked: { at: number; list: AIProfile[] } | null = null;
  const current = async (): Promise<AIProfile[]> => {
    if (!checked || Date.now() - checked.at > 60_000) {
      let check = o.ready;
      if (!check) {
        const health = runner.url && runner.key ? await runnerHealth(runner.url, o.fetch) : undefined;
        check = (p: AIProfile) => readiness(p, runner, health);
      }
      checked = { at: Date.now(), list: profiles.map(check) };
    }
    return checked.list;
  };

  app.get('/v1/ai/profiles', async () => ({ profiles: await current() }));

  // a whole book: summarize takes 4,000,000 characters, up to 3 bytes each
  app.post('/v1/jobs', { bodyLimit: 16 * 1024 * 1024 }, async (req, reply) => {
    const body = JobCreate.safeParse(req.body);
    if (!body.success) return reply.code(400).send({ error: 'expected {task, input}' });
    const task = getTask(body.data.task);
    if (!task) return reply.code(400).send({ error: `task '${body.data.task}' is not available on this server` });
    const input = task.input.safeParse(body.data.input);
    if (!input.success) return reply.code(400).send({ error: `invalid input: ${input.error.issues.slice(0, 3).map((i) => `${i.path.join('.')}: ${i.message}`).join('; ')}` });

    const list = await current();
    const named = ['profile', 'reviewer'].map((k) => (input.data as Record<string, unknown>)[k]).filter((v): v is string => typeof v === 'string');
    for (const id of named) {
      const p = list.find((x) => x.id === id);
      if (!p) return reply.code(400).send({ error: `unknown AI profile '${id}'` });
      if (p.ready === false) return reply.code(409).send({ error: `${p.label}: ${p.status}` });
    }
    const job = jobs.start(task.id, req.owner, {
      run: (j, signal) => task.run(input.data, new RunContext((e) => j.emit(e), signal), {
        runner: runner.url && runner.key ? { url: runner.url, key: runner.key } : undefined,
        metadata: { job: j.id }, fetch: o.fetch, profile: (id) => list.find((x) => x.id === id),
      }),
    });
    req.log.info({ job: job.id, task: task.id, profiles: named }, 'job started');
    return reply.code(201).send({ id: job.id });
  });

  app.get<{ Params: { id: string } }>('/v1/jobs/:id', async (req, reply) => {
    const job = jobs.get(req.params.id, req.owner);
    return job ? job.info() : reply.code(404).send({ error: 'no such job' });
  });

  app.post<{ Params: { id: string } }>('/v1/jobs/:id/cancel', async (req, reply) => {
    const job = jobs.get(req.params.id, req.owner);
    if (!job) return reply.code(404).send({ error: 'no such job' });
    return { cancelled: jobs.cancel(job.id), state: job.state };
  });

  app.get<{ Params: { id: string } }>('/v1/jobs/:id/events', (req, reply) => {
    const job = jobs.get(req.params.id, req.owner);
    if (!job) { void reply.code(404).send({ error: 'no such job' }); return; }
    const after = parseInt(String(req.headers['last-event-id'] ?? '0'), 10) || 0;
    reply.hijack();
    const res = reply.raw;
    res.writeHead(200, {
      ...(reply.getHeaders() as Record<string, string>),
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-cache, no-transform',
      Connection: 'keep-alive',
      'X-Accel-Buffering': 'no',
    });
    let closed = false;
    const end = () => {
      if (closed) return;
      closed = true;
      unsub();
      clearInterval(ping);
      jobs.left(job);
      res.end();
    };
    const unsub = job.subscribe(after, (e) => {
      if (closed) return;
      res.write(`id: ${e.id}\ndata: ${JSON.stringify(e.event)}\n\n`);
      if (['done', 'error', 'cancelled'].includes(e.event.type)) setImmediate(end);
    });
    const ping = setInterval(() => { if (!closed) res.write(': ping\n\n'); }, 15_000);
    req.raw.on('close', end);
  });
};
