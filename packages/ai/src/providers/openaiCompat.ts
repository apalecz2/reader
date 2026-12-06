/* One adapter for every OpenAI-compatible chat endpoint: Gemini, OpenAI, OpenRouter,
 * Ollama, LM Studio, llama.cpp, vLLM. Port of skip_marker/ai/models/openai_compat.py. */
import { ModelError, parseJsonLoose, retry, type ChatModel, type ChatOptions, type Message, type Reply, type ToolCall } from '../base';

export interface OpenAICompatOptions {
  model: string;
  baseUrl: string;
  apiKey?: string;
  tools?: boolean;
  schema?: boolean;
  timeoutMs?: number;
  maxTokens?: number;
  /** USD per 1M tokens, for estimates only. */
  priceIn?: number;
  priceOut?: number;
  extra?: Record<string, unknown>;
  fetch?: typeof fetch;
}

export class OpenAICompat implements ChatModel {
  readonly name: string;
  readonly supportsTools: boolean;
  readonly supportsSchema: boolean;
  private base: string;
  private o: OpenAICompatOptions;

  constructor(o: OpenAICompatOptions) {
    this.o = o;
    this.name = o.model;
    this.base = o.baseUrl.replace(/\/+$/, '') + '/';
    this.supportsTools = o.tools ?? true;
    this.supportsSchema = o.schema ?? true;
  }

  private async post(body: unknown, signal?: AbortSignal): Promise<any> {
    const f = this.o.fetch ?? fetch;
    const ctl = new AbortController();
    const timer = setTimeout(() => ctl.abort(), this.o.timeoutMs ?? 300_000);
    const onAbort = () => ctl.abort();
    signal?.addEventListener('abort', onAbort, { once: true });
    try {
      const r = await f(this.base + 'chat/completions', {
        method: 'POST', body: JSON.stringify(body), signal: ctl.signal,
        headers: { 'Content-Type': 'application/json', ...(this.o.apiKey ? { Authorization: `Bearer ${this.o.apiKey}` } : {}) },
      });
      if (!r.ok) {
        const detail = (await r.text().catch(() => '')).slice(0, 600);
        throw new ModelError(`HTTP ${r.status} from ${this.base}: ${detail}`, [400, 401, 403, 404].includes(r.status));
      }
      return await r.json();
    } catch (e) {
      if (e instanceof ModelError) throw e;
      if (signal?.aborted) throw e;
      throw new ModelError(`cannot reach ${this.base}: ${(e as Error).message}`);
    } finally {
      clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
    }
  }

  async chat(messages: Message[], opts: ChatOptions = {}): Promise<Reply> {
    const body: Record<string, any> = {
      model: this.o.model, messages: messages.map(OpenAICompat.msg), max_tokens: this.o.maxTokens ?? 8192, ...(this.o.extra ?? {}),
    };
    if (opts.temperature !== undefined) body.temperature = opts.temperature;
    if (opts.tools?.length && this.supportsTools) {
      body.tools = opts.tools.map((t) => ({ type: 'function', function: { name: t.name, description: t.description, parameters: t.parameters } }));
    }
    if (opts.jsonSchema) {
      if (this.supportsSchema) body.response_format = { type: 'json_schema', json_schema: { name: 'result', schema: opts.jsonSchema, strict: true } };
      else body.messages[body.messages.length - 1].content += '\n\nReply with only a JSON object matching this schema:\n' + JSON.stringify(opts.jsonSchema);
    }
    const data = await retry(() => this.post(body, opts.ctx?.signal), opts.ctx);
    const msg = data?.choices?.[0]?.message;
    if (!msg) throw new ModelError(`unexpected reply: ${JSON.stringify(data).slice(0, 300)}`);
    const calls: ToolCall[] = [];
    for (const tc of msg.tool_calls ?? []) {
      const fn = tc.function ?? {};
      const raw = fn.arguments ?? '{}';
      let args: Record<string, unknown> = {}, bad: string | null = null;
      if (typeof raw === 'object') args = raw;
      else {
        try { args = JSON.parse(raw); } catch { bad = raw; }
      }
      calls.push({ id: tc.id || `call_${calls.length}`, name: fn.name ?? '', args, badJson: bad });
    }
    const u = data.usage ?? {};
    const input = u.prompt_tokens ?? 0, output = u.completion_tokens ?? 0;
    const reply: Reply = {
      text: msg.content ?? '', toolCalls: calls,
      usage: { input_tokens: input, output_tokens: output, cost_usd: (input * (this.o.priceIn ?? 0) + output * (this.o.priceOut ?? 0)) / 1e6 },
    };
    if (opts.jsonSchema) reply.data = parseJsonLoose(reply.text);
    return reply;
  }

  static msg(m: Message): Record<string, unknown> {
    const out: Record<string, unknown> = { role: m.role, content: m.content || '' };
    if (m.tool_calls?.length) {
      out.tool_calls = m.tool_calls.map((c) => ({ id: c.id, type: 'function', function: { name: c.name, arguments: c.badJson || JSON.stringify(c.args) } }));
    }
    if (m.role === 'tool') out.tool_call_id = m.tool_call_id;
    return out;
  }
}
