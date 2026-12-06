/* Claude Code in print mode (`claude -p`): uses the server operator's Claude
 * subscription, no API key. Port of skip_marker/ai/models/claude_cli.py. Node only
 * (it starts a process), so it is exported from '@reader/ai/node', never the browser
 * entry.
 *
 * The conversation is flattened into one prompt on stdin. Claude Code's built-in tools
 * are off (--tools ""), its system prompt is replaced, structured output comes from
 * --json-schema, and it runs in an empty temporary directory so no project files or
 * CLAUDE.md load. Tool calling isn't offered: with a whole book in context it isn't
 * needed (the json strategy). */
import { spawn, spawnSync } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Cancelled, ModelError, parseJsonLoose, type ChatModel, type ChatOptions, type Message, type Reply } from '../base';

export interface ClaudeCliOptions {
  model?: string;
  binary?: string;
  timeoutMs?: number;
  maxBudgetUsd?: number;
  effort?: string;
}

/** Command line for one call (exported for tests). */
export function claudeArgs(o: ClaudeCliOptions, system: string, schema?: Record<string, unknown>): string[] {
  const args = ['-p', '--output-format', 'json', '--tools', '', '--no-session-persistence', '--strict-mcp-config', '--model', o.model ?? 'sonnet'];
  if (system) args.push('--system-prompt', system);
  if (schema) args.push('--json-schema', JSON.stringify(schema));
  if (o.maxBudgetUsd) args.push('--max-budget-usd', String(o.maxBudgetUsd));
  if (o.effort) args.push('--effort', o.effort);
  return args;
}

/** The prompt sent on stdin: a single user message as is, else role-tagged turns. */
export function claudePrompt(messages: Message[]): string {
  const convo = messages.filter((m) => m.role !== 'system');
  if (convo.length === 1) return convo[0].content;
  return convo.map((m) => `<${m.role}>\n${m.content || ''}\n</${m.role}>`).join('\n\n');
}

/** Parse `claude -p --output-format json` output into a Reply. */
export function parseClaudeOutput(out: string, err: string, code: number | null, wantJson: boolean): Reply {
  let res: any;
  try { res = JSON.parse(out); } catch {
    throw new ModelError(`claude -p failed (exit ${code}): ${(err || out).slice(0, 500)}`);
  }
  if (res.is_error) throw new ModelError(`claude -p error: ${res.result || res.subtype}`);
  const u = res.usage ?? {};
  const reply: Reply = {
    text: res.result || '', toolCalls: [],
    usage: {
      input_tokens: (u.input_tokens ?? 0) + (u.cache_read_input_tokens ?? 0) + (u.cache_creation_input_tokens ?? 0),
      output_tokens: u.output_tokens ?? 0,
      // list price of the tokens used; a subscription doesn't bill this
      cost_usd: res.total_cost_usd ?? 0,
    },
  };
  if (wantJson) reply.data = res.structured_output ?? parseJsonLoose(reply.text);
  return reply;
}

export class ClaudeCli implements ChatModel {
  readonly supportsTools = false;
  readonly supportsSchema = true;
  readonly name: string;

  constructor(private o: ClaudeCliOptions = {}) {
    this.name = `claude-cli:${o.model ?? 'sonnet'}`;
  }

  static available(binary = 'claude'): boolean {
    try {
      return spawnSync(binary, ['--version'], { stdio: 'ignore', timeout: 10_000 }).status === 0;
    } catch {
      return false;
    }
  }

  async chat(messages: Message[], opts: ChatOptions = {}): Promise<Reply> {
    const binary = this.o.binary ?? 'claude';
    const system = messages.filter((m) => m.role === 'system').map((m) => m.content).join('\n\n');
    const args = claudeArgs(this.o, system, opts.jsonSchema);
    const signal = opts.ctx?.signal;
    if (signal?.aborted) throw new Cancelled();
    const cwd = await mkdtemp(join(tmpdir(), 'reader-claude-'));
    try {
      const { out, err, code } = await new Promise<{ out: string; err: string; code: number | null }>((resolve, reject) => {
        const proc = spawn(binary, args, { cwd, stdio: ['pipe', 'pipe', 'pipe'] });
        let out = '', err = '', done = false;
        const finish = (fn: () => void) => { if (!done) { done = true; clearTimeout(timer); signal?.removeEventListener('abort', onAbort); fn(); } };
        const onAbort = () => { proc.kill('SIGKILL'); finish(() => reject(new Cancelled())); };
        const timeoutMs = this.o.timeoutMs ?? 1_800_000;
        const timer = setTimeout(() => {
          proc.kill('SIGKILL');
          finish(() => reject(new ModelError(`claude -p took longer than ${Math.round(timeoutMs / 1000)}s`)));
        }, timeoutMs);
        signal?.addEventListener('abort', onAbort, { once: true });
        proc.on('error', (e: NodeJS.ErrnoException) => finish(() => reject(e.code === 'ENOENT'
          ? new ModelError(`'${binary}' was not found on PATH (install Claude Code and sign in)`, true)
          : new ModelError(`claude -p could not start: ${e.message}`))));
        proc.stdout.setEncoding('utf8').on('data', (d: string) => { out += d; });
        proc.stderr.setEncoding('utf8').on('data', (d: string) => { err += d; });
        proc.on('close', (code) => finish(() => resolve({ out, err, code })));
        proc.stdin.on('error', () => { /* exited before reading: reported on close */ });
        proc.stdin.end(claudePrompt(messages));
      });
      return parseClaudeOutput(out, err, code, !!opts.jsonSchema);
    } finally {
      await rm(cwd, { recursive: true, force: true }).catch(() => {});
    }
  }
}
