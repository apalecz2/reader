/* Comprehension at speed: scoring a listener's or reader's checks, finding the
 * fastest pace they still follow (their ceiling), and the training ramp. Used by the
 * Voice Lab; pure so it can be tested and reused (later: server-side quizzes). */

const tokens = (s: string) => s.toLowerCase().replace(/[’‘]/g, "'").split(/[^\p{L}\p{N}']+/u)
  .map((w) => w.replace(/^'+|'+$/g, '')).filter(Boolean);

/** Word-level edit distance between two token lists. */
function editDistance(a: string[], b: string[]): number {
  let prev = Array.from({ length: b.length + 1 }, (_, j) => j);
  for (let i = 1; i <= a.length; i++) {
    const cur = [i];
    for (let j = 1; j <= b.length; j++) {
      cur[j] = Math.min(prev[j] + 1, cur[j - 1] + 1, prev[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
    }
    prev = cur;
  }
  return prev[b.length];
}

/** Word error rate of `heard` against `reference` (0 = perfect; can exceed 1). */
export function wordErrorRate(reference: string, heard: string): number {
  const r = tokens(reference);
  if (!r.length) return 0;
  return editDistance(r, tokens(heard)) / r.length;
}

/** Dictation score: 1 − WER, floored at 0. */
export function wordAccuracy(reference: string, typed: string): number {
  return Math.max(0, 1 - wordErrorRate(reference, typed));
}

export interface SpeedPoint {
  /** Target pace, words per minute. */
  wpm: number;
  /** Comprehension at that pace, 0…1. */
  score: number;
}

/** The fastest pace still followed: scores at or above `threshold`. One dip below is
 *  forgiven if the next pace passes again; the ceiling is interpolated between the
 *  last passing pace and the first failing one. null = failed even the slowest pace. */
export function ceilingWpm(points: SpeedPoint[], threshold = 0.7): number | null {
  const ps = [...points].sort((a, b) => a.wpm - b.wpm);
  let last: SpeedPoint | null = null;
  for (let k = 0; k < ps.length; k++) {
    const p = ps[k];
    if (p.score >= threshold) { last = p; continue; }
    const next = ps[k + 1];
    if (next && next.score >= threshold) continue; // a single dip
    if (!last) return null;
    const t = (last.score - threshold) / Math.max(1e-9, last.score - p.score);
    return Math.round((last.wpm + t * (p.wpm - last.wpm)) / 5) * 5;
  }
  return last ? last.wpm : null;
}

/** Score at a pace, interpolated from measured points (null when there are none). */
export function scoreAt(points: SpeedPoint[], wpm: number): number | null {
  const ps = [...points].sort((a, b) => a.wpm - b.wpm);
  if (!ps.length) return null;
  if (wpm <= ps[0].wpm) return ps[0].score;
  for (let k = 1; k < ps.length; k++) {
    if (wpm <= ps[k].wpm) {
      const a = ps[k - 1], b = ps[k];
      return a.score + ((wpm - a.wpm) / (b.wpm - a.wpm)) * (b.score - a.score);
    }
  }
  return ps[ps.length - 1].score;
}

/** A comfortable everyday pace below the ceiling. */
export const comfortableWpm = (ceiling: number) => Math.max(100, Math.round((ceiling * 0.85) / 25) * 25);

export interface SpeedRamp {
  from: number;
  to: number;
  /** Minutes of reading to get from `from` to `to`. */
  minutes: number;
}

/** Training ramp: the pace after `playedMs` of reading. */
export function rampWpm(r: SpeedRamp, playedMs: number): number {
  const t = r.minutes > 0 ? Math.min(1, Math.max(0, playedMs / (r.minutes * 60000))) : 1;
  return Math.round((r.from + (r.to - r.from) * t) / 5) * 5;
}
