/* Picking a model runner. `auto` tries CUDA (fastest by far on NVIDIA), then the CPU.
 *
 * DirectML is only there on request: it re-plans the graph on every new input shape (about
 * 4× realtime, no faster than the CPU here) and its word starts miss the CPU's by up to 32 ms,
 * over the 10 ms gate. CUDA measured 18.7× realtime with 3 jobs, worst 5.4 ms (`npm run bench`). */
import type { ModelRunner } from '@reader/voice/src/kokoro/core';
import { OrtNodeRunner } from './ortNode';
import { PyCudaRunner } from './pyCuda';

export type Backend = 'cuda' | 'dml' | 'cpu';
export type BackendChoice = Backend | 'auto';

export interface Runner extends ModelRunner {
  readonly backend: Backend;
  dispose(): Promise<void>;
}

/** Concurrent runs that keep each backend busy (measured on an RTX 2060 Super; more didn't help). */
export const DEFAULT_JOBS: Record<Backend, number> = { cuda: 3, dml: 1, cpu: 1 };

export async function createRunner(model: string, choice: BackendChoice, jobs?: number, log = (_: string) => {}): Promise<Runner> {
  const order: Backend[] = choice === 'auto' ? ['cuda', 'cpu'] : [choice];
  let last: Error | null = null;
  for (const b of order) {
    try {
      if (b === 'cuda') {
        const r = await PyCudaRunner.create(model, { jobs: jobs ?? DEFAULT_JOBS.cuda });
        return Object.assign(r, { backend: 'cuda' as const });
      }
      return await OrtNodeRunner.create(model, b);
    } catch (e) {
      last = e as Error;
      if (choice === 'auto') log(`${b}: unavailable (${last.message.split('\n')[0]})`);
    }
  }
  throw last ?? new Error('no backend');
}
