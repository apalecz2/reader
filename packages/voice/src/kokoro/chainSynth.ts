/* Several synthesizers as one, in order of preference: a segment that fails on one is
 * made by the next (the voice equivalent of tts.py's accelerator → CPU fallback). */
import { Listeners, OfflineError, StaleError, type SynthAudio, type SynthInfo, type SynthOptions, type SynthRequest, type Synthesizer } from './synth';

const failed = (s: Synthesizer) => ['unavailable', 'error', 'offline'].includes(s.info().status);

export class ChainSynth implements Synthesizer {
  private listeners = new Listeners();
  private unsubs: (() => void)[];

  constructor(readonly id: string, readonly label: string, private list: Synthesizer[]) {
    this.unsubs = list.map((s) => s.onInfo(() => this.listeners.emit()));
  }

  /** The synthesizer currently in use: the first ready one, else the first still loading. */
  current(): Synthesizer {
    return this.list.find((s) => s.info().status === 'ready') || this.list.find((s) => !failed(s)) || this.list[0];
  }

  info(): SynthInfo { return this.current().info(); }
  parts(): Synthesizer[] { return this.list; }
  onInfo(fn: () => void) { return this.listeners.add(fn); }

  async prepare(): Promise<void> {
    for (const s of this.list) {
      await s.prepare();
      if (s.info().status === 'ready') return;
    }
  }

  /** A passage that fails on one source is tried on the next. If every source is out of action
   *  (offline, or couldn't load), the error is offline with the main source's reason: a backup
   *  that isn't running shouldn't hide why the main one failed. */
  async synth(req: SynthRequest, opts: SynthOptions): Promise<SynthAudio> {
    const errors: (Error & { offline?: boolean })[] = [];
    for (const s of this.list) {
      if (failed(s) && s !== this.list[this.list.length - 1]) continue;
      if (s.info().status !== 'ready' && s !== this.current()) continue;
      try {
        return await s.synth(req, opts);
      } catch (e) {
        if (e instanceof StaleError) throw e;
        errors.push(e as Error);
        console.warn(`${s.label} failed on a passage (${(e as Error).message}); trying the next voice source`);
      }
    }
    const passage = errors.find((e) => !e.offline);
    if (passage) throw passage;
    const main = this.list[0].info();
    throw new OfflineError((failed(this.list[0]) && main.error) || errors[0]?.message || 'The natural voice isn’t available right now.');
  }

  unload(): void {
    for (const s of this.list) s.unload?.();
  }

  dispose(): void {
    for (const u of this.unsubs) u();
    for (const s of this.list) s.dispose?.();
  }
}
