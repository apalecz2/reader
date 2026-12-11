/* Keeping a recording gentle on the device.
 *
 * A browser can't reserve a share of the GPU or CPU for other apps, and a GPU job that is
 * running can't be interrupted: while Kokoro works, the screen (the browser's compositor,
 * often the whole window server) waits for it. Recording runs the model back to back for
 * hours, so left alone it keeps the GPU close to 100% busy and the computer feels frozen.
 *
 * So the renderer rests between segments, in proportion to how long each one took: at a
 * duty of 0.35 the model works about a third of the time and the gaps go to everything else.
 * When the device seems strained it rests longer. Two signs of strain:
 *  - the operating system says the CPU is under pressure (Compute Pressure API, from the app);
 *  - segments take much longer than usual for their length (something else wants the GPU).
 * Listening catches up with a recording only by asking for a segment (Renderer.want), and
 * that skips the rest, so pacing never makes a listener wait. */

export type RenderLoad = 'gentle' | 'balanced' | 'full';

/** Share of the time the model works when the device isn't strained. */
export const RENDER_DUTY: Record<RenderLoad, number> = { gentle: 0.35, balanced: 0.65, full: 1 };

/** How strained the device seems: 0 fine, 1 busy, 2 struggling. */
export type Strain = 0 | 1 | 2;

export interface Pace {
  /** Rest this long before the next segment (ms). */
  restMs: number;
  strain: Strain;
}

export interface PacerOptions {
  load: () => RenderLoad;
  /** Rest longer when the device seems strained. */
  adaptive: () => boolean;
  /** Strain the system reports (CPU pressure); none if the browser can't tell. */
  pressure?: () => Strain;
}

/** Longest single rest (ms): recording never stalls for long, even on a struggling device. */
export const MAX_REST_MS = 30_000;
/** Recent segments the usual speed is judged from. */
const WINDOW = 40;
/** Segments needed before a slowdown is believed. */
const MIN_SAMPLES = 5;
/** This much slower than usual, per second of speech: busy; and struggling. */
const SLOW = 1.6;
const VERY_SLOW = 2.5;
/** Shorter segments are mostly fixed overhead, so their speed says little. */
const MIN_AUDIO_S = 0.5;

export class Pacer {
  /** Work ms per second of speech, recent segments. */
  private rates: number[] = [];
  /** Smoothed recent rate (one slow segment isn't strain). */
  private recent = 0;

  constructor(private opts: PacerOptions) {}

  /** A segment took `workMs` to make `audioS` seconds of speech: how long to rest before the next. */
  next(workMs: number, audioS: number): Pace {
    const slow = this.observe(workMs, audioS);
    const strain: Strain = this.opts.adaptive() ? (Math.max(slow, this.opts.pressure?.() ?? 0) as Strain) : 0;
    const duty = RENDER_DUTY[this.opts.load()] ?? RENDER_DUTY.gentle;
    let rest = (workMs * (1 - duty)) / duty;
    // strained: rest longer, and at least as long as the work even at full speed
    if (strain) rest = Math.max(rest * (strain === 2 ? 4 : 2), workMs * strain);
    return { restMs: Math.min(MAX_REST_MS, Math.max(0, Math.round(rest))), strain };
  }

  private observe(workMs: number, audioS: number): Strain {
    if (!(audioS >= MIN_AUDIO_S) || !(workMs > 0)) return 0;
    const rate = workMs / audioS;
    this.recent = this.recent ? (this.recent + rate) / 2 : rate;
    const usual = usualRate(this.rates);
    this.rates.push(rate);
    if (this.rates.length > WINDOW) this.rates.shift();
    if (usual == null) return 0;
    return this.recent > usual * VERY_SLOW ? 2 : this.recent > usual * SLOW ? 1 : 0;
  }
}

/** The usual rate: a low quantile, so a stretch of slow segments doesn't become the norm. */
function usualRate(rates: number[]): number | null {
  if (rates.length < MIN_SAMPLES) return null;
  const sorted = [...rates].sort((a, b) => a - b);
  return sorted[Math.floor(sorted.length * 0.25)];
}
