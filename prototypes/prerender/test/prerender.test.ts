import { describe, expect, it } from 'vitest';
import { Listeners, type SynthInfo, type SynthRequest, type Synthesizer } from '@reader/voice';
import { KokoroVoice, type FixedAudio } from '../src/kokoroVoice';
import { packSegment, segmentKey, unpackSegment } from '../src/store';
import { StoredSynth } from '../src/storedSynth';

describe('pre-render store', () => {
  it('packs and unpacks a segment', () => {
    const seg = { words: 3, starts: [0, 0.31, 0.702], speechS: 1.234, samples: 29616, packets: [new Uint8Array([1, 2, 3]), new Uint8Array([4, 5])] };
    const back = unpackSegment(packSegment(seg).buffer as ArrayBuffer);
    expect(back.words).toBe(3);
    expect(back.starts).toEqual([0, 0.31, 0.702]);
    expect(back.speechS).toBe(1.234);
    expect(back.samples).toBe(29616);
    expect(back.packets.map((p) => [...p])).toEqual([[1, 2, 3], [4, 5]]);
  });

  it('keys segments by their spoken words only', () => {
    expect(segmentKey(['Hello', 'world.'])).toBe(segmentKey(['Hello', 'world.']));
    expect(segmentKey(['Hello', 'world.'])).not.toBe(segmentKey(['Hello', 'world!']));
    expect(segmentKey(['a', '', 'b'])).not.toBe(segmentKey(['a', 'b']));
  });
});

describe('StoredSynth', () => {
  const words = ['One', 'two', 'three.'];
  const seg = { s: 0, e: 2, words, key: segmentKey(words), silent: false };
  const store = { meta: { ks: 1.3, voice: 'am_eric', format: 'pcm' }, has: (k: string) => k === seg.key, get: async () => null, description: undefined };

  it('finds the stored segment for a request that starts mid-sentence (after a seek)', () => {
    const s = new StoredSynth(store as never, [seg], () => null, {} as Synthesizer);
    const r = (s as unknown as { resolve(w: string[]): { key: string; from: number } }).resolve(['two', 'three.']);
    expect(r).toEqual({ key: seg.key, from: 1 });
  });

  it('answers a part that isn’t rendered with a short silence, and remembers it', async () => {
    (URL as unknown as { createObjectURL: () => string }).createObjectURL = () => 'blob:x';
    const s = new StoredSynth({ ...store, has: () => false } as never, [seg], () => null, {} as Synthesizer);
    const a = await s.synth({ words, voice: 'am_eric', speed: 1.3, gapMs: 0 }, { signal: new AbortController().signal, prio: 0, sid: 't', gen: 1 });
    expect(a.speechS).toBe(0);
    expect(a.fixedKs).toBe(1.3);
    expect(s.missing.has(seg.key)).toBe(true);
  });
});

/* The prototype's copy of the player: stored audio is stretched from the speed it was made at. */
class FakeAudio {
  src = ''; currentTime = 0; paused = true; playbackRate = 1; defaultPlaybackRate = 1; readyState = 4;
  preload = ''; preservesPitch = true; error: unknown = null;
  onplaying: (() => void) | null = null; onended: (() => void) | null = null; onerror: (() => void) | null = null;
  play() { this.paused = false; queueMicrotask(() => this.onplaying?.()); return Promise.resolve(); }
  pause() { this.paused = true; }
  load() {}
  addEventListener() {}
}

class FixedSynth implements Synthesizer {
  readonly id = 'fixed'; readonly label = 'Pre-rendered';
  requests: SynthRequest[] = [];
  listeners = new Listeners();
  info(): SynthInfo { return { status: 'ready', voices: ['am_eric'], defaultVoice: 'am_eric', device: 'test', rtf: 100 }; }
  onInfo(fn: () => void) { return this.listeners.add(fn); }
  async prepare() {}
  async synth(req: SynthRequest): Promise<FixedAudio> {
    this.requests.push(req);
    const n = req.words.length;
    return { url: `blob:${this.requests.length}`, starts: req.words.map((_, k) => k * 0.2), speechS: n * 0.2, audioS: n * 0.2 + 0.1, synthMs: 1, exact: true, fixedKs: 1.3 };
  }
}

describe('player (copy of KokoroVoice) with pre-rendered audio', () => {
  it('stretches from the speed the audio was made at, without asking for it again', async () => {
    (URL as unknown as { revokeObjectURL: (u: string) => void }).revokeObjectURL = () => {};
    const flush = async () => { for (let k = 0; k < 5; k++) await Promise.resolve(); };
    const words = 'One two three four five six. Seven eight nine ten eleven twelve.'.split(' ');
    const flags = new Uint8Array(words.length);
    flags[words.length - 1] = 1;
    const synth = new FixedSynth();
    const audios: FakeAudio[] = [];
    let index = 0;
    const voice = new KokoroVoice(synth, {
      index: () => index, setIndex: (i) => { index = i; }, playing: () => true,
      onEnd() {}, onFailed() {}, onBlocked() {}, notify() {}, onPace() {},
    }, { get: () => undefined, set: () => {} }, {
      createAudio: () => { const a = new FakeAudio(); audios.push(a); return a as unknown as HTMLAudioElement; },
      raf: () => {},
    });
    // 600 wpm = 3.75× Kokoro speed 1; the audio was made at 1.3, so the browser stretches the rest
    voice.start({ words, flags, unitsPerWord: 1.5 }, { wpm: 600, voice: '', autoPace: false });
    await flush();
    expect(audios.find((a) => !a.paused)!.playbackRate).toBeCloseTo(3.75 / 1.3);
    expect(voice.pace().rate).toBeCloseTo(3.75 / 1.3);
    const n = synth.requests.length;
    voice.update({ wpm: 700, voice: '', autoPace: false }); // the buffered audio still suits
    await flush();
    expect(synth.requests.length).toBe(n);
    voice.stop();
  });
});
