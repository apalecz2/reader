/* reader-render check: re-render segments a browser already stored and compare them with the
 * browser's, key by key: word starts (the 10 ms timing gate), speech length, and the Opus round
 * trip through the player's decoder. Changes nothing on the server.
 *
 *   npm run check -w @reader/render -- <document> [--n 40] [--backend auto|cuda|cpu|dml] [--cleanup id|--no-cleanup]
 *                                     [--voice am_eric] [--ks 1.3] [--format opus24] [--server url] */
import { parseArgs } from 'node:util';
import type { SkipMapJSON } from '@reader/core';
import { DEFAULT_KOKORO_VOICE } from '@reader/voice/src/clarity';
import { SAMPLE_RATE } from '@reader/voice/src/kokoro/timing';
import { normalizeKs, unpackSegment } from '@reader/voice/src/saved/store';
import type { SavedFormat } from '@reader/voice/src/saved/codec';
import { ChromeHost, toInt16 } from './chrome/host';
import { resolveDoc } from './doc';
import { FileStyles, MODEL_FILE, modelFile } from './models';
import { createRunner, type BackendChoice } from './runners';
import { ReaderServer } from './server';
import { createCore, createPhonemizer } from './voice';

const GATE_MS = 10;

const { values: a, positionals } = parseArgs({
  allowPositionals: true,
  options: {
    n: { type: 'string', default: '40' },
    backend: { type: 'string', default: 'auto' },
    cleanup: { type: 'string' },
    'no-cleanup': { type: 'boolean', default: false },
    voice: { type: 'string', default: DEFAULT_KOKORO_VOICE },
    ks: { type: 'string', default: '1.3' },
    format: { type: 'string', default: 'opus24' },
    server: { type: 'string', default: process.env.READER_SERVER },
  },
});

async function main() {
  if (!a.server) throw new Error('name the reader server: --server <url>, or set READER_SERVER');
  const server = new ReaderServer(a.server);
  const doc = resolveDoc(await server.documents(), positionals.join(' '));
  const cleanupId = a['no-cleanup'] ? null : (a.cleanup ?? doc.lastCleanupId ?? null);
  const ks = normalizeKs(Number(a.ks));
  const format = a.format as SavedFormat;
  const rec = doc.recordings.find((r) => r.cleanupId === cleanupId && r.voice === a.voice && Math.abs(r.ks - ks) < 0.005 && r.format === format);
  if (!rec) throw new Error('no recording with these settings to compare with');
  const remote = server.recording(rec.id);
  const idx = await remote.index();
  const meta = idx.meta as { description?: string } | null;
  const description = meta?.description ? new Uint8Array(Buffer.from(meta.description, 'base64')) : undefined;

  const host = await ChromeHost.start();
  const runner = await createRunner(await modelFile(a.server!, MODEL_FILE), a.backend as BackendChoice, 1);
  try {
    const cleanup = cleanupId ? await server.cleanup(cleanupId) : null;
    const file = await server.documentFile(doc.id);
    const book = await host.bookSegments(file.data, doc.name, file.type, doc.id, (cleanup?.map ?? null) as SkipMapJSON | null);
    const stored = book.segments.filter((s) => s.key in idx.sizes);
    const n = Math.min(Number(a.n), stored.length);
    const pick = Array.from({ length: n }, (_, i) => stored[Math.floor((i * stored.length) / n)]);
    const core = createCore(await createPhonemizer(), runner, new FileStyles(a.server!));
    console.log(`${doc.title}: comparing ${n} of ${stored.length} stored segments with ${runner.backend.toUpperCase()}`);

    let worst = 0, over = 0, wordsN = 0, lenWorst = 0, opusWorst = 0;
    for (const seg of pick) {
      const theirs = unpackSegment((await remote.get(seg.key))!.buffer as ArrayBuffer);
      const r = await core.synth(seg.words, a.voice!, ks, 0);
      // as stored: whole ms
      const ours = r.starts.map((t) => Math.round(t * 1000));
      ours.forEach((t, k) => {
        const d = Math.abs(t - theirs.starts[k] * 1000);
        worst = Math.max(worst, d); wordsN++;
        if (d > GATE_MS) over++;
      });
      lenWorst = Math.max(lenWorst, Math.abs(r.speechS - theirs.speechS) * 1000);
      // our Opus through the player's decoder: the same length as the browser's segment decodes to
      const pcm = r.audio.subarray(0, Math.round(r.speechS * SAMPLE_RATE));
      const enc = await host.encode(toInt16(pcm), format);
      const [dOurs, dTheirs] = await Promise.all([
        host.decode(enc.packets, pcm.length, format, enc.description),
        host.decode(theirs.packets, theirs.samples, format, description),
      ]);
      opusWorst = Math.max(opusWorst, Math.abs(dOurs.pcm.length - Math.round((pcm.length / SAMPLE_RATE) * dOurs.rate)), Math.abs(dTheirs.pcm.length - Math.round((theirs.samples / SAMPLE_RATE) * dTheirs.rate)));
    }
    console.log(`word starts: worst ${worst.toFixed(0)} ms, ${over}/${wordsN} words over ${GATE_MS} ms`);
    console.log(`speech length: worst difference ${lenWorst.toFixed(1)} ms`);
    console.log(`decoded length: worst ${opusWorst} samples off`);
    console.log(over ? 'FAIL: word timings differ from the browser’s' : 'PASS: matches the browser’s recording');
    process.exitCode = over ? 1 : 0;
  } finally {
    await runner.dispose().catch(() => {});
    await host.close().catch(() => {});
  }
}

main().catch((e) => { console.error(`error: ${(e as Error).message ?? e}`); process.exit(1); });
