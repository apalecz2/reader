/* Worker entry for Kokoro in the browser (see @reader/voice/kokoro-worker). */
import { serveKokoroWorker } from '@reader/voice/kokoro-worker';

serveKokoroWorker(self as unknown as Parameters<typeof serveKokoroWorker>[0]);
