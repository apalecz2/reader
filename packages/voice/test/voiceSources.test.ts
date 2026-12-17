/* Mismatched set-ups: the voice server missing, stopped, or unable to load its model; the model
 * files missing from the server (or answered with the app's own page). Each must end as a clear
 * "offline"/"unavailable" with the reason: never an endless wait, a page kept as the model, or a
 * passage skipped after passage. */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ChainSynth } from '../src/kokoro/chainSynth';
import { ServerSynth } from '../src/kokoro/serverSynth';
import { OfflineError, StaleError, type SynthInfo, type Synthesizer } from '../src/kokoro/synth';
import { badAsset, stale } from '../src/kokoro/worker';
import { WorkerSynth } from '../src/kokoro/workerSynth';

const req = { words: ['Hello', 'there'], voice: 'am_eric', speed: 1.3, gapMs: 100 };
const opts = () => ({ signal: new AbortController().signal, prio: 0, sid: 's', gen: 1 });
const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
const page = () => new Response('<!doctype html><html></html>', { status: 200, headers: { 'Content-Type': 'text/html', 'Content-Length': '2646' } });
const wav = () => new Response(new Uint8Array(44), { status: 200, headers: { 'Content-Type': 'audio/wav', 'X-Starts': '[0,0.3]', 'X-Speech-S': '0.6', 'X-Audio-S': '0.7' } });

/** A ServerSynth whose fetch answers from `replies` in turn (the last repeats). */
function server(...replies: (Response | Error)[]) {
  const calls: string[] = [];
  const fetchImpl = (async (url: string) => {
    calls.push(url);
    const r = replies.length > 1 ? replies.shift()! : replies[0];
    if (r instanceof Error) throw r;
    return r.clone();
  }) as unknown as typeof fetch;
  return { synth: new ServerSynth('/voice-api', fetchImpl), calls };
}

// object URLs for the audio (a URL that still constructs: the workers resolve paths with it)
beforeEach(() => { vi.stubGlobal('URL', Object.assign(class extends URL {}, { createObjectURL: () => 'blob:test', revokeObjectURL: () => {} })); });
afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals(); });

describe('ServerSynth with the voice server missing or broken', () => {
  it('reads a stopped voice server (502 through the proxy) as offline, not a skipped passage', async () => {
    const { synth } = server(json(502, { status: 'offline', error: 'the voice server at http://127.0.0.1:8765 isn’t running (ECONNREFUSED)' }));
    const e = await synth.synth(req, opts()).catch((x) => x);
    expect(e).toBeInstanceOf(OfflineError);
    expect(e.message).toBe('The voice server at http://127.0.0.1:8765 isn’t running (ECONNREFUSED).');
    expect(synth.info().status).toBe('offline');
    synth.dispose();
  });

  it('reads an empty 502 (the dev proxy) and an older server’s 500 ECONNREFUSED as offline', async () => {
    for (const r of [new Response(null, { status: 502 }), json(500, { statusCode: 500, error: 'Internal Server Error', message: 'connect ECONNREFUSED 127.0.0.1:8765' })]) {
      const { synth } = server(r);
      await expect(synth.synth(req, opts())).rejects.toBeInstanceOf(OfflineError);
      synth.dispose();
    }
  });

  it('does not wait forever when no voice server is set up (older servers answered 503)', async () => {
    for (const status of [502, 503]) {
      const { synth, calls } = server(json(status, { status: 'off', error: 'no voice server configured' }));
      const e = await synth.synth(req, opts()).catch((x) => x);
      expect(e).toBeInstanceOf(OfflineError);
      expect(e.message).toMatch(/No voice server is set up/);
      expect(calls).toHaveLength(1);
      synth.dispose();
    }
  });

  it('stops waiting when the voice server’s model failed to load', async () => {
    for (const body of [{ status: 'error', error: 'voice is error', detail: 'kokoro.onnx missing' }, { error: 'voice is error', detail: 'kokoro.onnx missing' }]) {
      const { synth } = server(json(503, body));
      const e = await synth.synth(req, opts()).catch((x) => x);
      expect(e).toBeInstanceOf(OfflineError);
      expect(e.message).toMatch(/couldn’t load its model: kokoro.onnx missing/);
      expect(synth.info().status).toBe('error');
      synth.dispose();
    }
  });

  it('still waits through a loading model, then plays', async () => {
    vi.useFakeTimers();
    const { synth, calls } = server(json(503, { status: 'loading', error: 'voice is loading' }), json(503, { status: 'busy' }), wav());
    const p = synth.synth(req, opts());
    await vi.advanceTimersByTimeAsync(2000);
    const out = await p;
    expect(out.starts).toEqual([0, 0.3]);
    expect(calls).toHaveLength(3);
    expect(synth.info().status).toBe('ready');
    synth.dispose();
  });

  it('gives up on a 503 that never ends', async () => {
    vi.useFakeTimers();
    const { synth } = server(json(503, { status: 'loading' }));
    const p = synth.synth(req, opts()).catch((x) => x);
    await vi.advanceTimersByTimeAsync(130000);
    expect(await p).toBeInstanceOf(OfflineError);
    synth.dispose();
  });

  it('refuses a web page where the voice server should be', async () => {
    const { synth } = server(page());
    await expect(synth.synth(req, opts())).rejects.toBeInstanceOf(OfflineError);
    await synth.refresh();
    expect(synth.info()).toMatchObject({ status: 'offline' });
    expect(synth.info().error).toMatch(/Something other than a voice server/);
    synth.dispose();
  });

  it('says why in its status', async () => {
    const { synth } = server(json(502, { status: 'off', error: 'x' }));
    await synth.refresh();
    expect(synth.info()).toMatchObject({ status: 'offline' });
    expect(synth.info().error).toMatch(/No voice server is set up/);
    synth.dispose();
  });
});

describe('voice files from the server', () => {
  it('never takes an app page, a 404 or a tiny file for the model', () => {
    expect(badAsset(page(), '/models/kokoro-timed-fp32.onnx', 1e6)).toMatch(/web page instead of the voice file kokoro-timed-fp32.onnx/);
    expect(badAsset(json(404, { error: 'not found' }), '/models/voices/voices.json')).toMatch(/aren’t on the server \(voices.json not found\)/);
    expect(badAsset(new Response('x', { headers: { 'Content-Length': '2000' } }), '/m.onnx', 1e6)).toMatch(/only 2000 bytes/);
    expect(badAsset(new Response('x', { headers: { 'Content-Type': 'application/octet-stream', 'Content-Length': '325000000' } }), '/m.onnx', 1e6)).toBeNull();
  });

  it('keeps a good cached model when the server answers with a page', async () => {
    vi.stubGlobal('fetch', async () => page());
    expect(await stale('/m.onnx', new Response('x', { headers: { 'Content-Length': '325000000' } }))).toBe(false);
  });
});

class FakeWorker {
  onmessage: ((e: MessageEvent) => void) | null = null;
  onerror: ((e: ErrorEvent) => void) | null = null;
  terminated = false;
  postMessage() {}
  terminate() { this.terminated = true; }
  emit(m: unknown) { this.onmessage?.({ data: m } as MessageEvent); }
}

function worker(checkServer = false) {
  const workers: FakeWorker[] = [];
  const synth = new WorkerSynth({
    prefer: 'webgpu', modelUrl: '/models/m.onnx', voicesUrl: '/models/voices/', ortUrl: '/ort/', threads: 1, checkServer,
    createWorker: () => { const w = new FakeWorker(); workers.push(w); return w as unknown as Worker; },
  });
  return { synth, workers };
}

describe('WorkerSynth when the model can’t load', () => {
  it('fails at once with the reason, then loads again after a recheck', async () => {
    const { synth, workers } = worker();
    const p = synth.prepare();
    workers[0].emit({ type: 'failed', error: 'The voice files aren’t on the server (m.onnx not found).' });
    await p;
    expect(synth.info()).toMatchObject({ status: 'error' });
    expect(workers[0].terminated).toBe(true);
    // a passage right after: no second load, an offline error carrying the reason
    const e = await synth.synth(req, opts()).catch((x) => x);
    expect(e).toBeInstanceOf(OfflineError);
    expect(e.message).toMatch(/aren’t on the server/);
    expect(workers).toHaveLength(1);
    // the files were installed: check again, and the next load is a fresh try
    await synth.recheck();
    expect(synth.info()).toMatchObject({ status: 'idle', error: undefined });
    void synth.prepare();
    expect(workers).toHaveLength(2);
    expect(synth.info().status).toBe('loading');
    synth.dispose();
  });

  it('reports a crashed worker and can load again', async () => {
    const { synth, workers } = worker();
    const p = synth.prepare();
    workers[0].onerror?.({ message: 'out of memory' } as ErrorEvent);
    await p;
    expect(synth.info()).toMatchObject({ status: 'error', error: 'out of memory' });
    await synth.recheck();
    void synth.prepare();
    expect(workers).toHaveLength(2);
    synth.dispose();
  });

  it('is unavailable up front when the server has no model (404 or the app page)', async () => {
    for (const r of [json(404, { error: 'not found' }), page()]) {
      vi.stubGlobal('fetch', async () => r.clone());
      const { synth, workers } = worker(true);
      await synth.recheck();
      expect(synth.info().status).toBe('unavailable');
      expect(synth.info().error).toMatch(/no voice model/);
      await expect(synth.synth(req, opts())).rejects.toBeInstanceOf(OfflineError);
      expect(workers).toHaveLength(0); // nothing downloaded
      synth.dispose();
    }
  });

  it('stays downloadable when the server has the model, or can’t be asked', async () => {
    for (const f of [async () => new Response(null, { status: 200, headers: { 'Content-Length': '325000000' } }), async () => { throw new TypeError('Failed to fetch'); }]) {
      vi.stubGlobal('fetch', f);
      const { synth } = worker(true);
      await synth.recheck();
      expect(synth.info().status).toBe('idle');
      synth.dispose();
    }
  });
});

/** A source with a fixed state that fails each passage with `err`. */
function source(id: string, info: Partial<SynthInfo>, err: Error): Synthesizer {
  const state = { status: 'idle', voices: [], defaultVoice: 'am_eric', device: '', rtf: 0, ...info } as SynthInfo;
  return {
    id, label: id, info: () => state, onInfo: () => () => {}, prepare: async () => {},
    synth: async () => { throw err; },
  };
}

describe('ChainSynth', () => {
  it('reports the main source’s reason when the backup isn’t running either', async () => {
    const main = source('web', { status: 'error', error: 'The voice files aren’t on the server.' }, new OfflineError('The voice files aren’t on the server.'));
    const backup = source('server', { status: 'offline', error: 'The voice server isn’t responding.' }, new OfflineError('The voice server isn’t responding.'));
    const e = await new ChainSynth('kokoro-web', 'x', [main, backup]).synth(req, opts()).catch((x) => x);
    expect(e).toBeInstanceOf(OfflineError);
    expect(e.message).toBe('The voice files aren’t on the server.');
  });

  it('passes a stale request straight through', async () => {
    const main = source('web', { status: 'ready' }, new StaleError());
    await expect(new ChainSynth('kokoro-web', 'x', [main]).synth(req, opts())).rejects.toBeInstanceOf(StaleError);
  });
});
