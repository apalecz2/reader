/* What the clarity tests measured (prototypes/focal_voice/docs/clarity-tests.html):
 * Whisper base.en word error rate for every English Kokoro voice at 450/600/750 wpm
 * (Kokoro ≤1.3×, the browser stretches the rest), and each voice's own pace at 1.3×.
 * They're the defaults until a listener's own Voice Lab results replace them. */

/** Default natural voice: the clearest at speed (18% WER at 600 wpm vs af_heart's 34%). */
export const DEFAULT_KOKORO_VOICE = 'am_eric';

export interface VoiceClarity {
  /** WER, % at 450, 600 and 750 wpm. */
  wer: [number, number, number];
  /** Words per minute the voice speaks at Kokoro 1.3×. */
  nativeWpm: number;
}

const RAW = `af_alloy 7.2 23.0 59.5 254
af_aoede 10.5 30.2 66.7 255
af_bella 20.5 60.9 92.3 240
af_heart 7.7 33.5 70.7 246
af_jessica 7.7 26.5 58.8 273
af_kore 10.5 22.6 57.0 246
af_nicole 42.1 86.7 94.7 165
af_nova 9.3 22.8 55.6 263
af_river 7.2 21.6 52.1 273
af_sarah 9.1 27.0 65.8 249
af_sky 5.3 28.8 64.2 252
am_adam 9.3 26.5 63.5 256
am_echo 10.5 26.3 54.0 253
am_eric 7.9 18.1 47.9 276
am_fenrir 7.7 22.3 53.3 248
am_liam 6.0 21.6 54.2 268
am_michael 7.7 40.5 75.1 226
am_onyx 11.2 24.4 54.2 262
am_puck 7.4 23.5 53.5 258
am_santa 14.4 35.3 75.3 230
bf_alice 9.3 31.4 71.6 244
bf_emma 11.4 28.8 71.6 260
bf_isabella 10.0 33.5 75.6 256
bf_lily 6.3 24.4 61.6 246
bm_daniel 6.5 21.9 58.8 255
bm_fable 12.8 40.5 72.3 252
bm_george 11.9 34.0 72.6 221
bm_lewis 15.8 43.0 79.5 232`;

export const CLARITY: Record<string, VoiceClarity> = Object.fromEntries(RAW.split('\n').map((l) => {
  const [id, a, b, c, r] = l.trim().split(' ');
  return [id, { wer: [+a, +b, +c], nativeWpm: +r }];
}));

const AT = [450, 600, 750];

/** Measured WER (%) for a voice at a pace, interpolated; null for an untested voice. */
export function clarityAt(voice: string, wpm: number): number | null {
  const c = CLARITY[voice];
  if (!c) return null;
  if (wpm <= AT[0]) return c.wer[0] * Math.max(0.3, wpm / AT[0]); // slower is clearer; rough below the data
  for (let k = 1; k < AT.length; k++) {
    if (wpm <= AT[k]) return c.wer[k - 1] + ((wpm - AT[k - 1]) / (AT[k] - AT[k - 1])) * (c.wer[k] - c.wer[k - 1]);
  }
  return Math.min(100, c.wer[2] + ((wpm - 750) / 150) * (c.wer[2] - c.wer[1]));
}

/** Voices clearest first at a pace (only those in `available`, if given). */
export function rankVoices(wpm: number, available?: readonly string[]): { id: string; wer: number }[] {
  const ids = available ? available.filter((v) => v in CLARITY) : Object.keys(CLARITY);
  return ids.map((id) => ({ id, wer: clarityAt(id, wpm)! })).sort((a, b) => a.wer - b.wer);
}

/** How the set pace is split between Kokoro's own speed and the browser's stretch. */
export interface SpeedSplit {
  /** Kokoro speaks at up to this speed before the browser stretches (measured best: 1.3). */
  kokoroCap: number;
  /** The browser stretches up to this before Kokoro speeds up further (measured: 2.4). */
  stretchMax: number;
}

export const DEFAULT_SPLIT: SpeedSplit = { kokoroCap: 1.3, stretchMax: 2.4 };

/** The splits the clarity tests compared (WER at 450/600/750, base.en, af_heart). */
export const SPLITS: { id: string; label: string; split: SpeedSplit; note: string }[] = [
  { id: 'natural', label: 'Kokoro ≤1.3×, browser stretches the rest', split: DEFAULT_SPLIT, note: 'Clearest below 600 wpm (7.7 / 33.5 / 72.6%)' },
  { id: 'k18', label: 'Kokoro ≤1.8×', split: { kokoroCap: 1.8, stretchMax: 2.4 }, note: 'Tested 20.9 / 37.7 / 63.3%' },
  { id: 'k25', label: 'Kokoro ≤2.5×', split: { kokoroCap: 2.5, stretchMax: 2.4 }, note: 'Edges ahead only at 750 wpm (28.4 / 45.3 / 62.3%)' },
];
