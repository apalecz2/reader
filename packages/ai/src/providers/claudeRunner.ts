/* claude-runner: a separate service on the home server that runs `claude -p` for other apps
 * (POST /v1/run, one key per calling app; see README "AI clean-up"). The reader server is
 * its only caller here; browsers never see the runner or its key.
 *
 * The runner takes a profile name (its own config fixes tools, permissions and the temp
 * directory), a prompt and an input. The system instructions go in `prompt`, the conversation
 * in `input`; structured output comes from `json_schema`. No tool calling: the json strategy
 * reads the whole book in one call. */
import { Cancelled, ModelError, parseJsonLoose, retry, type ChatModel, type ChatOptions, type Message, type Reply } from '../base';

export interface ClaudeRunnerOptions {
  /** Service root, e.g. http://claude-runner:8000. */
  url: string;
  /** This app's key (X-Runner-Key). */
  key: string;
  /** The runner profile to use (its profiles.yaml). */
  profile: string;
  /** Model alias or id passed to claude (haiku, sonnet, …); the profile's default when unset. */
  model?: string;
  /** Recorded with the job in the runner's log. */
  metadata?: Record<string, unknown>;
  timeoutMs?: number;
  fetch?: typeof fetch;
}

/** The conversation as one text: a single user message as is, else role-tagged turns. */
export function runnerInput(messages: Message[]): string {
  const convo = messages.filter((m) => m.role !== 'system');
  if (convo.length === 1) return convo[0].content;
  return convo.map((m) => `<${m.role}>\n${m.content || ''}\n</${m.role}>`).join('\n\n');
}

/** Retry-After as seconds (delta or HTTP date); undefined when absent or unreadable. */
export function retryAfterSeconds(v: string | null, now = Date.now()): number | undefined {
  if (!v) return undefined;
  if (/^\s*\d+\s*$/.test(v)) return parseInt(v, 10);
  const t = Date.parse(v);
  return Number.isFinite(t) ? Math.max(0, Math.round((t - now) / 1000)) : undefined;
}

/** A wait longer than this isn't worth holding a job open for: report it instead. */
const MAX_WAIT_S = 300;

export class ClaudeRunner implements ChatModel {
  readonly supportsTools = false;
  readonly supportsSchema = true;
  readonly name: string;

  constructor(private o: ClaudeRunnerOptions) {
    this.name = `claude-runner:${o.model ?? o.profile}`;
  }

  chat(messages: Message[], opts: ChatOptions = {}): Promise<Reply> {
    return retry(() => this.once(messages, opts), opts.ctx);
  }

  private async once(messages: Message[], opts: ChatOptions): Promise<Reply> {
    const signal = opts.ctx?.signal;
    if (signal?.aborted) throw new Cancelled();
    const system = messages.filter((m) => m.role === 'system').map((m) => m.content).join('\n\n');
    const body: Record<string, unknown> = {
      profile: this.o.profile,
      prompt: system || 'Follow the instructions in the input.',
      input: runnerInput(messages),
      ...(this.o.model ? { model: this.o.model } : {}),
      ...(opts.jsonSchema ? { json_schema: opts.jsonSchema } : {}),
      metadata: { app: 'reader', ...(this.o.metadata ?? {}) },
    };
    const ctl = new AbortController();
    const onAbort = () => ctl.abort();
    signal?.addEventListener('abort', onAbort, { once: true });
    const timeoutMs = this.o.timeoutMs ?? 1_800_000;
    const timer = setTimeout(() => ctl.abort(), timeoutMs);
    const f = this.o.fetch ?? ((...a: Parameters<typeof fetch>) => fetch(...a));
    let res: Response;
    try {
      res = await f(this.o.url.replace(/\/+$/, '') + '/v1/run', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Runner-Key': this.o.key },
        body: JSON.stringify(body),
        signal: ctl.signal,
      });
    } catch (e) {
      if (signal?.aborted) throw new Cancelled();
      if (ctl.signal.aborted) throw new ModelError(`claude-runner took longer than ${Math.round(timeoutMs / 1000)}s`);
      throw new ModelError(`claude-runner is unreachable at ${this.o.url}: ${(e as Error).message}`);
    } finally {
      clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
    }
    if (!res.ok) throw await this.failure(res);
    const data = await res.json() as {
      result?: string; structured?: unknown; usage?: Record<string, number>; cost_usd?: number;
    };
    const u = data.usage ?? {};
    const reply: Reply = {
      text: data.result ?? '',
      toolCalls: [],
      usage: {
        input_tokens: (u.input_tokens ?? 0) + (u.cache_read_input_tokens ?? 0) + (u.cache_creation_input_tokens ?? 0),
        output_tokens: u.output_tokens ?? 0,
        // the API-price equivalent the CLI reports; a subscription doesn't bill it
        cost_usd: data.cost_usd ?? 0,
      },
    };
    if (opts.jsonSchema) reply.data = data.structured ?? parseJsonLoose(reply.text);
    return reply;
  }

  private async failure(res: Response): Promise<ModelError> {
    let detail = '';
    try {
      const j = await res.json() as { detail?: unknown; error?: unknown };
      detail = typeof j.detail === 'string' ? j.detail : typeof j.error === 'string' ? j.error : JSON.stringify(j.detail ?? j);
    } catch { /* not JSON */ }
    const what = `claude-runner: HTTP ${res.status}${detail ? ` (${detail.slice(0, 300)})` : ''}`;
    switch (res.status) {
      case 401: case 403:
        return new ModelError(`${what}: the reader's runner key or profile '${this.o.profile}' isn't allowed`, true);
      case 400: case 404: case 413:
        return new ModelError(what, true);
      case 429: {
        const wait = retryAfterSeconds(res.headers.get('Retry-After'));
        if (wait !== undefined && wait > MAX_WAIT_S) {
          return new ModelError(`Claude's usage limit is reached; try again in about ${Math.ceil(wait / 60)} min`, true);
        }
        return new ModelError(`${what}: usage or rate limit`, false, wait);
      }
      default:
        // 502 run failed, 503 all workers busy, 504 timed out: worth another try
        return new ModelError(what);
    }
  }
}
