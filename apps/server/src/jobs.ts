/* Long-running work as jobs: create → queued → running → done | error | cancelled.
 * Every event is kept (in memory, Phase 3) so a client that reconnects replays from
 * its Last-Event-ID. AI cleaning uses this now; voice rendering and summaries later. */
import { randomUUID } from 'node:crypto';
import type { JobEvent, JobInfo, JobState, TaskId } from '@reader/shared';

/** A counting semaphore: at most `n` holders at once, FIFO. */
export class Semaphore {
  private waiting: (() => void)[] = [];
  private held = 0;
  constructor(private n: number) {}
  get active() { return this.held; }
  get queued() { return this.waiting.length; }
  async acquire(signal?: AbortSignal): Promise<() => void> {
    if (this.held >= this.n) {
      await new Promise<void>((resolve, reject) => {
        const go = () => { signal?.removeEventListener('abort', onAbort); resolve(); };
        const onAbort = () => { this.waiting = this.waiting.filter((f) => f !== go); reject(signal!.reason ?? new Error('aborted')); };
        this.waiting.push(go);
        signal?.addEventListener('abort', onAbort, { once: true });
      });
    }
    this.held++;
    let released = false;
    return () => {
      if (released) return;
      released = true;
      this.held--;
      this.waiting.shift()?.();
    };
  }
}

export interface StoredEvent { id: number; event: JobEvent }

export class Job {
  readonly id = randomUUID();
  readonly created = Date.now();
  state: JobState = 'queued';
  error?: string;
  result?: unknown;
  finishedAt?: number;
  readonly controller = new AbortController();
  readonly events: StoredEvent[] = [];
  private listeners = new Set<(e: StoredEvent) => void>();

  constructor(readonly task: TaskId) {}

  get finished() { return this.state === 'done' || this.state === 'error' || this.state === 'cancelled'; }

  emit(event: JobEvent): void {
    const e = { id: this.events.length + 1, event };
    this.events.push(e);
    for (const fn of this.listeners) fn(e);
  }

  /** Events after `afterId`, then live ones. Returns an unsubscribe function. */
  subscribe(afterId: number, fn: (e: StoredEvent) => void): () => void {
    for (const e of this.events) if (e.id > afterId) fn(e);
    this.listeners.add(fn);
    return () => { this.listeners.delete(fn); };
  }

  info(): JobInfo {
    return { id: this.id, task: this.task, state: this.state, created: this.created, error: this.error, result: this.state === 'done' ? this.result : undefined };
  }
}

export interface RunJob {
  /** Extra limits (e.g. one call to a shared service at a time), acquired after the global slot. */
  limits?: Semaphore[];
  run(job: Job, signal: AbortSignal): Promise<unknown>;
}

export class JobManager {
  private jobs = new Map<string, Job>();
  private slots: Semaphore;
  private sweeper: ReturnType<typeof setInterval>;

  constructor(concurrency: number, private ttlMs: number) {
    this.slots = new Semaphore(concurrency);
    this.sweeper = setInterval(() => this.sweep(), 60_000);
    this.sweeper.unref?.();
  }

  get(id: string): Job | undefined { return this.jobs.get(id); }
  get size() { return this.jobs.size; }

  start(task: TaskId, spec: RunJob): Job {
    const job = new Job(task);
    this.jobs.set(job.id, job);
    job.emit({ type: 'state', state: 'queued' });
    void this.execute(job, spec);
    return job;
  }

  private async execute(job: Job, spec: RunJob) {
    const releases: (() => void)[] = [];
    const signal = job.controller.signal;
    try {
      releases.push(await this.slots.acquire(signal));
      for (const s of spec.limits ?? []) releases.push(await s.acquire(signal));
      if (signal.aborted) throw signal.reason;
      job.state = 'running';
      job.emit({ type: 'state', state: 'running' });
      job.result = await spec.run(job, signal);
      if (signal.aborted) throw signal.reason;
      job.state = 'done';
      job.emit({ type: 'done', result: job.result });
    } catch (e) {
      if (signal.aborted) {
        job.state = 'cancelled';
        job.emit({ type: 'cancelled' });
      } else {
        job.state = 'error';
        job.error = (e as Error)?.message || String(e);
        job.emit({ type: 'error', message: job.error });
      }
    } finally {
      job.finishedAt = Date.now();
      for (const r of releases.reverse()) r();
    }
  }

  cancel(id: string): boolean {
    const job = this.jobs.get(id);
    if (!job || job.finished) return false;
    job.controller.abort(new Error('cancelled'));
    return true;
  }

  private sweep() {
    const now = Date.now();
    for (const [id, j] of this.jobs) if (j.finishedAt && now - j.finishedAt > this.ttlMs) this.jobs.delete(id);
  }

  close() {
    clearInterval(this.sweeper);
    for (const j of this.jobs.values()) if (!j.finished) j.controller.abort(new Error('server stopping'));
  }
}
