/* Holding the set pace. An engine picks its rate from a model of the voice (how fast it speaks
 * at rate 1), but what the listener hears also depends on things that model never sees: the
 * gap while one clip hands over to the next, how a rendering path trims its audio, a passage
 * that runs denser or sparser than average. PaceTrim compares what was delivered against the
 * wall clock (pauses included, so they count against the pace) with what the set pace asked
 * for, and gives the multiplier that closes the difference.
 *
 * Each observation is divided by the trim in force while it played, so this estimates a fixed
 * property of the playback rather than feeding back on itself: it can't oscillate, and a
 * change of set pace doesn't upset it. */

/** Averaging window (ms of listening). */
const TAU_MS = 40_000;
/** Weight of the starting guess (no correction), so the first passage alone can't swing it. */
const PRIOR_MS = 4_000;
const MIN = 0.6, MAX = 1.6;

export class PaceTrim {
  /** Delivered, as ms it would take at the set pace with no trim (decayed). */
  private got = PRIOR_MS;
  /** Wall ms it actually took (decayed). */
  private spent = PRIOR_MS;

  /** Multiplier for the rate the voice model asks for. */
  get value(): number {
    return Math.max(MIN, Math.min(MAX, this.spent / this.got));
  }

  /** `units` (syllables) played in `ms` of wall time at `targetUpm`, with `trim` applied. */
  observe(units: number, ms: number, targetUpm: number, trim: number): void {
    if (!(units >= 3 && ms >= 400 && targetUpm > 0 && trim > 0)) return;
    const d = Math.exp(-ms / TAU_MS);
    this.got = this.got * d + (units * 60000) / (targetUpm * trim);
    this.spent = this.spent * d + ms;
  }

  reset(): void { this.got = this.spent = PRIOR_MS; }
}
