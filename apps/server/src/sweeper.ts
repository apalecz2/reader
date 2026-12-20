/* Deletes blobs queued in reader.blob_deletions (library.ts writes them with the rows they
 * belonged to). Runs every 30 s and right after a deletion. Each instance takes a batch with
 * FOR UPDATE SKIP LOCKED, so several instances share the work without deleting twice; a write
 * of a key waits on that lock (library.cancelDeletion), so a key re-uploaded meanwhile survives.
 * A key that keeps failing is retried on later rounds, and given up after 20 tries (logged). */
import type { FastifyBaseLogger } from 'fastify';
import type { BlobStore } from './blobs';
import type { Db } from './db';

const BATCH = 100;
const MAX_TRIES = 20;

export class Sweeper {
  private timer: ReturnType<typeof setInterval> | undefined;
  private running: Promise<void> | null = null;
  private again = false;
  private stopped = false;

  constructor(private db: Db, private blobs: BlobStore, private log: FastifyBaseLogger, intervalMs = 30_000) {
    this.timer = setInterval(() => this.kick(), intervalMs);
    this.timer.unref?.();
  }

  /** Run soon (coalesced). */
  kick(): void {
    if (this.stopped) return;
    if (this.running) { this.again = true; return; }
    this.running = this.drain().catch((e) => this.log.warn({ err: e }, 'blob sweeper')).finally(() => {
      this.running = null;
      if (this.again) { this.again = false; this.kick(); }
    });
  }

  /** Wait for the current round (tests, shutdown). */
  async idle(): Promise<void> {
    while (this.running) await this.running;
  }

  private async drain(): Promise<void> {
    for (;;) {
      const n = await this.db.tx(async (q) => {
        const rows = await q.query<{ id: number; key: string; tries: number }>(
          'SELECT id, key, tries FROM reader.blob_deletions WHERE tries < $1 AND at <= $3 ORDER BY id LIMIT $2 FOR UPDATE SKIP LOCKED', [MAX_TRIES, BATCH, Date.now()]);
        const done: number[] = [], failed: number[] = [];
        for (let i = 0; i < rows.length; i += 8) {
          await Promise.all(rows.slice(i, i + 8).map(async (r) => {
            try { await this.blobs.delete(r.key); done.push(r.id); } catch (e) {
              failed.push(r.id);
              if (r.tries + 1 >= MAX_TRIES) this.log.error({ err: e, key: r.key }, 'blob sweeper: giving up on a key');
            }
          }));
        }
        if (done.length) await q.query('DELETE FROM reader.blob_deletions WHERE id IN (SELECT json_array_elements_text($1::json)::bigint)', [JSON.stringify(done)]);
        if (failed.length) await q.query('UPDATE reader.blob_deletions SET tries = tries + 1 WHERE id IN (SELECT json_array_elements_text($1::json)::bigint)', [JSON.stringify(failed)]);
        return { taken: rows.length, done: done.length };
      });
      if (n.taken < BATCH || !n.done || this.stopped) return;
    }
  }

  async stop(): Promise<void> {
    this.stopped = true;
    clearInterval(this.timer);
    await this.idle();
  }
}
