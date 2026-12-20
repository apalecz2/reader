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

  constructor(readonly task: TaskId, readonly owner: string) {}

  /** Clients following its events right now. */
  get watchers() { return this.listeners.size; }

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
  run(job: Job, signal: AbortSignal): Promise<unknown>;
}

export class JobManager {
  private jobs = new Map<string, Job>();
  private slots: Semaphore;
  private sweeper: ReturnType<typeof setInterval>;

  constructor(concurrency: number, private ttlMs: number, private abandonMs: number) {
    this.slots = new Semaphore(concurrency);
    this.sweeper = setInterval(() => this.sweep(), 60_000);
    this.sweeper.unref?.();
  }

  /** A job, if it is `owner`'s. */
  get(id: string, owner: string): Job | undefined {
    const j = this.jobs.get(id);
    return j?.owner === owner ? j : undefined;
  }

  start(task: TaskId, owner: string, spec: RunJob): Job {
    const job = new Job(task, owner);
    this.jobs.set(job.id, job);
    job.emit({ type: 'state', state: 'queued' });
    void this.execute(job, spec);
    return job;
  }

  private async execute(job: Job, spec: RunJob) {
    let release: (() => void) | undefined;
    const signal = job.controller.signal;
    try {
      release = await this.slots.acquire(signal);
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
      release?.();
    }
  }

  cancel(id: string): boolean {
    const job = this.jobs.get(id);
    if (!job || job.finished) return false;
    job.controller.abort(new Error('cancelled'));
    return true;
  }

  /** A client stopped following a job: cancel it if nobody follows it again soon (only the
   * browser keeps a run's marks, so finishing it unwatched would waste the plan's limits). */
  left(job: Job): void {
    setTimeout(() => { if (!job.finished && !job.watchers) this.cancel(job.id); }, this.abandonMs).unref?.();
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
