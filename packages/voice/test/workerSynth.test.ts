/* WorkerSynth's memory behaviour: loading steps, idle unload, unloading mid-load, and
 * the hook that keeps only one model loaded. The worker is a scripted fake. */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { FromWorker, ToWorker } from '../src/kokoro/protocol';
import { StaleError } from '../src/kokoro/synth';
import { WorkerSynth } from '../src/kokoro/workerSynth';

class FakeWorker {
  onmessage: ((e: MessageEvent<FromWorker>) => void) | null = null;
  onerror: ((e: ErrorEvent) => void) | null = null;
  sent: ToWorker[] = [];
  terminated = false;
  postMessage(m: ToWorker) {
    if (typeof structuredClone === 'function') structuredClone(m); // must be postable (no functions)
    this.sent.push(m);
  }
  terminate() { this.terminated = true; }
  emit(m: FromWorker) { this.onmessage?.({ data: m } as MessageEvent<FromWorker>); }
  ready() { this.emit({ type: 'ready', ep: 'webgpu', device: 'test GPU', voices: ['am_eric'], defaultVoice: 'am_eric', exactPhonemes: true }); }
}

const make = (opts: { idleUnloadMs?: number; beforeLoad?: () => void } = {}) => {
  const workers: FakeWorker[] = [];
  const synth = new WorkerSynth({
    prefer: 'webgpu', modelUrl: '/models/m.onnx', voicesUrl: '/models/voices/', ortUrl: '/ort/', threads: 1,
    createWorker: () => { const w = new FakeWorker(); workers.push(w); return w as unknown as Worker; },
    ...opts,
  });
  return { synth, workers };
};
const req = { words: ['Hello', 'there'], voice: 'am_eric', speed: 1.3, gapMs: 100 };
const opts = () => ({ signal: new AbortController().signal, prio: 0, sid: 's', gen: 1 });

beforeEach(() => vi.useFakeTimers());
afterEach(() => vi.useRealTimers());

describe('WorkerSynth', () => {
  it('reports each loading step with byte counts, then ready', async () => {
    const { synth, workers } = make();
    const p = synth.prepare();
    expect(synth.info().status).toBe('loading');
    const w = workers[0];
    expect(w.sent[0]).toMatchObject({ type: 'init', modelUrl: '/models/m.onnx' });
    w.emit({ type: 'progress', stage: 'download', loaded: 100 * 2 ** 20, total: 325 * 2 ** 20 });
    expect(synth.info()).toMatchObject({ stage: 'download', loadedBytes: 100 * 2 ** 20, totalBytes: 325 * 2 ** 20 });
    expect(synth.info().progress).toBeCloseTo(100 / 325);
    w.emit({ type: 'progress', stage: 'compile', loaded: 0, total: 1 });
    expect(synth.info()).toMatchObject({ stage: 'compile', loadedBytes: undefined });
    w.ready();
    await p;
    expect(synth.info()).toMatchObject({ status: 'ready', stage: undefined, device: 'test GPU' });
  });

  it('plays WAV bytes made in the worker', async () => {
    const blobs: Blob[] = [];
    vi.stubGlobal('URL', Object.assign(Object.create(URL), { createObjectURL: (b: Blob) => { blobs.push(b); return 'blob:test'; }, revokeObjectURL: () => {} }));
    const { synth, workers } = make();
    void synth.prepare();
    workers[0].ready();
    const out = synth.synth(req, opts());
    await vi.waitFor(() => expect(workers[0].sent.some((m) => m.type === 'synth')).toBe(true));
    const id = (workers[0].sent.find((m) => m.type === 'synth') as { id: number }).id;
    workers[0].emit({ type: 'result', id, wav: new ArrayBuffer(44 + 48000), audioS: 1, starts: [0, 0.4], speechS: 0.9, synthMs: 200 });
    const a = await out;
    expect(a.audioS).toBe(1);
    expect(a.url).toBe('blob:test');
    expect(blobs[0]).toMatchObject({ size: 44 + 48000, type: 'audio/wav' });
    vi.unstubAllGlobals();
  });

  it('unloads after the idle time, and loads again on the next request', async () => {
    vi.stubGlobal('caches', { open: async () => ({ match: async () => ({}) }) }); // the model is stored on this device
    const { synth, workers } = make({ idleUnloadMs: 60000 });
    await vi.waitFor(() => expect(synth.info().cached).toBe(true));
    void synth.prepare();
    workers[0].ready();
    expect(synth.loaded()).toBe(true);
    vi.advanceTimersByTime(59000);
    expect(workers[0].terminated).toBe(false);
    vi.advanceTimersByTime(2000);
    expect(workers[0].terminated).toBe(true);
    expect(synth.info()).toMatchObject({ status: 'idle', unloaded: true });
    expect(synth.loaded()).toBe(false);
    void synth.synth(req, opts()).catch(() => {});
    await vi.waitFor(() => expect(workers.length).toBe(2));
    expect(synth.info().status).toBe('loading');
    vi.unstubAllGlobals();
  });

  it('deletes the stored model: unloads first, then reports it no longer stored', async () => {
    const stored = new Set(['http://localhost:3000/models/m.onnx']);
    vi.stubGlobal('caches', { open: async () => ({ match: async (u: string) => stored.has(u) || undefined, delete: async (u: string) => stored.delete(u) }) });
    vi.stubGlobal('location', { href: 'http://localhost:3000/' });
    const { synth, workers } = make();
    await vi.waitFor(() => expect(synth.info().cached).toBe(true));
    void synth.prepare();
    workers[0].ready();
    expect(await synth.deleteStored()).toBe(true);
    expect(workers[0].terminated).toBe(true);
    expect(synth.loaded()).toBe(false);
    expect(synth.info().cached).toBe(false);
    expect(await synth.deleteStored()).toBe(false); // nothing left to delete
    vi.unstubAllGlobals();
  });

  it('stays loaded when the model can’t be stored (reloading would mean downloading it again)', () => {
    const { synth, workers } = make({ idleUnloadMs: 60000 });
    void synth.prepare();
    workers[0].ready();
    vi.advanceTimersByTime(10 * 60000);
    expect(workers[0].terminated).toBe(false);
    synth.unload(); // by hand it still can
    expect(workers[0].terminated).toBe(true);
  });

  it('never unloads while loading or while requests are in flight', async () => {
    const { synth, workers } = make({ idleUnloadMs: 1000 });
    void synth.prepare();
    synth.setIdleUnload(1000); // timer starts during the (slow) load
    vi.advanceTimersByTime(5000);
    expect(workers[0].terminated).toBe(false);
    workers[0].ready();
    void synth.synth(req, opts()).catch(() => {});
    await vi.waitFor(() => expect(synth.busy()).toBe(true));
    vi.advanceTimersByTime(5000);
    expect(workers[0].terminated).toBe(false);
  });

  it('an unload mid-load settles waiting callers instead of leaving them hanging', async () => {
    const { synth, workers } = make();
    const p = synth.prepare();
    synth.unload();
    await expect(p).resolves.toBeUndefined();
    expect(workers[0].terminated).toBe(true);
    expect(synth.info().status).toBe('idle');
  });

  it('rejects requests in flight as stale when unloaded', async () => {
    const { synth, workers } = make();
    void synth.prepare();
    workers[0].ready();
    const out = synth.synth(req, opts());
    await vi.waitFor(() => expect(synth.busy()).toBe(true));
    synth.unload();
    await expect(out).rejects.toBeInstanceOf(StaleError);
  });

  it('calls beforeLoad (to unload the other model) before creating its worker', () => {
    const order: string[] = [];
    const { synth } = make({ beforeLoad: () => order.push('beforeLoad') });
    const orig = (synth as unknown as { opts: { createWorker: () => Worker } }).opts.createWorker;
    (synth as unknown as { opts: { createWorker: () => Worker } }).opts.createWorker = () => { order.push('create'); return orig(); };
    void synth.prepare();
    expect(order).toEqual(['beforeLoad', 'create']);
  });

  it('frees the worker when loading fails', async () => {
    const { synth, workers } = make();
    const p = synth.prepare();
    workers[0].emit({ type: 'failed', error: 'no GPU' });
    await p;
    expect(synth.info()).toMatchObject({ status: 'error', error: 'no GPU' });
    expect(workers[0].terminated).toBe(true);
    expect(synth.loaded()).toBe(false);
  });
});
