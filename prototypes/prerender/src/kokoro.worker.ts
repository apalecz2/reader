/* Worker entry for Kokoro in the browser (copy of apps/web/src/voice/kokoro.worker.ts). */
import { serveKokoroWorker } from '@reader/voice/kokoro-worker';

serveKokoroWorker(self as unknown as Parameters<typeof serveKokoroWorker>[0]);
