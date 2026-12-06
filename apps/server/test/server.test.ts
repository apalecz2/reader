/* The server end to end: auth, profiles, jobs over SSE through packages/ai's
 * ServerTransport, cancellation, the claude -p queue, and ClaudeCli against a fake
 * `claude` binary (spawn, stdin, JSON output, kill on cancel). */
import { chmodSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { Cancelled, registerProvider, RunContext, ServerError, ServerTransport, sleep, type ChatModel, type Message } from '@reader/ai';
import { ClaudeCli } from '@reader/ai/node';
import type { AIProfile } from '@reader/shared';
import golden from '../../../packages/ai/test/fixtures/golden.json';
import { buildApp } from '../src/app';
import { loadConfig } from '../src/config';

const DOC = (golden as any).docs.synthetic;
const CATS = ['header_footer', 'page_number', 'url', 'caption'];

// A fake "claude -p" model: slow enough to queue and cancel, returns one caption mark.
let running = 0, maxRunning = 0;
registerProvider('claude-cli', (p) => ({
  name: `claude-cli:${p.model}`, supportsTools: false, supportsSchema: true,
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
  { id: 'cli', label: 'fake claude', type: 'claude-cli', model: 'haiku', strategy: 'json', transport: 'server' },
  { id: 'slow', label: 'slow claude', type: 'claude-cli', model: 'slow', strategy: 'json', transport: 'server' },
  { id: 'nokey', label: 'needs key', type: 'anthropic', model: 'claude-haiku-5-5', strategy: 'json', transport: 'server', keyRef: 'anthropic' },
];

let base = '';
let close: () => Promise<void>;

beforeAll(async () => {
  const config = { ...loadConfig({ READER_OWNER_TOKEN: 'secret', READER_JOB_CONCURRENCY: '4' }), port: 0 };
  const app = await buildApp({ config, ai: { profiles: PROFILES, ready: (p) => ({ ...p, ready: p.id !== 'nokey', status: p.id === 'nokey' ? 'set ANTHROPIC_API_KEY on the server' : 'ready' }) } });
  await app.listen({ host: '127.0.0.1', port: 0 });
  const addr = app.server.address() as { port: number };
  base = `http://127.0.0.1:${addr.port}`;
  close = () => app.close();
});
afterAll(() => close());

const transport = (token = 'secret') => new ServerTransport({ base, token });

describe('server', () => {
  it('requires the owner token', async () => {
    expect((await fetch(`${base}/v1/health`)).status).toBe(200);
    await expect(transport('wrong').profiles()).rejects.toMatchObject({ status: 401 });
  });

  it('refuses to listen publicly without a token', () => {
    expect(() => loadConfig({ READER_HOST: '0.0.0.0' })).toThrow('READER_OWNER_TOKEN');
  });

  it('lists profiles with readiness', async () => {
    const ps = await transport().profiles();
    expect(ps.map((p) => [p.id, p.ready])).toEqual([['cli', true], ['slow', true], ['nokey', false]]);
  });

  it('runs a skip-clean job and streams progress', async () => {
    const events: any[] = [];
    const res = await transport().runTask<any>('skip-clean', { doc: DOC, prefs: { categories: CATS }, profile: 'cli' }, { onEvent: (e) => events.push(e) });
    expect(res.marks.some((m: any) => m.category === 'caption' && m.source.includes('claude-cli'))).toBe(true);
    expect(res.marks.some((m: any) => m.source === 'rule')).toBe(true);
    expect(res.usage.calls).toBe(1);
    expect(events.map((e) => e.type)).toEqual(expect.arrayContaining(['state', 'log', 'proposals', 'progress', 'usage']));
  });

  it('rejects bad input and unready profiles', async () => {
    await expect(transport().runTask('skip-clean', { doc: { kind: 'pdf' } })).rejects.toThrow('invalid input');
    await expect(transport().runTask('skip-clean', { doc: DOC, prefs: {}, profile: 'nokey' })).rejects.toThrow('ANTHROPIC_API_KEY');
    await expect(transport().runTask('skip-clean', { doc: DOC, prefs: {}, profile: 'nope' })).rejects.toThrow('unknown AI profile');
    await expect(transport().runTask('summarize', {})).rejects.toThrow('not available');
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

  it('runs one claude -p at a time', async () => {
    maxRunning = 0;
    await Promise.all([1, 2, 3].map(() => transport().runTask('skip-clean', { doc: DOC, prefs: { categories: CATS }, profile: 'cli' })));
    expect(maxRunning).toBe(1);
  });

  it('replays events after Last-Event-ID', async () => {
    const r = await fetch(`${base}/v1/jobs`, { method: 'POST', headers: { Authorization: 'Bearer secret', 'Content-Type': 'application/json' },
      body: JSON.stringify({ task: 'skip-clean', input: { doc: DOC, prefs: { categories: CATS } } }) });
    const { id } = await r.json();
    await sleep(200);
    const all = await (await fetch(`${base}/v1/jobs/${id}/events`, { headers: { Authorization: 'Bearer secret' } })).text();
    const rest = await (await fetch(`${base}/v1/jobs/${id}/events`, { headers: { Authorization: 'Bearer secret', 'Last-Event-ID': '2' } })).text();
    const ids = (s: string) => [...s.matchAll(/^id: (\d+)$/gm)].map((m) => +m[1]);
    expect(ids(all)[0]).toBe(1);
    expect(ids(rest)[0]).toBe(3);
    expect(all).toContain('"type":"done"');
    const info = await (await fetch(`${base}/v1/jobs/${id}`, { headers: { Authorization: 'Bearer secret' } })).json();
    expect(info.state).toBe('done');
  });

  it('a missing server is a clear error', async () => {
    await expect(new ServerTransport({ base: 'http://127.0.0.1:9' }).profiles()).rejects.toBeInstanceOf(Error);
    expect(ServerError).toBeDefined();
  });
});

describe('ClaudeCli (fake binary)', () => {
  const dir = mkdtempSync(join(tmpdir(), 'fake-claude-'));
  const bin = join(dir, 'claude');
  writeFileSync(bin, `#!/usr/bin/env node
let input = '';
process.stdin.on('data', (d) => input += d).on('end', () => {
  const args = process.argv.slice(2);
  if (input.includes('SLOW')) { setTimeout(() => {}, 60000); return; }
  const schema = args.includes('--json-schema');
  process.stdout.write(JSON.stringify({ result: 'echo:' + input, structured_output: schema ? { marks: [], cwd: process.cwd(), sys: args[args.indexOf('--system-prompt') + 1] } : undefined,
    usage: { input_tokens: 3, output_tokens: 1 }, total_cost_usd: 0.001 }));
});
`);
  chmodSync(bin, 0o755);

  it('sends the prompt on stdin and reads JSON output, in an empty temp dir', async () => {
    const m = new ClaudeCli({ binary: bin, model: 'haiku' });
    const r = await m.chat([{ role: 'system', content: 'SYS' }, { role: 'user', content: 'hello' }], { jsonSchema: { type: 'object' } });
    expect(r.text).toBe('echo:hello');
    expect((r.data as any).sys).toBe('SYS');
    expect((r.data as any).cwd).toContain('reader-claude-');
    expect(r.usage.cost_usd).toBe(0.001);
  });

  it('kills the process on cancel', async () => {
    const ctl = new AbortController();
    const m = new ClaudeCli({ binary: bin });
    setTimeout(() => ctl.abort(), 200);
    const t = Date.now();
    await expect(m.chat([{ role: 'user', content: 'SLOW' }], { ctx: new RunContext(undefined, ctl.signal) })).rejects.toBeInstanceOf(Cancelled);
    expect(Date.now() - t).toBeLessThan(3000);
  });

  it('a missing binary is fatal', async () => {
    await expect(new ClaudeCli({ binary: join(dir, 'nope') }).chat([{ role: 'user', content: 'x' }])).rejects.toMatchObject({ fatal: true });
  });
});
