/* /voice-api and /models/ when the voice pieces are missing: the app must read these as
 * "offline" or "not installed", never as a voice server that is loading (503) or as a model file. */
import { mkdtempSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { buildApp } from '../src/app';
import { loadConfig } from '../src/config';

const apps: FastifyInstance[] = [];
afterAll(async () => { await Promise.all(apps.map((a) => a.close())); });

async function app(env: Record<string, string>) {
  const config = { ...loadConfig({ READER_DATA_DIR: mkdtempSync(join(tmpdir(), 'reader-voice-')), READER_WEB_DIR: join(tmpdir(), 'no-web'), ...env }), port: 0 };
  const a = await buildApp({ config });
  apps.push(a);
  return a;
}

/** A port nothing listens on. */
async function closedPort(): Promise<number> {
  const s = createServer();
  await new Promise<void>((r) => s.listen(0, '127.0.0.1', r));
  const port = (s.address() as { port: number }).port;
  await new Promise<void>((r) => s.close(() => r()));
  return port;
}

describe('voice server proxy', () => {
  it('answers 502 "offline" when the voice server is not running', async () => {
    const a = await app({ READER_VOICE_URL: `http://127.0.0.1:${await closedPort()}` });
    // over a real socket: the proxy's connection errors don't happen under inject()
    const base = await a.listen({ host: '127.0.0.1', port: 0 });
    for (const method of ['GET', 'POST']) {
      const r = await fetch(`${base}/voice-api/api/${method === 'GET' ? 'status' : 'synth'}`, { method, body: method === 'POST' ? '{}' : undefined, headers: { 'Content-Type': 'text/plain' } });
      expect(r.status).toBe(502);
      const j = await r.json();
      expect(j).toMatchObject({ status: 'offline' });
      expect(j.error).toMatch(/isn’t running/);
    }
  });

  it('answers 502 "off" when no voice server is set up', async () => {
    const a = await app({});
    const r = await a.inject({ method: 'POST', url: '/voice-api/api/synth', headers: { host: 'localhost', 'content-type': 'text/plain' }, payload: '{}' });
    expect(r.statusCode).toBe(502);
    expect(r.json()).toMatchObject({ status: 'off' });
  });
});

describe('model files', () => {
  it('are a JSON 404 when missing, never the app page', async () => {
    const a = await app({ READER_MODELS_DIR: mkdtempSync(join(tmpdir(), 'reader-models-')) });
    for (const url of ['/models/kokoro-timed-fp32.onnx', '/models/voices/voices.json']) {
      const r = await a.inject({ url, headers: { host: 'localhost' } });
      expect(r.statusCode).toBe(404);
      expect(r.headers['content-type']).toMatch(/json/);
    }
  });
});
