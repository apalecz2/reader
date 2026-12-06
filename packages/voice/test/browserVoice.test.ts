/* BrowserVoice against a scripted fake of the Web Speech API. */
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { BrowserVoice, type CalibrationStore, type VoiceCalibration, type VoiceHost } from '../src';

class FakeUtterance {
  voice: any = null; lang = ''; rate = 1;
  onstart: any; onboundary: any; onend: any; onerror: any;
  constructor(public text: string) {}
}

/** Speaks instantly-ish: start, one boundary per word, end. `stallOn` never finishes texts containing it. */
class FakeSynth {
  speaking = false; pending = false; paused = false;
  spoken: string[] = [];
  stallOn: string | null = null;
  private gen = 0;
  getVoices() { return [{ name: 'Fake', lang: 'en-US', localService: true, default: true }] as any; }
  addEventListener() {}
  removeEventListener() {}
  cancel() { this.gen++; this.speaking = false; }
  resume() {}
  speak(u: FakeUtterance) {
    const g = this.gen;
    this.spoken.push(u.text);
    this.speaking = true;
    const stall = this.stallOn && u.text.includes(this.stallOn);
    setTimeout(() => {
      if (g !== this.gen) return;
      u.onstart?.({});
      if (stall) return;
      let idx = 0;
      for (const w of u.text.split(' ')) {
        if (w) u.onboundary?.({ name: 'word', charIndex: idx });
        idx += w.length + 1;
      }
      this.speaking = false;
      u.onend?.({});
    }, 1);
  }
}

beforeAll(() => { (globalThis as any).SpeechSynthesisUtterance = FakeUtterance; });

function memCal(): CalibrationStore & { data: Record<string, VoiceCalibration | undefined> } {
  const data: Record<string, VoiceCalibration | undefined> = {};
  return { data, get: (k) => data[k], set: (k, v) => { data[k] = v; } };
}

function makeHost(n: number) {
  const state = { index: 0, playing: true, ended: false, failed: '' as string, seen: [] as number[] };
  const host: VoiceHost = {
    index: () => state.index,
    setIndex: (i) => { state.index = i; state.seen.push(i); },
    playing: () => state.playing,
    onEnd: () => { state.ended = true; state.playing = false; },
    onFailed: (m) => { state.failed = m; state.playing = false; },
    onBlocked: () => {},
    notify: () => {},
    onPace: () => {},
  };
  return { state, host, n };
}

const until = async (cond: () => boolean, ms = 3000) => {
  const t0 = Date.now();
  while (!cond()) {
    if (Date.now() - t0 > ms) throw new Error('timed out');
    await new Promise((r) => setTimeout(r, 2));
  }
};

/** Run fake time forward until cond holds. */
const advanceUntil = async (cond: () => boolean, maxMs = 120000) => {
  for (let t = 0; t < maxMs && !cond(); t += 50) await vi.advanceTimersByTimeAsync(50);
  if (!cond()) throw new Error('condition not reached');
};

let engine: BrowserVoice | null = null;
afterEach(() => { engine?.stop(); vi.useRealTimers(); });

describe('BrowserVoice', () => {
  const words = Array.from({ length: 40 }, (_, i) => (i % 13 === 12 ? `word${i}.` : `word${i}`));
  const flags = new Uint8Array(40);
  flags[19] = 1; // paragraph end
  const source = { words, flags, lang: 'en', unitsPerWord: 1.5 };

  it('reads through the book in chunks, following word events, to the end', async () => {
    const synth = new FakeSynth();
    const { state, host } = makeHost(words.length);
    engine = new BrowserVoice(host, memCal(), synth as any);
    engine.start(source, { wpm: 300, voice: '', autoPace: true });
    await until(() => state.ended);
    expect(state.index).toBe(39);
    // chunks break at the paragraph end (word 19) and at sentence ends after ≥12 words
    expect(synth.spoken[0].trim().split(' ').at(-1)).toBe('word12.');
    expect(synth.spoken.some((t) => t.trim().endsWith('word19'))).toBe(true);
    // every word was shown, in order
    const uniq = [...new Set(state.seen)];
    expect(uniq).toEqual([...uniq].sort((a, b) => a - b));
  });

  it('recovers from a stalled utterance by skipping the word and continuing', async () => {
    const synth = new FakeSynth();
    synth.stallOn = 'word0 ';
    const { state, host } = makeHost(words.length);
    engine = new BrowserVoice(host, memCal(), synth as any);
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date', 'performance'] });
    engine.start(source, { wpm: 300, voice: '', autoPace: true });
    // the watchdog fires after the warm-up allowance; then it skips word 0 and carries on
    await advanceUntil(() => state.ended);
    expect(state.failed).toBe('');
    expect(engine.report()).toContain('recover');
  });

  it('gives up after repeated stalls and reports failure', async () => {
    const synth = new FakeSynth();
    synth.stallOn = 'word';
    const { state, host } = makeHost(words.length);
    engine = new BrowserVoice(host, memCal(), synth as any);
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date', 'performance'] });
    engine.start(source, { wpm: 300, voice: '', autoPace: true });
    await advanceUntil(() => !!state.failed);
    expect(state.failed).toMatch(/turned off/);
    expect(state.index).toBe(2); // skipped two words, then gave up on the third stall
  });
});
