import { beforeAll, describe, expect, it } from 'vitest';
import { FLAG_SKIP } from '@reader/core';
import type { VoiceHost, VoiceSource } from '../src/engine';
import { KokoroVoice } from '../src/kokoro/kokoroVoice';
import { voiceSegments } from '../src/kokoro/segments';
import { encodeWav, Listeners, type SynthAudio, type SynthInfo, type SynthRequest, type Synthesizer } from '../src/kokoro/synth';
import { readWav } from '../src/saved/codec';
import { Renderer, type RendererDeps } from '../src/saved/renderer';
import { keySegments, SavedSynth } from '../src/saved/savedSynth';
import { MemorySegmentStore, normalizeKs, packSegment, profileDir, segmentKey, unpackSegment } from '../src/saved/store';
import { ReadOnlyStore, RemoteSegmentStore, type SegmentCache, type SegmentRemote } from '../src/saved/remote';

/* ------------------------------------------------------------ fakes */
let urls = 0;
const blobs = new Map<string, Blob>();
beforeAll(() => {
  const U = URL as unknown as { createObjectURL(b: Blob): string; revokeObjectURL(u: string): void };
  U.createObjectURL = (b: Blob) => { const u = `blob:${++urls}`; blobs.set(u, b); return u; };
  U.revokeObjectURL = (u: string) => { blobs.delete(u); };
});
// jsdom's Blob has no arrayBuffer(): read it the old way
const blobBytes = (b: Blob) => new Promise<ArrayBuffer>((res, rej) => {
  const r = new FileReader();
  r.onload = () => res(r.result as ArrayBuffer);
  r.onerror = () => rej(r.error);
  r.readAsArrayBuffer(b);
});
const readBlob = async (url: string) => readWav(await blobBytes(blobs.get(url)!));

class FakeAudio {
  src = ''; currentTime = 0; paused = true; playbackRate = 1; defaultPlaybackRate = 1; readyState = 4;
  preload = ''; preservesPitch = true; error: unknown = null;
  onplaying: (() => void) | null = null; onended: (() => void) | null = null; onerror: (() => void) | null = null;
  play() { this.paused = false; queueMicrotask(() => this.onplaying?.()); return Promise.resolve(); }
  pause() { this.paused = true; }
  load() {}
  addEventListener() {}
}

/** Makes 0.2 s of a tone per word at 24 kHz (a real WAV, so it can be stored and read back). */
class ToneSynth implements Synthesizer {
  readonly id = 'tone'; readonly label = 'Tone';
  requests: SynthRequest[] = [];
  listeners = new Listeners();
  state: SynthInfo = { status: 'ready', voices: ['am_eric'], defaultVoice: 'am_eric', device: 'test', rtf: 5 };
  info() { return this.state; }
  onInfo(fn: () => void) { return this.listeners.add(fn); }
  async prepare() {}
  async synth(req: SynthRequest): Promise<SynthAudio> {
    this.requests.push(req);
    const n = req.words.length, speech = n * 0.2, gap = req.gapMs / 1000;
    const pcm = new Float32Array(Math.round((speech + gap) * 24000));
    for (let i = 0; i < Math.round(speech * 24000); i++) pcm[i] = 0.5 * Math.sin(i / 10);
    const url = URL.createObjectURL(new Blob([encodeWav(pcm, 24000)], { type: 'audio/wav' }));
    return { url, starts: req.words.map((_, k) => k * 0.2), speechS: speech, audioS: speech + gap, synthMs: 1, exact: true };
  }
}

function makeSource(): VoiceSource {
  const words = 'One two three four five six. Seven eight nine ten eleven twelve. Thirteen fourteen fifteen sixteen seventeen eighteen.'.split(' ');
  const flags = new Uint8Array(words.length);
  flags[words.length - 1] = 1;
  return { words, flags, unitsPerWord: 1.5 };
}

type TestHost = VoiceHost & { index_: number; failed: string[] };
const host = (over: Partial<VoiceHost> = {}): TestHost => {
  const h: TestHost = {
    index_: 0, failed: [] as string[],
    index: () => h.index_, setIndex: (i: number) => { h.index_ = i; }, playing: () => true,
    onEnd() {}, onFailed(m: string) { h.failed.push(m); }, onBlocked() {}, notify() {}, onPace() {},
    ...over,
  };
  return h;
};
const cal = { get: () => undefined, set: () => {} };
const flush = async (n = 20) => { for (let k = 0; k < n; k++) await new Promise((r) => setTimeout(r, 0)); };
const opts = () => ({ signal: new AbortController().signal, prio: 0, sid: 't', gen: 1 });

/* ------------------------------------------------------------ store */
describe('saved speech store', () => {
  it('packs and unpacks a segment', () => {
    const seg = { words: 3, starts: [0, 0.31, 0.702], speechS: 1.234, samples: 29616, packets: [new Uint8Array([1, 2, 3]), new Uint8Array([4, 5])] };
    const back = unpackSegment(packSegment(seg).buffer as ArrayBuffer);
    expect(back).toMatchObject({ words: 3, starts: [0, 0.31, 0.702], speechS: 1.234, samples: 29616 });
    expect(back.packets.map((p) => [...p])).toEqual([[1, 2, 3], [4, 5]]);
  });

  it('rejects files that aren’t segments, or are cut short', () => {
    expect(() => unpackSegment(new ArrayBuffer(4))).toThrow();
    const ok = packSegment({ words: 1, starts: [0], speechS: 1, samples: 10, packets: [new Uint8Array(100)] });
    expect(() => unpackSegment(ok.slice(0, ok.length - 10).buffer as ArrayBuffer)).toThrow(/truncated/);
  });

  it('keys segments by their spoken words only', () => {
    expect(segmentKey(['Hello', 'world.'])).toBe(segmentKey(['Hello', 'world.']));
    expect(segmentKey(['Hello', 'world.'])).not.toBe(segmentKey(['Hello', 'world!']));
    expect(segmentKey(['a', '', 'b'])).not.toBe(segmentKey(['a', 'b']));
  });

  it('names a render by voice, speed in 0.05 steps, and format', () => {
    expect(normalizeKs(1.3)).toBeCloseTo(1.3);
    expect(profileDir({ voice: 'am_eric', ks: 1.31, format: 'opus24' })).toBe('am_eric_1.30_opus24');
    expect(profileDir({ voice: '../x', ks: 1.3, format: 'opus24' })).toBe('.._x_1.30_opus24');
  });
});

/* ------------------------------------------------------------ server-backed recordings */
describe('RemoteSegmentStore', () => {
  const SEG = { words: 2, starts: [0, 0.3], speechS: 0.6, samples: 14400, packets: [new Uint8Array([1, 2, 3])] };
  const PROFILE = { voice: 'am_eric', ks: 1.3, format: 'opus24' as const };
  function fakes() {
    const server = new Map<string, Uint8Array>();
    let meta: unknown = null;
    const calls: string[] = [];
    let down = false;
    const offline = new Error('offline');
    const remote: SegmentRemote = {
      index: async () => { if (down) throw offline; return { meta, sizes: Object.fromEntries([...server].map(([k, v]) => [k, v.byteLength])) }; },
      put: async (k, d) => { calls.push('put ' + k); server.set(k, d); },
      get: async (k) => { calls.push('get ' + k); return server.get(k) ?? null; },
      saveMeta: async (m) => { calls.push('meta'); meta = JSON.parse(JSON.stringify(m)); },
    };
    const files = new Map<string, Uint8Array>();
    let index: { meta: unknown; sizes: Record<string, number> } | null = null;
    const cache: SegmentCache = {
      get: async (k) => files.get(k) ?? null,
      put: async (k, d) => { files.set(k, d); },
      keys: async () => [...files.keys()],
      readIndex: async () => index,
      writeIndex: async (i) => { index = JSON.parse(JSON.stringify(i)); },
      remove: async (keys) => { for (const k of keys) files.delete(k); },
    };
    const open = () => RemoteSegmentStore.open(remote, { bookId: 'b', title: 'Book', profile: PROFILE, cache, isOffline: (e) => e === offline });
    return { server, calls, remote, cache, files, open, setDown: (v: boolean) => { down = v; } };
  }
  const tick = () => new Promise((r) => setTimeout(r, 0));

  it('saves to the server and the cache; plays from the cache first', async () => {
    const f = fakes();
    const a = await f.open();
    await a.put('k1-2', SEG, new Uint8Array([9, 9]));
    expect(f.calls).toEqual(['put k1-2', 'meta']);
    await tick();
    expect(f.files.has('k1-2')).toBe(true);
    const b = await f.open();
    expect(b.has('k1-2')).toBe(true);
    expect(b.description).toEqual(new Uint8Array([9, 9]));
    expect((await b.get('k1-2'))!.starts).toEqual([0, 0.3]);
    expect(f.calls).not.toContain('get k1-2');
  });

  it('fetches what the cache lacks and forgets what the server lost', async () => {
    const f = fakes();
    f.server.set('k2-2', packSegment(SEG));
    f.server.set('gone-1', packSegment(SEG));
    const s = await f.open();
    expect((await s.get('k2-2'))!.speechS).toBeCloseTo(0.6);
    expect(f.calls).toContain('get k2-2');
    f.server.delete('gone-1');
    expect(await s.get('gone-1')).toBeNull();
    expect(s.has('gone-1')).toBe(false);
  });

  it('opens read-only from the cache when the server is unreachable', async () => {
    const f = fakes();
    const a = await f.open();
    await a.put('k3-2', SEG, new Uint8Array([1]));
    await a.saveMeta();
    await tick();
    f.server.set('remote-only-1', packSegment(SEG));
    f.setDown(true);
    const b = await f.open();
    expect(b.readOnly).toBe(true);
    expect(b.has('k3-2')).toBe(true);
    expect(b.has('remote-only-1')).toBe(false);
    await expect(b.put('x-1', SEG)).rejects.toBeInstanceOf(ReadOnlyStore);
  });

  it('lists segments the reading plan no longer uses', async () => {
    const f = fakes();
    const s = await f.open();
    await s.put('a-1', SEG);
    await s.put('b-1', SEG);
    expect(s.unused(['a-1'])).toEqual(['b-1']);
    s.forget(['b-1']);
    expect(s.count()).toBe(1);
  });
});

/* ------------------------------------------------------------ segments */
describe('voice segments', () => {
  it('match what the scheduler asks for, so saved audio is found by key', async () => {
    const source = makeSource();
    const segs = voiceSegments(source);
    expect(segs.map((s) => [s.s, s.e])).toEqual([[0, 5], [6, 11], [12, 17]]);
    const synth = new ToneSynth();
    synth.state = { ...synth.state, rtf: 100 }; // no fast-start split
    const v = new KokoroVoice(synth, host(), cal, { createAudio: () => new FakeAudio() as unknown as HTMLAudioElement, raf: () => {} });
    v.start(source, { wpm: 300, voice: '', autoPace: false });
    await flush();
    v.stop();
    expect(synth.requests.map((r) => segmentKey(r.words))).toEqual(keySegments(segs).slice(0, synth.requests.length).map((s) => s.key));
  });

  it('use the reading plan’s spoken words, and mark fully skipped segments silent', () => {
    const source = makeSource();
    for (let k = 6; k <= 11; k++) source.flags[k] |= FLAG_SKIP;
    source.spoken = (k) => (source.flags[k] & FLAG_SKIP ? '' : k === 0 ? 'Uno' : source.words[k]);
    const segs = voiceSegments(source);
    expect(segs[0].words[0]).toBe('Uno');
    expect(segs.find((s) => s.s === 6)).toMatchObject({ silent: true, skipped: true });
  });
});

/* ------------------------------------------------------------ renderer + saved synth */
async function renderAll(source = makeSource(), pace?: RendererDeps['pace']) {
  const segments = keySegments(voiceSegments(source));
  const store = new MemorySegmentStore('book', 'Book', { voice: 'am_eric', ks: 1.3, format: 'pcm' });
  const synth = new ToneSynth();
  let stopped = 0;
  const r = new Renderer(segments, store, synth, { readAudio: readBlob, onStopped: () => { stopped++; }, pace });
  return { segments, store, synth, r, stopped: () => stopped };
}
/** Render the whole book and wait for it. */
function renderDone(r: Renderer, from = 0) {
  const done = new Promise<void>((res, rej) => r.onChange(() => { if (r.state === 'done') res(); if (r.state === 'error') rej(new Error(r.error)); }));
  r.start(from);
  return done;
}

describe('Renderer', () => {
  it('renders from the reading position, wraps round, stores speech only, and reports when it stops', async () => {
    const { segments, store, synth, r, stopped } = await renderAll();
    await renderDone(r, 8); // from the second sentence
    expect(synth.requests.map((q) => q.words[0])).toEqual(['Seven', 'Thirteen', 'One']);
    expect(synth.requests.every((q) => q.speed === 1.3 && q.gapMs === 0)).toBe(true);
    expect(store.count()).toBe(3);
    const seg = (await store.get(segments[0].key))!;
    expect(seg.samples).toBe(Math.round(6 * 0.2 * 24000));
    expect(r.progress()).toMatchObject({ done: 3, total: 3 });
    expect(stopped()).toBe(1);
    expect(store.meta.stats?.words).toBe(18);
  });

  it('pauses, keeping what it stored, and resumes where it was', async () => {
    const { store, synth, r } = await renderAll();
    let once = true;
    r.onChange(() => { if (once && r.state === 'rendering' && store.count() === 1) { once = false; r.pause(); } });
    const paused = new Promise<void>((res) => r.onChange(() => { if (r.state === 'paused') res(); }));
    r.start(0);
    await paused;
    expect(r.state).toBe('paused');
    expect(store.count()).toBe(1);
    await renderDone(r);
    expect(synth.requests.map((q) => q.words[0])).toEqual(['One', 'Seven', 'Thirteen']);
  });

  it('rests between segments as paced, but not before one playback is waiting for', async () => {
    let rests = 0;
    const { segments, store, synth, r } = await renderAll(undefined, () => { rests++; return { restMs: 60_000, strain: 0 }; });
    const resting = () => new Promise<void>((res) => { const off = r.onChange(() => { if (r.resting) { off(); res(); } }); });
    let rested = resting();
    r.start(0);
    await rested;
    expect(store.count()).toBe(1);
    // playback needs the last segment: the rest ends and it is made next
    const wanted = r.want(segments[2].key);
    rested = resting();
    await wanted;
    expect(store.has(segments[2].key)).toBe(true);
    await rested;
    expect(synth.requests.map((q) => q.words[0])).toEqual(['One', 'Thirteen']);
    // pausing ends a rest at once
    r.pause();
    expect(r.resting).toBe(false);
    expect(r.state).toBe('paused');
    expect(rests).toBe(2);
  });

  it('reports a voice that can’t load as an error', async () => {
    const { synth, r } = await renderAll();
    synth.state = { ...synth.state, status: 'error', error: 'no GPU' };
    r.start(0);
    await flush();
    expect(r.state).toBe('error');
    expect(r.error).toBe('no GPU');
  });
});

describe('SavedSynth', () => {
  it('plays a saved segment at its saved speed, adding the pause asked for', async () => {
    const { segments, store, r } = await renderAll();
    await renderDone(r);
    const live = new ToneSynth();
    const s = new SavedSynth({ live: () => live, voices: ['am_eric'] });
    s.attach({ store, segments });
    // the scheduler at Kokoro ×2 asks for a 100 ms gap (= 200 ms at speed 1 = 154 ms at ×1.3)
    const a = await s.synth({ words: segments[0].words, voice: 'am_eric', speed: 2, gapMs: 100 }, opts());
    expect(a.fixedKs).toBeCloseTo(1.3);
    expect(a.cached).toBe(true);
    expect(a.speechS).toBeCloseTo(1.2, 2);
    expect(a.audioS).toBeCloseTo(1.2 + 0.2 / 1.3, 2);
    expect(live.requests).toHaveLength(0);
  });

  it('cuts a saved segment at a word after a seek into the middle of a sentence', async () => {
    const { segments, store, r } = await renderAll();
    await renderDone(r);
    const s = new SavedSynth({ live: () => null, voices: ['am_eric'] });
    s.attach({ store, segments });
    expect(s.resolve(segments[1].words.slice(2))).toEqual({ key: segments[1].key, from: 2 });
    const a = await s.synth({ words: segments[1].words.slice(2), voice: 'am_eric', speed: 1.3, gapMs: 0 }, opts());
    expect(a.starts[0]).toBe(0);
    expect(a.starts[1]).toBeCloseTo(0.2);
    expect(a.speechS).toBeCloseTo(0.8, 2);
  });

  it('makes a part that isn’t saved with the live voice, at the saved speed', async () => {
    const { segments, store } = await renderAll();
    const live = new ToneSynth();
    const s = new SavedSynth({ live: () => live, voices: ['am_eric'] });
    s.attach({ store, segments });
    const a = await s.synth({ words: segments[0].words, voice: 'am_eric', speed: 2, gapMs: 100 }, opts());
    expect(live.requests[0]).toMatchObject({ speed: 1.3 });
    expect(live.requests[0].gapMs).toBeCloseTo(200 / 1.3);
    expect(a.fixedKs).toBeCloseTo(1.3);
  });

  it('without a live voice, answers with a placeholder that says why', async () => {
    const { segments, store } = await renderAll();
    const s = new SavedSynth({ live: () => null, voices: ['am_eric'] });
    s.attach({ store, segments });
    const a = await s.synth({ words: segments[0].words, voice: 'am_eric', speed: 1.3, gapMs: 0 }, opts());
    expect(a.unavailable).toMatch(/isn’t saved/);
    expect(a.speechS).toBe(0);
  });

  it('is unavailable with nothing attached', () => {
    const s = new SavedSynth({ live: () => null, voices: ['am_eric'] });
    expect(s.info().status).toBe('unavailable');
  });
});

/* ------------------------------------------------------------ the scheduler with saved audio */
describe('KokoroVoice with saved audio', () => {
  class FixedSynth extends ToneSynth {
    unavailableFrom = Infinity;
    async synth(req: SynthRequest): Promise<SynthAudio> {
      this.requests.push(req);
      const n = req.words.length;
      const base = { url: `blob:fixed${this.requests.length}`, starts: req.words.map((_, k) => k * 0.2), speechS: n * 0.2, audioS: n * 0.2 + 0.1, synthMs: 1, exact: true, fixedKs: 1.3 };
      return this.requests.length >= this.unavailableFrom ? { ...base, unavailable: 'not saved' } : base;
    }
  }
  const make = (synth: Synthesizer, h = host()) => {
    const audios: FakeAudio[] = [];
    const v = new KokoroVoice(synth, h, cal, { createAudio: () => { const a = new FakeAudio(); audios.push(a); return a as unknown as HTMLAudioElement; }, raf: () => {} });
    return { v, audios, h };
  };

  it('stretches from the speed the audio was made at, without asking for it again', async () => {
    const synth = new FixedSynth();
    synth.state = { ...synth.state, rtf: 100 };
    const { v, audios } = make(synth);
    // 600 wpm = 3.75× Kokoro speed 1; the audio was made at 1.3, so the browser stretches the rest
    v.start(makeSource(), { wpm: 600, voice: '', autoPace: false });
    await flush();
    expect(audios.find((a) => !a.paused)!.playbackRate).toBeCloseTo(3.75 / 1.3);
    expect(v.pace().rate).toBeCloseTo(3.75 / 1.3);
    const n = synth.requests.length;
    v.update({ wpm: 700, voice: '', autoPace: false }); // buffered audio still suits
    await flush();
    expect(synth.requests.length).toBe(n);
    v.stop();
  });

  it('stops where there is no audio, at that passage’s first word, and says why', async () => {
    const synth = new FixedSynth();
    synth.state = { ...synth.state, rtf: 100 };
    synth.unavailableFrom = 2;
    const { v, audios, h } = make(synth);
    v.start(makeSource(), { wpm: 300, voice: '', autoPace: false });
    await flush();
    expect(h.failed).toEqual([]); // only buffered so far
    audios.find((a) => !a.paused)!.onended!();
    await flush();
    expect(h.failed).toEqual(['not saved']);
    expect(h.index_).toBe(6);
  });
});
