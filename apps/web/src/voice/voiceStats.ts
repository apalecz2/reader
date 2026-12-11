/* Numbers for the Voice panel: how fast the voice makes speech, and when a listener would catch up
 * with a recording in progress. Pure functions, so they can be tested. All paces are in words per
 * minute of the book's words (the reading plan's spoken words), a close stand-in for the set pace. */
import type { KokoroSegmentStat } from '@reader/voice';

/** Share of the voice's making speed that live reading can use without stalling: playback needs a
 *  margin for passages that take longer than usual, and the buffer refilling after a seek. */
export const LIVE_MARGIN = 0.85;

export interface MakingSpeed {
  /** Words made per minute of synthesis. */
  wpm: number;
  /** Seconds of audio made per second (realtime multiple). */
  xrt: number;
  /** Passages it is judged from. */
  n: number;
}

/** How fast the voice made its last few passages (cached ones cost nothing, so they don't count). */
export function makingSpeed(recent: KokoroSegmentStat[], last = 12): MakingSpeed | null {
  const made = recent.filter((r) => !r.cached && r.synthMs > 0 && r.audioS > 0).slice(-last);
  if (!made.length) return null;
  let words = 0, ms = 0, audio = 0;
  for (const r of made) { words += r.e - r.s + 1; ms += r.synthMs; audio += r.audioS; }
  return { wpm: (words / ms) * 60000, xrt: (audio / ms) * 1000, n: made.length };
}

interface Seg { s: number; e: number; key: string; silent?: boolean }

export interface RecordedAhead {
  /** Words recorded without a gap from the reading position on (the part playback can use). */
  lead: number;
  /** Words still to be read from the reading position to the end. */
  remaining: number;
  /** The recording covers everything from the reading position to the end. */
  toEnd: boolean;
}

/** How much is recorded ahead of word `index`. Silent segments (skipped by the reading plan) take no
 *  time to read and need no audio, so they neither count nor break the run. */
export function recordedAhead(segments: Seg[], has: (key: string) => boolean, index: number): RecordedAhead {
  let lead = 0, remaining = 0, gap = false;
  for (const sg of segments) {
    if (sg.e < index || sg.silent) continue;
    const words = sg.e - Math.max(sg.s, index) + 1;
    remaining += words;
    if (!gap && has(sg.key)) lead += words;
    else gap = true;
  }
  return { lead, remaining, toEnd: !gap };
}

export interface CatchUp {
  /** Listening at this pace never reaches the end of what is recorded. */
  never: boolean;
  /** Minutes until playback reaches the unrecorded part (when it would). */
  inMin: number | null;
  /** Minutes to wait before listening so it never catches up (0 = can start now). */
  waitMin: number;
}

/** When listening at `listenWpm` would catch up with a recording growing at `recordWpm`, given a
 *  recorded `lead` and `remaining` words to read. A listener faster than the recording gains
 *  (listen − record) words a minute, but only needs to stay behind until the end of the book:
 *  waiting w minutes first adds record·w to the lead, so the wait that is just enough satisfies
 *  lead + record·w ≥ remaining·(1 − record/listen). */
export function catchUp(lead: number, remaining: number, listenWpm: number, recordWpm: number): CatchUp {
  if (lead >= remaining) return { never: true, inMin: null, waitMin: 0 };
  if (!(listenWpm > 0)) return { never: true, inMin: null, waitMin: 0 };
  if (!(recordWpm > 0)) return { never: false, inMin: lead / listenWpm, waitMin: Infinity };
  const need = remaining * (1 - recordWpm / listenWpm);
  if (listenWpm <= recordWpm || lead >= need) return { never: true, inMin: null, waitMin: 0 };
  return { never: false, inMin: lead / (listenWpm - recordWpm), waitMin: (need - lead) / recordWpm };
}

/** The fastest pace that never catches up with the recording, from here to the end:
 *  the listen pace at which the lead is just enough (solves lead = remaining·(1 − record/listen)). */
export function maxListenWpm(lead: number, remaining: number, recordWpm: number): number {
  if (lead >= remaining) return Infinity;
  if (!(recordWpm > 0)) return 0;
  return (recordWpm * remaining) / (remaining - lead);
}
