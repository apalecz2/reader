/* Interfaces. Any model goes behind ChatModel; any strategy goes behind Processor.
 * Port of skip_marker/ai/base.py, made async (fetch, child processes) and cancelled
 * with an AbortSignal.
 *
 * Messages use one neutral, OpenAI-like shape that adapters translate:
 *   {role: system|user|assistant|tool, content, tool_calls? (assistant), tool_call_id? (tool)} */
import type { Doc, Proposal } from './doc';
import type { CleanPrefs } from './prompts';

export interface ToolSpec {
  name: string;
  description: string;
  /** JSON Schema of the arguments. */
  parameters: Record<string, unknown>;
}

export interface ToolCall {
  id: string;
  name: string;
  args: Record<string, unknown>;
  /** Raw arguments when they didn't parse. */
  badJson?: string | null;
}

export interface Usage {
  input_tokens?: number;
  output_tokens?: number;
  /** List price of the tokens, when known (a subscription doesn't bill it). */
  cost_usd?: number;
}

export interface Reply {
  text: string;
  toolCalls: ToolCall[];
  usage: Usage;
  /** Parsed JSON when a schema was requested. */
  data?: unknown;
  /** Provider-native content replayed unchanged on the next turn (Anthropic thinking blocks). */
  raw?: unknown;
}

export interface Message {
  role: 'system' | 'user' | 'assistant' | 'tool';
  content: string;
  tool_calls?: ToolCall[];
  tool_call_id?: string;
  is_error?: boolean;
  raw?: unknown;
}

export interface ChatOptions {
  tools?: ToolSpec[];
  jsonSchema?: Record<string, unknown>;
  temperature?: number;
  ctx?: RunContext;
}

export interface ChatModel {
  readonly name: string;
  readonly supportsTools: boolean;
  readonly supportsSchema: boolean;
  chat(messages: Message[], opts?: ChatOptions): Promise<Reply>;
}

export class Cancelled extends Error {
  constructor() { super('cancelled'); this.name = 'Cancelled'; }
}

export class ModelError extends Error {
  /** Retrying won't help (bad key, unknown model, refusal). */
  fatal: boolean;
  /** The service said when to try again (seconds). */
  retryAfterS?: number;
  constructor(message: string, fatal = false, retryAfterS?: number) {
    super(message); this.name = 'ModelError'; this.fatal = fatal; this.retryAfterS = retryAfterS;
  }
}

export interface RunEvent {
  type: 'log' | 'progress' | 'proposals' | 'usage' | string;
  t: number;
  msg?: string;
  [k: string]: unknown;
}

export interface UsageTotals { input_tokens: number; output_tokens: number; cost_usd: number; calls: number }

/** Passed through a run: progress events, cancellation, and usage totals. */
export class RunContext {
  readonly usage: UsageTotals;
  constructor(
    readonly onEvent: (e: RunEvent) => void = () => {},
    readonly signal: AbortSignal = new AbortController().signal,
    usage?: UsageTotals,
  ) {
    this.usage = usage ?? { input_tokens: 0, output_tokens: 0, cost_usd: 0, calls: 0 };
  }

  check(): void {
    if (this.signal.aborted) throw new Cancelled();
  }

  emit(type: string, kw: Record<string, unknown> = {}): void {
    this.onEvent({ type, t: Math.round(Date.now() / 10) / 100, ...kw });
  }

  log(msg: string): void { this.emit('log', { msg }); }

  addUsage(u: Usage): void {
    this.usage.calls += 1;
    for (const k of ['input_tokens', 'output_tokens', 'cost_usd'] as const) if (u[k]) this.usage[k] += u[k]!;
    this.emit('usage', { ...this.usage });
  }
}

export interface Processor {
  /** New proposals. `known` are marks already found (rules, earlier runs) to avoid repeating. */
  propose(doc: Doc, prefs: CleanPrefs, ctx: RunContext, known: Proposal[]): Promise<Proposal[]>;
}

/** Models without schema support wrap JSON in prose or ``` fences. Take the first object/array. */
export function parseJsonLoose(text: string): unknown {
  text = (text || '').trim();
  try { return JSON.parse(text); } catch { /* keep looking */ }
  const m = /```(?:json)?\s*([\s\S]*?)```/.exec(text);
  if (m) {
    try { return JSON.parse(m[1]); } catch { /* keep looking */ }
  }
  for (const [open, close] of [['{', '}'], ['[', ']']]) {
    const i = text.indexOf(open), j = text.lastIndexOf(close);
    if (i >= 0 && i < j) {
      try { return JSON.parse(text.slice(i, j + 1)); } catch { continue; }
    }
  }
  throw new ModelError('reply was not valid JSON');
}

/** Resolves after ms, or rejects with Cancelled when the run is cancelled. */
export function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) { reject(new Cancelled()); return; }
    const t = setTimeout(() => { signal?.removeEventListener('abort', onAbort); resolve(); }, ms);
    const onAbort = () => { clearTimeout(t); reject(new Cancelled()); };
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

export async function retry<T>(fn: () => Promise<T>, ctx?: RunContext, attempts = 4, baseS = 2): Promise<T> {
  for (let k = 0; ; k++) {
    try {
      return await fn();
    } catch (e) {
      if (!(e instanceof ModelError) || k === attempts - 1 || e.fatal) throw e;
      const wait = e.retryAfterS ?? baseS * 2 ** k;
      ctx?.log(`${e.message}; retrying in ${wait.toFixed(0)}s`);
      await sleep(wait * 1000, ctx?.signal);
    }
  }
}
