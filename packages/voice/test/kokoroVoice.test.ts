import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { CalibrationStore, VoiceHost } from '../src/engine';
import { KokoroVoice } from '../src/kokoro/kokoroVoice';
import { Listeners, OfflineError, type SynthInfo, type SynthRequest, type Synthesizer } from '../src/kokoro/synth';

/* ------------------------------------------------------------ fakes */
class FakeAudio {
  src = ''; currentTime = 0; paused = true; playbackRate = 1; defaultPlaybackRate = 1; readyState = 4;
  preload = ''; preservesPitch = true; error: unknown = null;
  onplaying: (() => void) | null = null; onended: (() => void) | null = null; onerror: (() => void) | null = null;
  play() { this.paused = false; queueMicrotask(() => this.onplaying?.()); return Promise.resolve(); }
  pause() { this.paused = true; }
  load() {}
  addEventListener() {}
}

class FakeSynth implements Synthesizer {
  readonly id = 'fake'; readonly label = 'Fake Kokoro';
  state: SynthInfo = { status: 'ready', voices: ['af_heart', 'am_eric'], defaultVoice: 'af_heart', device: 'test', rtf: 5 };
  listeners = new Listeners();
  requests: SynthRequest[] = [];
  fail: Error | null = null;
  info() { return this.state; }
  onInfo(fn: () => void) { return this.listeners.add(fn); }
  async prepare() {}
  async synth(req: SynthRequest) {
    this.requests.push(req);
    if (this.fail) throw this.fail;
    const n = req.words.length;
    // 0.2 s per word
    return { url: `blob:${this.requests.length}`, starts: req.words.map((_, k) => k * 0.2), speechS: n * 0.2, audioS: n * 0.2 + 0.1, synthMs: 10, exact: true };
  }
}

function makeBook() {
  const words = 'One two three four five six. Seven eight nine ten eleven twelve. Thirteen fourteen fifteen sixteen seventeen eighteen.'.split(' ');
  const flags = new Uint8Array(words.length);
  flags[words.length - 1] = 1;
  return { words, flags, unitsPerWord: 1.5 };
}

const flush = async () => { for (let k = 0; k < 5; k++) await Promise.resolve(); };

describe('KokoroVoice (natural.js scheduler)', () => {
  let synth: FakeSynth, host: VoiceHost & { shown: number[]; failed: string[]; ended: number }, voice: KokoroVoice;
  let frames: ((ts: number) => void)[] = [];
  let audios: FakeAudio[] = [];
  let index = 0;
  const cal: CalibrationStore = { get: () => undefined, set: () => {} };
  const tick = (ts: number) => { const f = frames; frames = []; for (const fn of f) fn(ts); };

  beforeEach(() => {
    (URL as unknown as { revokeObjectURL: (u: string) => void }).revokeObjectURL = () => {};
    synth = new FakeSynth();
    frames = []; audios = []; index = 0;
    host = {
      shown: [], failed: [], ended: 0,
      index: () => index,
      setIndex(i) { index = i; this.shown.push(i); },
      playing: () => true,
      onEnd() { this.ended++; },
      onFailed(m) { this.failed.push(m); },
      onBlocked() {}, notify() {}, onPace() {},
    };
    voice = new KokoroVoice(synth, host, cal, {
      createAudio: () => { const a = new FakeAudio(); audios.push(a); return a as unknown as HTMLAudioElement; },
      raf: (fn) => { frames.push(fn); },
    });
  });

  it('plays a segment and moves the word from the audio clock, one word per frame at most', async () => {
    voice.start(makeBook(), { wpm: 200, voice: '', autoPace: false });
    await flush();
    expect(synth.requests[0].words).toEqual(['One', 'two', 'three', 'four', 'five', 'six.']);
    const el = audios.find((a) => !a.paused)!;
    expect(el.src).toBe('blob:1');
    tick(16); tick(33);
    el.currentTime = 0.65; // word 3 is due
    tick(50); tick(66); tick(83); tick(100);
    expect(host.shown).toEqual([0, 1, 2, 3]);
  });

  it('chains to the next segment when the audio ends', async () => {
    voice.start(makeBook(), { wpm: 200, voice: '', autoPace: false });
    await flush();
    const first = audios.find((a) => !a.paused)!;
    first.onended!();
    await flush();
    const second = audios.find((a) => !a.paused)!;
    expect(second).not.toBe(first);
    tick(16); tick(33);
    expect(index).toBe(6);
  });

  it('keeps buffering after a restart lands while a synthesis is still running', async () => {
    let release!: () => void;
    const orig = synth.synth.bind(synth);
    synth.synth = async (req) => {
      if (synth.requests.length === 1) await new Promise<void>((r) => { release = r; }); // 2nd request hangs (abort can't interrupt it)
      return orig(req);
    };
    voice.start(makeBook(), { wpm: 200, voice: '', autoPace: false });
    await flush();
    expect(release).toBeTypeOf('function');
    voice.stop();
    voice.start(makeBook(), { wpm: 200, voice: '', autoPace: false });
    await flush();
    release();
    await flush(); await flush();
    const first = audios.find((a) => !a.paused)!;
    first.onended!();
    await flush();
    expect(audios.find((a) => !a.paused && a !== first)).toBeTruthy();
  });

  it('seeks inside the playing segment without re-synthesizing', async () => {
    voice.start(makeBook(), { wpm: 200, voice: '', autoPace: false });
    await flush();
    const n = synth.requests.length;
    index = 4;
    voice.restart(120);
    const el = audios.find((a) => !a.paused)!;
    expect(el.currentTime).toBeCloseTo(0.8);
    expect(synth.requests.length).toBe(n);
  });

  it('stops using a server that went offline', async () => {
    synth.fail = new OfflineError('down');
    voice.start(makeBook(), { wpm: 200, voice: '', autoPace: false });
    await flush();
    expect(host.failed[0]).toBe('down'); // the source's own reason
  });

  it('skips a failing passage silently, and gives up after repeated failures', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    synth.fail = new Error('boom');
    voice.start(makeBook(), { wpm: 200, voice: '', autoPace: false });
    await flush(); await flush();
    expect(host.failed.length).toBe(1);
    expect(host.failed[0]).toMatch(/keeps failing/);
    expect(voice.capabilities().available).toBe(false);
  });

  it('splits Kokoro speed and playback rate the measured way', async () => {
    // 600 wpm with no calibration: factor 600/160 = 3.75 → Kokoro 1.55, playback 2.4
    voice.start(makeBook(), { wpm: 600, voice: '', autoPace: false });
    await flush();
    expect(synth.requests[0].speed).toBeCloseTo(1.55);
    expect(audios.find((a) => !a.paused)!.playbackRate).toBeCloseTo(3.75 / 1.55);
  });

  it('uses the clearest voice by default, and the split and pause settings', async () => {
    voice.start(makeBook(), { wpm: 300, voice: '', autoPace: false, kokoroCap: 1.0, pauseScale: 2 });
    await flush();
    const r = synth.requests[0];
    expect(r.voice).toBe('am_eric');
    expect(r.speed).toBeCloseTo(1.0); // 300/160 = 1.875× wanted: Kokoro stops at its cap, the browser stretches the rest
    expect(r.gapMs).toBe(400);        // a sentence end (200 ms with smart pauses), doubled
  });
});

describe('clarity data', () => {
  it('ranks voices by measured clarity', async () => {
    const { rankVoices, clarityAt, DEFAULT_KOKORO_VOICE } = await import('../src/clarity');
    expect(rankVoices(600)[0].id).toBe(DEFAULT_KOKORO_VOICE);
    expect(clarityAt('af_heart', 600)).toBeCloseTo(33.5);
    expect(clarityAt('am_eric', 675)).toBeCloseTo((18.1 + 47.9) / 2);
    expect(rankVoices(750, ['af_heart', 'af_river', 'xx'])).toEqual([{ id: 'af_river', wer: 52.1 }, { id: 'af_heart', wer: 70.7 }]);
  });
});
