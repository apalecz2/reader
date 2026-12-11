/* The voice files the renderer needs, fetched once from the reader server's /models/ (the same
 * files the browser voice downloads: tools/voice-assets/export.py) and kept on this machine. */
import { createWriteStream, existsSync } from 'node:fs';
import { mkdir, readFile, rename, stat } from 'node:fs/promises';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import type { StyleSource } from '@reader/voice/src/kokoro/core';

export const MODEL_FILE = 'kokoro-timed-fp32.onnx';

export function modelsDir(): string {
  const base = process.env.LOCALAPPDATA ?? join(homedir(), '.cache');
  return process.env.READER_RENDER_MODELS ?? join(base, 'reader-render', 'models');
}

/** A file under /models/, downloaded if this machine doesn't have it (or has a different size). */
export async function modelFile(server: string, rel: string, log = (_: string) => {}): Promise<string> {
  const path = join(modelsDir(), ...rel.split('/'));
  const url = `${server.replace(/\/$/, '')}/models/${rel}`;
  if (existsSync(path)) {
    // re-check the size against the server, cheaply, when it's reachable
    const head = await fetch(url, { method: 'HEAD' }).catch(() => null);
    const want = Number(head?.ok ? head.headers.get('content-length') : NaN);
    if (!Number.isFinite(want) || (await stat(path)).size === want) return path;
  }
  const r = await fetch(url);
  if (!r.ok || !r.body) throw new Error(`${url}: HTTP ${r.status}`);
  const total = Number(r.headers.get('content-length') ?? 0);
  log(`downloading ${rel}${total ? ` (${(total / 1e6).toFixed(0)} MB)` : ''}`);
  await mkdir(dirname(path), { recursive: true });
  const tmp = path + '.part';
  await pipeline(Readable.fromWeb(r.body as import('node:stream/web').ReadableStream), createWriteStream(tmp));
  await rename(tmp, path);
  return path;
}

/** Voice style tables (510 × 256 float32 per voice), read on first use. */
export class FileStyles implements StyleSource {
  private tables = new Map<string, Promise<Float32Array>>();
  constructor(private server: string) {}
  table(voice: string): Promise<Float32Array> {
    let t = this.tables.get(voice);
    if (!t) {
      t = modelFile(this.server, `voices/${voice}.f32`).then(async (p) => {
        const b = await readFile(p);
        if (b.byteLength !== 510 * 256 * 4) throw new Error(`voices/${voice}.f32: unexpected size ${b.byteLength}`);
        return new Float32Array(b.buffer.slice(b.byteOffset, b.byteOffset + b.byteLength));
      });
      t.catch(() => this.tables.delete(voice));
      this.tables.set(voice, t);
    }
    return t;
  }
}
