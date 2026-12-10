/* The Kokoro timed model on CUDA, through a Python child process running onnxruntime-gpu
 * (tools/render/py/runner.py). onnxruntime-node has no CUDA build for Windows, and DirectML
 * re-plans the graph on every new input shape, which Kokoro has on every segment: CUDA
 * measured about 25× realtime with 3 jobs against about 4× for DirectML (RTX 2060 Super).
 *
 * Only the model runs there; phonemes and timings stay in KokoroCore. Several runs can be in
 * flight at once (the runner's --jobs threads), matched to their replies by id. */
import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import type { ModelOutput, ModelRunner } from '@reader/voice/src/kokoro/core';

const PY_DIR = fileURLToPath(new URL('../../py/', import.meta.url));

/** The venv's Python (see the README), else READER_RENDER_PYTHON, else `python`. */
export function pythonPath(): string {
  if (process.env.READER_RENDER_PYTHON) return process.env.READER_RENDER_PYTHON;
  const venv = process.platform === 'win32' ? `${PY_DIR}.venv/Scripts/python.exe` : `${PY_DIR}.venv/bin/python`;
  return existsSync(venv) ? venv : 'python';
}

interface Pending { resolve: (o: ModelOutput) => void; reject: (e: Error) => void }

export class PyCudaRunner implements ModelRunner {
  private nextId = 1;
  private pending = new Map<number, Pending>();
  private buf: Buffer = Buffer.alloc(0);
  private ready!: { resolve: (p: string[]) => void; reject: (e: Error) => void };
  private dead: Error | null = null;
  private stderr = '';
  providers: string[] = [];

  private constructor(private proc: ChildProcessWithoutNullStreams) {
    proc.stdout.on('data', (d: Buffer) => this.onData(d));
    proc.stderr.on('data', (d: Buffer) => { this.stderr = (this.stderr + d.toString()).slice(-4000); });
    proc.on('exit', (code) => this.fail(new Error(`CUDA runner exited (${code})${this.stderr ? ': ' + lastLines(this.stderr) : ''}`)));
    proc.on('error', (e) => this.fail(e));
  }

  static async create(modelPath: string, opts: { jobs?: number; provider?: 'cuda' | 'cpu' } = {}): Promise<PyCudaRunner> {
    const proc = spawn(pythonPath(), [`${PY_DIR}runner.py`, '--model', modelPath,
      '--jobs', String(opts.jobs ?? 3), '--provider', opts.provider ?? 'cuda'], { stdio: 'pipe', windowsHide: true });
    const r = new PyCudaRunner(proc);
    r.providers = await new Promise<string[]>((resolve, reject) => { r.ready = { resolve, reject }; });
    return r;
  }

  run(tokens: number[], style: Float32Array, speed: number): Promise<ModelOutput> {
    if (this.dead) return Promise.reject(this.dead);
    const id = this.nextId++;
    const header = Buffer.from(JSON.stringify({ id, n: tokens.length, speed }));
    const len = Buffer.alloc(4); len.writeUInt32LE(header.length);
    const toks = Buffer.from(BigInt64Array.from(tokens.map(BigInt)).buffer);
    const st = Buffer.from(Float32Array.from(style).buffer);
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      this.proc.stdin.write(Buffer.concat([len, header, toks, st]));
    });
  }

  private onData(d: Buffer) {
    this.buf = this.buf.length ? Buffer.concat([this.buf, d]) : d;
    for (;;) {
      if (this.buf.length < 4) return;
      const hl = this.buf.readUInt32LE(0);
      if (this.buf.length < 4 + hl) return;
      const h = JSON.parse(this.buf.subarray(4, 4 + hl).toString()) as
        { id?: number; ready?: boolean; providers?: string[]; error?: string; audio?: number; dur?: number };
      const body = 4 * ((h.audio ?? 0) + (h.dur ?? 0));
      if (this.buf.length < 4 + hl + body) return;
      const raw = this.buf.subarray(4 + hl, 4 + hl + body);
      this.buf = this.buf.subarray(4 + hl + body);
      if (h.id == null) {
        if (h.ready) this.ready.resolve(h.providers ?? []);
        else this.fail(new Error(h.error ?? 'CUDA runner failed to start'));
        continue;
      }
      const p = this.pending.get(h.id);
      if (!p) continue;
      this.pending.delete(h.id);
      if (h.error) { p.reject(new Error(h.error)); continue; }
      const f = new Float32Array(raw.buffer.slice(raw.byteOffset, raw.byteOffset + body));
      p.resolve({ audio: f.slice(0, h.audio), dur: Array.from(f.subarray(h.audio!)) });
    }
  }

  private fail(e: Error) {
    if (this.dead) return;
    this.dead = e;
    this.ready?.reject(e);
    for (const p of this.pending.values()) p.reject(e);
    this.pending.clear();
  }

  async dispose(): Promise<void> {
    this.proc.stdin.end();
    await new Promise<void>((r) => { if (this.proc.exitCode !== null) r(); else this.proc.once('exit', () => r()); });
  }
}

const lastLines = (s: string) => s.trim().split('\n').slice(-3).join(' | ');
