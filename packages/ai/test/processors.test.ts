/* Processors driven by a scripted model (port of skip_marker/tests/test_core.py and
 * test_spoken.py's model tests), plus the provider adapters' pure parts. */
import { describe, expect, it } from 'vitest';
import golden from './fixtures/golden.json';
import {
  ClaudeRunner, Doc, DirectTransport, JsonProcessor, ModelError, Proposal, readSSE, retry, retryAfterSeconds, Reviewer,
  RunContext, rules, runnerInput, ServerTransport, Voting, windows, type ChatModel, type ChatOptions, type DocJSON, type Message, type Reply,
} from '../src';
import { readiness, SERVER_PROFILES } from '../src/server';

const ALL = ['header_footer', 'page_number', 'url', 'footnote_marker', 'footnote_body', 'caption', 'toc', 'front_matter'];
const CATS = ['glued_marker', 'numbering', 'abbreviation', 'url'];
const G = golden as any;
const synth = () => Doc.fromJSON(G.docs.synthetic as DocJSON);
const spokenDoc = () => Doc.fromJSON(G.docs.spoken as DocJSON);
const find = (doc: Doc, text: string) => doc.blocks.find((b) => b.text.includes(text))!;

type Step = Reply | Error | ((m: Message[]) => Reply);
const R = (o: Partial<Reply>): Reply => ({ text: '', toolCalls: [], usage: {}, ...o });
const J = (data: unknown): Reply => R({ text: JSON.stringify(data) });

/** A fake ChatModel that replays canned replies and records what it was sent. */
class Scripted implements ChatModel {
  readonly name = 'fake';
  readonly supportsSchema = true;
  sent: Message[][] = [];
  constructor(private replies: Step[], readonly supportsTools = true) {}
  async chat(messages: Message[], opts: ChatOptions = {}): Promise<Reply> {
    this.sent.push(messages.map((m) => ({ ...m })));
    let r = this.replies.length ? this.replies.shift()! : R({ toolCalls: [{ id: 'x', name: 'done', args: {} }] });
    if (typeof r === 'function') r = r(messages);
    if (r instanceof Error) throw r;
    if (opts.jsonSchema && r.data === undefined) r = { ...r, data: JSON.parse(r.text) };
    return r;
  }
}

describe('JsonProcessor', () => {
  it('resolves marks, drops invalid ones and repairs them', async () => {
    const doc = synth();
    const cap = find(doc, 'Figure 2'), foot = find(doc, 'rebuilt twice');
    const model = new Scripted([
      J({ marks: [{ from: cap.id, to: cap.id, category: 'caption', reason: 'figure caption', confidence: 0.9 },
        { from: 4242, to: 4242, category: 'footnote_body', reason: 'bad id', confidence: 0.5 }] }),
      J({ marks: [{ from: foot.id, to: foot.id, category: 'footnote_body', reason: 'footnote', confidence: 0.8 }] }),
    ]);
    const props = await new JsonProcessor(model).propose(doc, { categories: ALL }, new RunContext(), []);
    expect(new Set(props.map((p) => p.category))).toEqual(new Set(['caption', 'footnote_body']));
    expect(model.sent[1][model.sent[1].length - 1].content).toContain('does not exist');
  });

  it('shows known marks as covered', async () => {
    const doc = synth();
    const known = rules.run(doc, { categories: ['page_number'] });
    const model = new Scripted([R({ text: '{"marks": []}' })]);
    await new JsonProcessor(model).propose(doc, { categories: ALL }, new RunContext(), known);
    expect(model.sent[0][1].content).toContain('⟨skip:page_number⟩');
  });

  it('windows cover every block', () => {
    const doc = synth();
    const wins = windows(doc, 2000);
    expect(wins.length).toBeGreaterThan(1);
    expect(new Set(wins.flat().map((b) => b.id))).toEqual(new Set(doc.byId.keys()));
  });

  it('asks again after a reply that is not JSON', async () => {
    const doc = synth();
    const model = new Scripted([new ModelError('reply was not valid JSON'), R({ text: '{"marks": []}' })]);
    await new JsonProcessor(model).propose(doc, { categories: ALL }, new RunContext(), []);
    expect(model.sent[1][model.sent[1].length - 1].content).toContain('not valid JSON');
  });

  it('fatal errors propagate', async () => {
    await expect(new JsonProcessor(new Scripted([new ModelError('401', true)])).propose(synth(), { categories: ALL }, new RunContext(), []))
      .rejects.toThrow('401');
  });

  it('rewording, with the guard', async () => {
    const doc = spokenDoc();
    const model = new Scripted([J({ marks: [{ from: 2, to: 2, words: [0, 1], category: 'numbering', say: 'Book 4, discourse 13', reason: 'chapter label', confidence: 0.9 }] }),
      R({ text: '{"marks": []}' })]);
    const props = await new JsonProcessor(model).propose(doc, { categories: CATS }, new RunContext(), []);
    expect(props.map((p) => p.say)).toEqual(['Book 4, discourse 13']);
    expect(model.sent[0][0].content).toContain('reword: give say');
  });
});

describe('Reviewer and Voting', () => {
  it('reviewer sets verdicts', async () => {
    const doc = synth();
    const cap = find(doc, 'Figure 2');
    const p = new Proposal(cap.w0, cap.w1, 'caption', 'c', 'fake', 0.8, cap.id, cap.id);
    const model = new Scripted([() => J({ reviews: [{ id: p.id, verdict: 'disagree', note: 'n' }] })]);
    await new Reviewer(model).review(doc, { categories: ALL }, [p], new RunContext());
    expect(p.review?.verdict).toBe('disagree');
    expect(model.sent[0][1].content).toContain('⟦Figure 2');
  });

  it('voting keeps the majority', async () => {
    const doc = synth();
    const a = find(doc, 'Figure 2'), b = find(doc, 'rebuilt twice');
    const reply = (...xs: [typeof a, string][]) => J({ marks: xs.map(([x, c]) => ({ from: x.id, to: x.id, category: c, reason: 'r', confidence: 1 })) });
    const model = new Scripted([reply([a, 'caption'], [b, 'footnote_body']), reply([a, 'caption']), reply([a, 'caption'])]);
    const props = await new Voting(new JsonProcessor(model, { repair: false }), 3).propose(doc, { categories: ALL }, new RunContext(), []);
    expect(props.map((p) => p.category)).toEqual(['caption']);
    expect(props[0].reason).toContain('(3/3 votes)');
  });

  it('cancellation stops a run', async () => {
    const ctl = new AbortController();
    ctl.abort();
    await expect(new JsonProcessor(new Scripted([])).propose(synth(), { categories: ALL }, new RunContext(undefined, ctl.signal), []))
      .rejects.toThrow('cancelled');
  });
});

describe('claude-runner', () => {
  type Call = { url: string; init: RequestInit; body: any };
  const fakeFetch = (responses: (Response | (() => Response))[], calls: Call[] = []) => (async (url: string, init: RequestInit) => {
    calls.push({ url, init, body: JSON.parse(init.body as string) });
    const r = responses.shift()!;
    return typeof r === 'function' ? r() : r;
  }) as unknown as typeof fetch;
  const ok = (o: object) => new Response(JSON.stringify({ job_id: 'j', status: 'ok', ...o }), { status: 200 });
  const runner = (f: typeof fetch) => new ClaudeRunner({ url: 'http://runner:8000/', key: 'k', profile: 'reader-clean', model: 'haiku', metadata: { jobId: 'x' }, fetch: f });

  it('sends the profile, prompt, input and schema; reads structured output and usage', async () => {
    const calls: Call[] = [];
    const m = runner(fakeFetch([ok({ result: 'x', structured: { marks: [] }, usage: { input_tokens: 5, cache_read_input_tokens: 10, output_tokens: 3 }, cost_usd: 0.01 })], calls));
    const r = await m.chat([{ role: 'system', content: 'sys' }, { role: 'user', content: 'blocks' }], { jsonSchema: { type: 'object' } });
    expect(calls[0].url).toBe('http://runner:8000/v1/run');
    expect((calls[0].init.headers as Record<string, string>)['X-Runner-Key']).toBe('k');
    expect(calls[0].body).toMatchObject({ profile: 'reader-clean', prompt: 'sys', input: 'blocks', model: 'haiku', json_schema: { type: 'object' }, metadata: { app: 'reader', jobId: 'x' } });
    expect(r.data).toEqual({ marks: [] });
    expect(r.usage).toEqual({ input_tokens: 15, output_tokens: 3, cost_usd: 0.01 });
    expect(m.name).toBe('claude-runner:haiku');
  });

  it('role-tags a conversation', () => {
    expect(runnerInput([{ role: 'system', content: 's' }, { role: 'user', content: 'hi' }])).toBe('hi');
    expect(runnerInput([{ role: 'user', content: 'a' }, { role: 'assistant', content: 'b' }])).toBe('<user>\na\n</user>\n\n<assistant>\nb\n</assistant>');
  });

  it('a rejected key is fatal; a busy runner is retried', async () => {
    await expect(runner(fakeFetch([new Response('{"detail":"bad key"}', { status: 401 })])).chat([{ role: 'user', content: 'u' }]))
      .rejects.toMatchObject({ fatal: true });
    const calls: Call[] = [];
    const r = await runner(fakeFetch([new Response('', { status: 503 }), ok({ result: 'fine' })], calls)).chat([{ role: 'user', content: 'u' }]);
    expect(r.text).toBe('fine');
    expect(calls.length).toBe(2);
  }, 30_000);

  it('429 honours Retry-After; a long wait is reported instead', async () => {
    const short = await runner(fakeFetch([new Response('', { status: 429, headers: { 'Retry-After': '0' } }), ok({ result: '{"marks":[]}' })]))
      .chat([{ role: 'user', content: 'u' }], { jsonSchema: {} });
    expect(short.data).toEqual({ marks: [] });
    await expect(runner(fakeFetch([new Response('', { status: 429, headers: { 'Retry-After': '7200' } })])).chat([{ role: 'user', content: 'u' }]))
      .rejects.toMatchObject({ fatal: true, message: expect.stringContaining('120 min') });
    expect(retryAfterSeconds('30')).toBe(30);
    expect(retryAfterSeconds(new Date(Date.now() + 60_000).toUTCString())).toBeGreaterThan(50);
    expect(retryAfterSeconds(null)).toBeUndefined();
  });

  it('retry waits as long as the service asks', async () => {
    let n = 0;
    const t = Date.now();
    await retry(async () => { if (n++ === 0) throw new ModelError('busy', false, 0); return 1; });
    expect(Date.now() - t).toBeLessThan(500);
  });

  it('readiness needs the runner configured and healthy', () => {
    const p = SERVER_PROFILES[0];
    expect(readiness(p, {}).ready).toBe(false);
    expect(readiness(p, { url: 'u', key: 'k' }).ready).toBe(true);
    expect(readiness(p, { url: 'u', key: 'k' }, { ok: false, status: 'down' })).toMatchObject({ ready: false, status: 'down' });
  });
});

describe('transports', () => {
  it('direct transport runs skip-clean with rules only', async () => {
    const t = new DirectTransport({ profile: (id) => SERVER_PROFILES.find((p) => p.id === id) });
    const events: any[] = [];
    const res = await t.runTask<any>('skip-clean', { doc: G.docs.synthetic, prefs: { categories: ALL } }, { onEvent: (e) => events.push(e) });
    expect(res.marks.length).toBeGreaterThan(5);
    expect(res.fingerprint).toBe('synthetic-v1');
    expect(events.some((e) => e.type === 'proposals')).toBe(true);
  });

  it('an AI run without claude-runner configured fails clearly', async () => {
    const t = new DirectTransport({ profile: (id) => SERVER_PROFILES.find((p) => p.id === id) });
    await expect(t.runTask('skip-clean', { doc: G.docs.synthetic, prefs: { categories: ALL }, profile: 'runner-haiku' }))
      .rejects.toThrow('CLAUDE_RUNNER_URL');
  });

  it('server transport calls the API under its base', async () => {
    const urls: string[] = [];
    const f = (async (url: string) => { urls.push(url); return new Response(JSON.stringify({ profiles: [] }), { status: 200 }); }) as unknown as typeof fetch;
    await new ServerTransport({ base: '/api/', fetch: f }).profiles();
    expect(urls).toEqual(['/api/v1/ai/profiles']);
  });

  it('follows a long job through many dropped streams, resuming from the last event', async () => {
    const lastIds: (string | null)[] = [];
    let n = 0;
    const f = (async (url: string, init?: RequestInit) => {
      if (url.endsWith('/v1/jobs')) return new Response(JSON.stringify({ id: 'j' }), { status: 201 });
      lastIds.push(new Headers(init?.headers).get('Last-Event-ID'));
      n++;
      // 25 streams that each carry one event and then drop, then the end
      const ev = n <= 25 ? { type: 'log', message: `m${n}` } : { type: 'done', result: 'ok' };
      return new Response(`id: ${n}\ndata: ${JSON.stringify(ev)}\n\n`);
    }) as typeof fetch;
    const seen: unknown[] = [];
    const out = await new ServerTransport({ base: '/api', fetch: f }).runTask('skip-clean', {}, { onEvent: (e) => seen.push(e) });
    expect(out).toBe('ok');
    expect(seen).toHaveLength(25);
    expect(lastIds.slice(0, 3)).toEqual([null, '1', '2']);
  });

  it('SSE parser', async () => {
    const body = new Response('id: 1\ndata: {"a":1}\n\n: ping\n\nid: 2\nevent: x\ndata: {"b":\ndata: 2}\n\n').body!;
    const got = [];
    for await (const m of readSSE(body)) got.push(m);
    expect(got).toEqual([{ id: '1', data: '{"a":1}' }, { id: '2', event: 'x', data: '{"b":\n2}' }]);
  });
});

describe('summarize task', () => {
  it('asks the profile’s model once with the text, and returns its trimmed reply', async () => {
    const { registerProvider, summarize } = await import('../src');
    const model = new Scripted([R({ text: '  # Gist\n- a point \n', usage: { input_tokens: 10, output_tokens: 4 } })]);
    registerProvider('fake', () => model);
    const env = { profile: (id: string) => (id === 'p' ? { id: 'p', label: 'P', type: 'fake' as never } : undefined) };
    const r = await summarize.run({ title: 'Ch 1', text: 'Once upon a time.', profile: 'p' }, new RunContext(), env);
    expect(r.text).toBe('# Gist\n- a point');
    expect(r.usage).toMatchObject({ calls: 1, input_tokens: 10 });
    expect(model.sent).toHaveLength(1);
    expect(model.sent[0][1].content).toContain('Once upon a time.');
    await expect(summarize.run({ title: '', text: 'x', profile: 'nope' }, new RunContext(), env)).rejects.toThrow(/unknown AI profile/);
  });
});
