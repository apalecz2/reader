/* The server's AI jobs end to end: profiles, jobs over SSE through packages/ai's
 * ServerTransport, cancellation, one job at a time, replay, and the real claude-runner
 * provider against a fake runner (fetch). */
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { Cancelled, ClaudeRunner, registerProvider, ServerError, ServerTransport, sleep, type ChatModel, type Message } from '@reader/ai';
import type { AIProfile } from '@reader/shared';
import golden from '../../../packages/ai/test/fixtures/golden.json';
import { buildApp } from '../src/app';
import { loadConfig } from '../src/config';

const DOC = (golden as any).docs.synthetic;
const CATS = ['header_footer', 'page_number', 'url', 'caption'];

// A fake runner model: slow enough to queue and cancel, returns one caption mark. Profiles
// with model 'real' use the real provider against a fake fetch instead.
let running = 0, maxRunning = 0;
const runnerCalls: any[] = [];
const fakeRunnerFetch = (async (url: string, init?: RequestInit) => {
  if (url.endsWith('/healthz')) return new Response(JSON.stringify({ status: 'ok' }), { status: 200 });
  const body = JSON.parse(init!.body as string);
  runnerCalls.push({ url, key: (init!.headers as Record<string, string>)['X-Runner-Key'], body });
  return new Response(JSON.stringify({ job_id: 'r1', status: 'ok', result: '', structured: { marks: [] }, usage: { input_tokens: 9, output_tokens: 1 }, cost_usd: 0 }), { status: 200 });
}) as unknown as typeof fetch;
registerProvider('claude-runner', (p, env) => p.model === 'real'
  ? new ClaudeRunner({ url: env.runner!.url, key: env.runner!.key, profile: p.runnerProfile!, metadata: env.metadata, fetch: env.fetch })
  : ({
  name: `claude-runner:${p.model}`, supportsTools: false, supportsSchema: true,
  async chat(_m: Message[], o = {}) {
    running++; maxRunning = Math.max(maxRunning, running);
    try {
      await sleep(p.model === 'slow' ? 5000 : 150, o.ctx?.signal);
      const cap = DOC.blocks.find((b: any) => b.text.includes('Figure 2'));
      return { text: '', toolCalls: [], usage: { input_tokens: 100, output_tokens: 10 },
        data: { marks: [{ from: cap.id, to: cap.id, category: 'caption', reason: 'caption', confidence: 0.9 }] } };
    } finally { running--; }
  },
}) as ChatModel);

const PROFILES: AIProfile[] = [
  { id: 'cli', label: 'fake claude', type: 'claude-runner', model: 'haiku' },
  { id: 'slow', label: 'slow claude', type: 'claude-runner', model: 'slow' },
  { id: 'real', label: 'real provider', type: 'claude-runner', model: 'real', runnerProfile: 'reader-clean' },
  { id: 'off', label: 'not ready', type: 'claude-runner', model: 'x' },
];

let base = '';
let close: () => Promise<void>;

beforeAll(async () => {
  const config = { ...loadConfig({ READER_DATA_DIR: mkdtempSync(join(tmpdir(), 'reader-ai-')), CLAUDE_RUNNER_URL: 'http://runner:8000', CLAUDE_RUNNER_KEY: 'rk' }), port: 0, jobAbandonMs: 300 };
  const app = await buildApp({ config, ai: { profiles: PROFILES, fetch: fakeRunnerFetch,
    ready: (p) => ({ ...p, ready: p.id !== 'off', status: p.id === 'off' ? 'claude-runner is unreachable' : 'ready' }) } });
  await app.listen({ host: '127.0.0.1', port: 0 });
  const addr = app.server.address() as { port: number };
  base = `http://127.0.0.1:${addr.port}/api`;
  close = () => app.close();
});
afterAll(() => close());

const transport = () => new ServerTransport({ base });

describe('server AI jobs', () => {
  it('reports health under /api', async () => {
    expect(await (await fetch(`${base}/v1/health`)).json()).toMatchObject({ ok: true, runner: true });
  });

  it('lists profiles with readiness', async () => {
    const ps = await transport().profiles();
    expect(ps.map((p) => [p.id, p.ready])).toEqual([['cli', true], ['slow', true], ['real', true], ['off', false]]);
  });

  it('calls claude-runner with the reader key, profile, schema and job id', async () => {
    runnerCalls.length = 0;
    await transport().runTask('skip-clean', { doc: DOC, prefs: { categories: CATS }, profile: 'real' });
    expect(runnerCalls).toHaveLength(1);
    expect(runnerCalls[0].url).toBe('http://runner:8000/v1/run');
    expect(runnerCalls[0].key).toBe('rk');
    expect(runnerCalls[0].body.profile).toBe('reader-clean');
    expect(runnerCalls[0].body.json_schema).toBeTruthy();
    expect(runnerCalls[0].body.metadata).toMatchObject({ app: 'reader', job: expect.any(String) });
  });

  it('takes a long text (over the default 1 MB body limit)', async () => {
    const r = await fetch(`${base}/v1/jobs`, { method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ task: 'summarize', input: { title: 'Long', text: 'word '.repeat(300_000), profile: 'cli' } }) });
    expect(r.status).toBe(201);
    await fetch(`${base}/v1/jobs/${(await r.json()).id}/cancel`, { method: 'POST' });
  });

  it('runs a skip-clean job and streams progress', async () => {
    const events: any[] = [];
    const res = await transport().runTask<any>('skip-clean', { doc: DOC, prefs: { categories: CATS }, profile: 'cli' }, { onEvent: (e) => events.push(e) });
    expect(res.marks.some((m: any) => m.category === 'caption' && m.source.includes('claude-runner'))).toBe(true);
    expect(res.marks.some((m: any) => m.source === 'rule')).toBe(true);
    expect(res.usage.calls).toBe(1);
    expect(events.map((e) => e.type)).toEqual(expect.arrayContaining(['state', 'log', 'proposals', 'progress', 'usage']));
  });

  it('rejects bad input and unready profiles', async () => {
    await expect(transport().runTask('skip-clean', { doc: { kind: 'pdf' } })).rejects.toThrow('invalid input');
    await expect(transport().runTask('skip-clean', { doc: DOC, prefs: {}, profile: 'off' })).rejects.toThrow('unreachable');
    await expect(transport().runTask('skip-clean', { doc: DOC, prefs: {}, profile: 'nope' })).rejects.toThrow('unknown AI profile');
    await expect(transport().runTask('summarize', {})).rejects.toThrow('invalid input');
  });

  it('cancels a running job', async () => {
    const ctl = new AbortController();
    const p = transport().runTask('skip-clean', { doc: DOC, prefs: { categories: CATS }, profile: 'slow' }, {
      signal: ctl.signal, onEvent: (e) => { if (e.type === 'state' && e.state === 'running') setTimeout(() => ctl.abort(), 100); },
    });
    await expect(p).rejects.toBeInstanceOf(Cancelled);
    await sleep(100);
    expect(running).toBe(0);
  });

  it('cancels a job nobody follows any more (the tab was closed)', async () => {
    const r = await fetch(`${base}/v1/jobs`, { method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ task: 'skip-clean', input: { doc: DOC, prefs: { categories: CATS }, profile: 'slow' } }) });
    const { id } = await r.json();
    const ctl = new AbortController();
    const res = await fetch(`${base}/v1/jobs/${id}/events`, { signal: ctl.signal });
    await res.body!.getReader().read();
    ctl.abort();
    await sleep(600);
    expect((await (await fetch(`${base}/v1/jobs/${id}`)).json()).state).toBe('cancelled');
  });

  it('runs one job at a time by default', async () => {
    maxRunning = 0;
    await Promise.all([1, 2, 3].map(() => transport().runTask('skip-clean', { doc: DOC, prefs: { categories: CATS }, profile: 'cli' })));
    expect(maxRunning).toBe(1);
  });

  it('replays events after Last-Event-ID', async () => {
    const r = await fetch(`${base}/v1/jobs`, { method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ task: 'skip-clean', input: { doc: DOC, prefs: { categories: CATS } } }) });
    const { id } = await r.json();
    await sleep(200);
    const all = await (await fetch(`${base}/v1/jobs/${id}/events`)).text();
    const rest = await (await fetch(`${base}/v1/jobs/${id}/events`, { headers: { 'Last-Event-ID': '2' } })).text();
    const ids = (s: string) => [...s.matchAll(/^id: (\d+)$/gm)].map((m) => +m[1]);
    expect(ids(all)[0]).toBe(1);
    expect(ids(rest)[0]).toBe(3);
    expect(all).toContain('"type":"done"');
    const info = await (await fetch(`${base}/v1/jobs/${id}`)).json();
    expect(info.state).toBe('done');
  });

  it('a missing server is a clear error', async () => {
    await expect(new ServerTransport({ base: 'http://127.0.0.1:9' }).profiles()).rejects.toBeInstanceOf(Error);
    expect(ServerError).toBeDefined();
  });
});
