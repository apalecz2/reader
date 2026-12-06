/* Claude through the Anthropic API, using the official SDK. Port of
 * skip_marker/ai/models/anthropic_api.py.
 *
 * Runs in the browser (BYOK: the key stays in this browser and requests go straight
 * to Anthropic) and on the server (a key the operator holds). Requests stream, since
 * book-sized inputs and long mark lists would otherwise risk HTTP timeouts. */
import Anthropic from '@anthropic-ai/sdk';
import { ModelError, parseJsonLoose, type ChatModel, type ChatOptions, type Message, type Reply, type ToolCall } from '../base';

type Param = Anthropic.Beta.BetaMessageParam;
type Block = Anthropic.Beta.BetaContentBlockParam;

/** USD per 1M tokens (input, output), for estimates and the cost readout only. */
export const ANTHROPIC_PRICES: Record<string, [number, number]> = {
  'claude-haiku-5-5': [0.10, 0.50],
  'claude-sonnet-5-5': [2.0, 10.0],
  'claude-opus-5-5': [4.0, 20.0],
  'claude-fable-5-2': [8.0, 40.0],
};

/** Models that take server-side refusal fallbacks (Haiku has none). */
const FALLBACK_MODELS = new Set(['claude-opus-5-5', 'claude-sonnet-5-5', 'claude-fable-5-2']);
const FALLBACK_BETA = 'server-side-fallback-2026-07-01';

export interface AnthropicOptions {
  model?: string;
  apiKey?: string;
  /** Where the API lives (a proxy, or the default). */
  baseURL?: string;
  maxTokens?: number;
  effort?: 'low' | 'medium' | 'high' | 'xhigh' | 'max';
  /** Running in a browser with the user's own key. */
  browser?: boolean;
  /** Re-run a declined request on a fallback model (sonnet/opus/fable only). Default on. */
  fallbacks?: boolean;
}

export class AnthropicAPI implements ChatModel {
  readonly supportsTools = true;
  readonly supportsSchema = true;
  readonly name: string;
  readonly model: string;
  private client: Anthropic;
  private maxTokens: number;
  private effort?: AnthropicOptions['effort'];
  private fallbacks: boolean;

  constructor(o: AnthropicOptions = {}) {
    this.model = o.model ?? 'claude-haiku-5-5';
    this.name = this.model;
    this.maxTokens = o.maxTokens ?? 64000;
    this.effort = o.effort;
    this.fallbacks = (o.fallbacks ?? true) && FALLBACK_MODELS.has(this.model);
    this.client = new Anthropic({
      ...(o.apiKey ? { apiKey: o.apiKey } : {}),
      ...(o.baseURL ? { baseURL: o.baseURL } : {}),
      dangerouslyAllowBrowser: !!o.browser,
      maxRetries: 2,
    });
  }

  async chat(messages: Message[], opts: ChatOptions = {}): Promise<Reply> {
    const system = messages.filter((m) => m.role === 'system').map((m) => m.content).join('\n\n');
    const params: Anthropic.Beta.MessageCreateParamsStreaming = {
      model: this.model,
      max_tokens: this.maxTokens,
      messages: AnthropicAPI.convert(messages.filter((m) => m.role !== 'system')),
      stream: true,
    };
    if (system) params.system = system;
    if (opts.tools?.length) {
      params.tools = opts.tools.map((t) => ({
        name: t.name, description: t.description,
        input_schema: t.parameters as Anthropic.Beta.BetaTool.InputSchema,
        eager_input_streaming: true,
      }));
    }
    const output: Anthropic.Beta.BetaOutputConfig = {};
    if (opts.jsonSchema) output.format = { type: 'json_schema', schema: opts.jsonSchema };
    if (this.effort) output.effort = this.effort;
    if (Object.keys(output).length) params.output_config = output;
    if (this.fallbacks) { params.betas = [FALLBACK_BETA]; params.fallbacks = 'default'; }
    // temperature is never sent: current models reject sampling parameters.

    let msg: Anthropic.Beta.BetaMessage;
    try {
      const { stream: _s, ...body } = params;
      msg = await this.client.beta.messages.stream(body, { signal: opts.ctx?.signal }).finalMessage();
    } catch (e) {
      if (e instanceof Anthropic.APIUserAbortError) throw e;
      if (e instanceof Anthropic.AuthenticationError || e instanceof Anthropic.PermissionDeniedError ||
          e instanceof Anthropic.NotFoundError || e instanceof Anthropic.BadRequestError) {
        throw new ModelError(`Anthropic API: ${e.message}`, true);
      }
      if (e instanceof Anthropic.RateLimitError) throw new ModelError(`rate limited: ${e.message}`);
      if (e instanceof Anthropic.APIConnectionError) throw new ModelError(`cannot reach the Anthropic API: ${e.message}`);
      if (e instanceof Anthropic.APIError) throw new ModelError(`Anthropic API ${e.status}: ${e.message}`);
      throw e;
    }

    if (msg.stop_reason === 'refusal') throw new ModelError('the model declined this request', true);
    const text = msg.content.filter((b): b is Anthropic.Beta.BetaTextBlock => b.type === 'text').map((b) => b.text).join('');
    const truncated = msg.stop_reason === 'max_tokens';
    const calls: ToolCall[] = msg.content
      .filter((b): b is Anthropic.Beta.BetaToolUseBlock => b.type === 'tool_use')
      .map((b) => {
        const ok = b.input && typeof b.input === 'object' && !Array.isArray(b.input);
        // A reply cut off at max_tokens can carry half-streamed tool input: treat it as bad JSON.
        return { id: b.id, name: b.name, args: ok ? (b.input as Record<string, unknown>) : {},
          badJson: !ok || truncated ? JSON.stringify(b.input ?? null) : null };
      });
    const [pin, pout] = ANTHROPIC_PRICES[msg.model] ?? ANTHROPIC_PRICES[this.model] ?? [0, 0];
    const u = msg.usage;
    const input = (u.input_tokens ?? 0) + (u.cache_read_input_tokens ?? 0) + (u.cache_creation_input_tokens ?? 0);
    const usage = { input_tokens: input, output_tokens: u.output_tokens ?? 0, cost_usd: (input * pin + (u.output_tokens ?? 0) * pout) / 1e6 };
    const reply: Reply = { text, toolCalls: calls, usage, raw: msg.content };
    if (opts.jsonSchema) {
      if (truncated) throw new ModelError('reply hit max_tokens before the JSON was complete');
      reply.data = parseJsonLoose(text);
    }
    return reply;
  }

  /** Neutral messages → Anthropic's. Tool results for one assistant turn go in a single user message. */
  static convert(msgs: Message[]): Param[] {
    const out: Param[] = [];
    const lastUserBlocks = (): Block[] | null => {
      const last = out[out.length - 1];
      return last && last.role === 'user' && Array.isArray(last.content) ? (last.content as Block[]) : null;
    };
    for (const m of msgs) {
      if (m.role === 'assistant') {
        let content: Block[];
        if (m.raw != null) content = m.raw as Block[];
        else {
          content = m.content ? [{ type: 'text', text: m.content }] : [];
          for (const c of m.tool_calls ?? []) content.push({ type: 'tool_use', id: c.id, name: c.name, input: c.args });
        }
        out.push({ role: 'assistant', content });
      } else if (m.role === 'tool') {
        const block: Anthropic.Beta.BetaToolResultBlockParam = { type: 'tool_result', tool_use_id: m.tool_call_id!, content: m.content };
        if (m.is_error) block.is_error = true;
        const prev = lastUserBlocks();
        if (prev && prev.length && prev[0].type === 'tool_result') prev.push(block);
        else out.push({ role: 'user', content: [block] });
      } else {
        const prev = lastUserBlocks();
        if (prev) prev.push({ type: 'text', text: m.content });
        else out.push({ role: 'user', content: [{ type: 'text', text: m.content }] });
      }
    }
    return out;
  }
}
