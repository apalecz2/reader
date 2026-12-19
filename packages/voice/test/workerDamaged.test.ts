/* A stored model that onnxruntime can't read is deleted, so the next try downloads it again;
 * any other load failure keeps it (a 325 MB download is not thrown away for nothing). */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { serveKokoroWorker } from '../src/kokoro/worker';
import type { FromWorker, InitMsg } from '../src/kokoro/protocol';

const create = vi.hoisted(() => vi.fn());
vi.mock('onnxruntime-web/all', () => ({ env: { wasm: {}, logLevel: '' }, InferenceSession: { create }, Tensor: class {} }));
vi.mock('../src/kokoro/espeakBackend', () => ({ createEspeakBackend: () => ({}) }));

const MODEL = 'http://localhost/models/m.onnx';

/** Cache Storage holding a stored model; the server has the same file and the voice list. */
function setUp() {
  const stored = new Map<string, Response>([[MODEL, new Response('x', { headers: { 'Content-Length': '325000000', ETag: '"a"' } })]]);
  const cache = {
    match: async (url: string) => stored.get(url)?.clone(),
    put: async (url: string, r: Response) => { stored.set(url, r); },
    delete: async (url: string) => stored.delete(url),
  };
  vi.stubGlobal('caches', { open: async () => cache });
  vi.stubGlobal('fetch', async (url: string, init?: RequestInit) => {
    if (init?.method === 'HEAD') return new Response(null, { headers: { ETag: '"a"' } });
    if (String(url).endsWith('voices.json')) return new Response(JSON.stringify({ voices: ['am_eric'] }), { headers: { 'Content-Type': 'application/json' } });
    return new Response(new Uint8Array(4), { headers: { 'Content-Type': 'application/octet-stream' } });
  });
  return stored;
}

/** Start a worker on the WASM path and wait for its answer to init. */
async function load(): Promise<FromWorker> {
  return new Promise((resolve) => {
    let onMessage: (e: MessageEvent) => void = () => {};
    serveKokoroWorker({
      postMessage: (m) => { if (m.type === 'failed' || m.type === 'ready') resolve(m); },
      addEventListener: (_t, fn) => { onMessage = fn as typeof onMessage; },
    });
    const init: InitMsg = { type: 'init', modelUrl: MODEL, voicesUrl: 'http://localhost/models/voices/', ortUrl: '/ort/', prefer: 'wasm', threads: 1 };
    onMessage({ data: init } as MessageEvent);
  });
}

afterEach(() => { vi.unstubAllGlobals(); create.mockReset(); });

describe('loading a damaged model', () => {
  it('deletes the stored copy when onnxruntime can’t parse it', async () => {
    const stored = setUp();
    create.mockRejectedValue(new Error('Can’t create a session. Failed to load model because protobuf parsing failed.'));
    const m = await load();
    expect(m).toMatchObject({ type: 'failed' });
    expect((m as { error: string }).error).toMatch(/damaged and has been deleted/);
    expect(stored.has(MODEL)).toBe(false);
  });

  it('keeps the stored copy when loading fails for another reason', async () => {
    const stored = setUp();
    create.mockRejectedValue(new Error('out of memory'));
    const m = await load();
    expect(m).toMatchObject({ type: 'failed', error: 'The natural voice couldn’t start on this device.' }); // the cause goes to the console
    expect(stored.has(MODEL)).toBe(true);
  });
});
