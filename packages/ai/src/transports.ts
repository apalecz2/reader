/* Where a task runs.
 *   DirectTransport  in this browser (or process): BYOK keys, never sent anywhere but the provider.
 *   ServerTransport  as a job on the reader server (POST /v1/jobs, progress over SSE, cancel).
 *                    The only way to use claude -p, and later the managed profile. */
import type { AIProfile, JobEvent, TaskId } from '@reader/shared';
import { Cancelled, RunContext } from './base';
import { getTask, type TaskEnv } from './tasks';

export interface RunOptions {
  onEvent?: (e: JobEvent) => void;
  signal?: AbortSignal;
}

export interface AITransport {
  readonly kind: 'direct' | 'server';
  runTask<O = unknown>(task: TaskId, input: unknown, o?: RunOptions): Promise<O>;
}

export class DirectTransport implements AITransport {
  readonly kind = 'direct';
  constructor(private env: TaskEnv) {}

  async runTask<O>(task: TaskId, input: unknown, o: RunOptions = {}): Promise<O> {
    const t = getTask(task);
    if (!t) throw new Error(`unknown task '${task}'`);
    const parsed = t.input.parse(input);
    const ctx = new RunContext((e) => o.onEvent?.(e), o.signal);
    return await t.run(parsed, ctx, this.env) as O;
  }
}

/** Parse a text/event-stream body: yields {id, event, data} per message. */
export async function* readSSE(body: ReadableStream<Uint8Array>): AsyncGenerator<{ id?: string; event?: string; data: string }> {
  const reader = body.getReader();
  const dec = new TextDecoder();
  let buf = '';
  for (;;) {
    const { value, done } = await reader.read();
    if (done) break;
    buf += dec.decode(value, { stream: true });
    let k: number;
    while ((k = buf.search(/\r?\n\r?\n/)) >= 0) {
      const raw = buf.slice(0, k);
      buf = buf.slice(k).replace(/^\r?\n\r?\n/, '');
      const msg: { id?: string; event?: string; data: string } = { data: '' };
      const data: string[] = [];
      for (const line of raw.split(/\r?\n/)) {
        if (!line || line.startsWith(':')) continue;
        const i = line.indexOf(':');
        const field = i < 0 ? line : line.slice(0, i);
        const v = i < 0 ? '' : line.slice(i + 1).replace(/^ /, '');
        if (field === 'data') data.push(v);
        else if (field === 'id') msg.id = v;
        else if (field === 'event') msg.event = v;
      }
      if (!data.length) continue;
      msg.data = data.join('\n');
      yield msg;
    }
  }
}

export interface ServerOptions {
  /** Server root, e.g. '/api' or 'https://reader.example.com'. */
  base: string;
  /** Owner token (Phase 3); a session cookie later. */
  token?: string;
  fetch?: typeof fetch;
}

export class ServerError extends Error {
  constructor(message: string, readonly status = 0) { super(message); this.name = 'ServerError'; }
}

export class ServerTransport implements AITransport {
  readonly kind = 'server';
  constructor(private o: ServerOptions) {}

  private url(p: string) { return this.o.base.replace(/\/+$/, '') + p; }
  private headers(json = false): Record<string, string> {
    return { ...(json ? { 'Content-Type': 'application/json' } : {}), ...(this.o.token ? { Authorization: `Bearer ${this.o.token}` } : {}) };
  }
  private get f() { return this.o.fetch ?? ((...a: Parameters<typeof fetch>) => fetch(...a)); }

  private async check(r: Response): Promise<Response> {
    if (r.ok) return r;
    let msg = `HTTP ${r.status}`;
    try { msg = (await r.json()).error || msg; } catch { /* not JSON */ }
    if (r.status === 401) msg = 'The server needs the owner token (Settings → AI).';
    throw new ServerError(msg, r.status);
  }

  /** Profiles the server can run (with readiness). */
  async profiles(signal?: AbortSignal): Promise<AIProfile[]> {
    const r = await this.check(await this.f(this.url('/v1/ai/profiles'), { headers: this.headers(), signal }));
    return ((await r.json()) as { profiles: AIProfile[] }).profiles;
  }

  async runTask<O>(task: TaskId, input: unknown, o: RunOptions = {}): Promise<O> {
    const r = await this.check(await this.f(this.url('/v1/jobs'), {
      method: 'POST', headers: this.headers(true), body: JSON.stringify({ task, input }), signal: o.signal,
    }));
    const { id } = await r.json() as { id: string };
    const cancel = () => { void this.f(this.url(`/v1/jobs/${id}/cancel`), { method: 'POST', headers: this.headers() }).catch(() => {}); };
    o.signal?.addEventListener('abort', cancel, { once: true });
    try {
      let lastId: string | undefined;
      // Reconnect if the stream drops (proxies, sleep): the server replays from Last-Event-ID.
      for (let attempt = 0; attempt < 20; attempt++) {
        if (o.signal?.aborted) throw new Cancelled();
        let res: Response;
        try {
          res = await this.check(await this.f(this.url(`/v1/jobs/${id}/events`), {
            headers: { ...this.headers(), Accept: 'text/event-stream', ...(lastId ? { 'Last-Event-ID': lastId } : {}) }, signal: o.signal,
          }));
        } catch (e) {
          if (o.signal?.aborted) throw new Cancelled();
          if (e instanceof ServerError && e.status && e.status !== 502 && e.status !== 503) throw e;
          await new Promise((res) => setTimeout(res, Math.min(5000, 500 * 2 ** attempt)));
          continue;
        }
        try {
          for await (const m of readSSE(res.body!)) {
            if (m.id) lastId = m.id;
            const e = JSON.parse(m.data) as JobEvent;
            if (e.type === 'done') return e.result as O;
            if (e.type === 'error') throw new ServerError(String(e.message || 'job failed'));
            if (e.type === 'cancelled') throw new Cancelled();
            o.onEvent?.(e);
          }
        } catch (e) {
          if (e instanceof ServerError || e instanceof Cancelled) throw e;
          if (o.signal?.aborted) throw new Cancelled();
        }
      }
      throw new ServerError('lost the connection to the server');
    } finally {
      o.signal?.removeEventListener('abort', cancel);
    }
  }
}
