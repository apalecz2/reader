/* Processors driven by a scripted model (port of skip_marker/tests/test_core.py and
 * test_spoken.py's model tests), plus the provider adapters' pure parts. */
import { describe, expect, it } from 'vitest';
import golden from './fixtures/golden.json';
import {
  AnthropicAPI, Doc, DirectTransport, DIRECT_PROFILES, JsonProcessor, ModelError, OpenAICompat, Proposal, readSSE, Reviewer,
  RunContext, rules, ToolProcessor, Voting, windows, type ChatModel, type ChatOptions, type DocJSON, type Message, type Reply,
} from '../src';
import { claudeArgs, claudePrompt, parseClaudeOutput } from '../src/node';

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

describe('ToolProcessor', () => {
  it('validates every call and finishes', async () => {
    const doc = synth();
    const cap = find(doc, 'Figure 2');
    const first = (messages: Message[]) => {
      const ids = messages[1].content.split(/\s+/).filter((x) => /^#\d+$/.test(x)).map((x) => +x.slice(1));
      if (!ids.includes(cap.id)) return R({ toolCalls: [{ id: 'd', name: 'done', args: {} }] });
      return R({ toolCalls: [
        { id: '1', name: 'mark_skip', args: { from: cap.id, category: 'caption', reason: 'caption' } },
        { id: '2', name: 'mark_skip', args: { from: cap.id, category: 'nonsense', reason: 'x' } },
        { id: '3', name: 'search', args: { pattern: '(unclosed' } },
        { id: '4', name: 'view_blocks', args: { from: cap.id } },
      ] });
    };
    const steps: Step[] = [];
    for (let i = 0; i < 30; i++) steps.push(first, R({ toolCalls: [{ id: '5', name: 'done', args: {} }] }));
    const model = new Scripted(steps);
    const events: any[] = [];
    const props = await new ToolProcessor(model, { windowChars: 3000 }).propose(doc, { categories: ALL }, new RunContext((e) => events.push(e)), []);
    expect(props.map((p) => [p.category, p.firstBlock])).toEqual([['caption', cap.id]]);
    const tool = model.sent.flat().filter((m) => m.role === 'tool');
    expect(tool.some((m) => m.content.includes('not enabled'))).toBe(true);
    expect(tool.some((m) => m.content.includes('bad arguments'))).toBe(true);
    expect(events.some((e) => e.type === 'proposals' && e.marks.length)).toBe(true);
  });

  it('nudges once when the model only talks', async () => {
    const steps: Step[] = [];
    for (let i = 0; i < 40; i++) steps.push(R({ text: 'Looks fine.' }));
    const model = new Scripted(steps);
    await new ToolProcessor(model, { windowChars: 10 ** 6 }).propose(synth(), { categories: ALL }, new RunContext(), []);
    expect(model.sent[1][model.sent[1].length - 1].content).toContain('Use the tools');
    expect(model.sent.length).toBe(2);
  });

  it('refuses models without tools', () => {
    expect(() => new ToolProcessor(new Scripted([], false))).toThrow();
  });

  it('reword calls are validated', async () => {
    const doc = spokenDoc();
    const model = new Scripted([
      R({ toolCalls: [
        { id: '1', name: 'reword', args: { block: 2, words: [0, 1], say: 'Book 4, 13', category: 'numbering', reason: 'r' } },
        { id: '2', name: 'reword', args: { block: 2, words: [0, 1], say: 'Book four by Epictetus', category: 'numbering', reason: 'r' } },
        { id: '3', name: 'mark_skip', args: { from: 2, category: 'numbering', reason: 'r' } },
      ] }),
      R({ toolCalls: [{ id: '4', name: 'done', args: {} }] }),
    ]);
    const props = await new ToolProcessor(model, { windowChars: 10 ** 6 }).propose(doc, { categories: CATS }, new RunContext(), []);
    expect(props.map((p) => p.say)).toEqual(['Book 4, 13']);
    const results = model.sent[1].filter((m) => m.role === 'tool').map((m) => m.content);
    expect(results[1]).toContain('Epictetus');
    expect(results[2]).toContain('call reword');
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

describe('providers', () => {
  it('Anthropic: tool results go in one user message', () => {
    const out = AnthropicAPI.convert([
      { role: 'user', content: 'go' },
      { role: 'assistant', content: '', tool_calls: [{ id: 'a', name: 'mark_skip', args: { from: 1 } }, { id: 'b', name: 'done', args: {} }] },
      { role: 'tool', tool_call_id: 'a', content: 'ok' },
      { role: 'tool', tool_call_id: 'b', content: 'Error: x', is_error: true },
      { role: 'user', content: 'next' },
    ]);
    expect(out.map((m) => m.role)).toEqual(['user', 'assistant', 'user']);
    const blocks = out[2].content as any[];
    expect(blocks.map((b) => b.type)).toEqual(['tool_result', 'tool_result', 'text']);
    expect(blocks[1].is_error).toBe(true);
    expect((out[1].content as any[])[0].type).toBe('tool_use');
  });

  it('OpenAI-compatible: wire format, tool calls, usage', async () => {
    let sent: any;
    const fake = (async (_url: string, init: RequestInit) => {
      sent = JSON.parse(init.body as string);
      return new Response(JSON.stringify({
        choices: [{ message: { content: '', tool_calls: [{ id: 't1', function: { name: 'mark_skip', arguments: '{"from": 3' } }] } }],
        usage: { prompt_tokens: 1000, completion_tokens: 10 },
      }), { status: 200 });
    }) as unknown as typeof fetch;
    const m = new OpenAICompat({ model: 'm', baseUrl: 'http://x/v1', priceIn: 1, priceOut: 2, fetch: fake });
    const r = await m.chat([{ role: 'system', content: 's' }, { role: 'user', content: 'u' }], { tools: [{ name: 'done', description: 'd', parameters: {} }] });
    expect(sent.tools[0].function.name).toBe('done');
    expect(r.toolCalls[0].badJson).toBe('{"from": 3');
    expect(r.usage.cost_usd).toBeCloseTo((1000 + 20) / 1e6);
  });

  it('OpenAI-compatible: 401 is fatal', async () => {
    const fake = (async () => new Response('bad key', { status: 401 })) as unknown as typeof fetch;
    const m = new OpenAICompat({ model: 'm', baseUrl: 'http://x/v1', fetch: fake });
    await expect(m.chat([{ role: 'user', content: 'u' }])).rejects.toMatchObject({ fatal: true });
  });

  it('claude -p: command line, prompt and output', () => {
    const args = claudeArgs({ model: 'haiku' }, 'sys', { type: 'object' });
    expect(args.slice(0, 5)).toEqual(['-p', '--output-format', 'json', '--tools', '']);
    expect(args).toContain('--no-session-persistence');
    expect(args[args.indexOf('--system-prompt') + 1]).toBe('sys');
    expect(claudePrompt([{ role: 'system', content: 's' }, { role: 'user', content: 'hi' }])).toBe('hi');
    expect(claudePrompt([{ role: 'user', content: 'a' }, { role: 'assistant', content: 'b' }])).toBe('<user>\na\n</user>\n\n<assistant>\nb\n</assistant>');
    const r = parseClaudeOutput(JSON.stringify({ result: 'x', structured_output: { marks: [] }, usage: { input_tokens: 5, cache_read_input_tokens: 10, output_tokens: 3 }, total_cost_usd: 0.01 }), '', 0, true);
    expect(r.data).toEqual({ marks: [] });
    expect(r.usage).toEqual({ input_tokens: 15, output_tokens: 3, cost_usd: 0.01 });
    expect(() => parseClaudeOutput('not json', 'boom', 1, false)).toThrow('boom');
    expect(() => parseClaudeOutput(JSON.stringify({ is_error: true, result: 'limit' }), '', 1, false)).toThrow('limit');
  });
});

describe('transports', () => {
  it('direct transport runs skip-clean with rules only', async () => {
    const t = new DirectTransport({ profile: (id) => DIRECT_PROFILES.find((p) => p.id === id) });
    const events: any[] = [];
    const res = await t.runTask<any>('skip-clean', { doc: G.docs.synthetic, prefs: { categories: ALL } }, { onEvent: (e) => events.push(e) });
    expect(res.marks.length).toBeGreaterThan(5);
    expect(res.fingerprint).toBe('synthetic-v1');
    expect(events.some((e) => e.type === 'proposals')).toBe(true);
  });

  it('direct transport without a key fails clearly', async () => {
    const t = new DirectTransport({ profile: (id) => DIRECT_PROFILES.find((p) => p.id === id), browser: true });
    await expect(t.runTask('skip-clean', { doc: G.docs.synthetic, prefs: { categories: ALL }, profile: 'anthropic-haiku' }))
      .rejects.toThrow('needs a anthropic API key');
  });

  it('SSE parser', async () => {
    const body = new Response('id: 1\ndata: {"a":1}\n\n: ping\n\nid: 2\nevent: x\ndata: {"b":\ndata: 2}\n\n').body!;
    const got = [];
    for await (const m of readSSE(body)) got.push(m);
    expect(got).toEqual([{ id: '1', data: '{"a":1}' }, { id: '2', event: 'x', data: '{"b":\n2}' }]);
  });
});
