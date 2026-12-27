/* reader-render: make a document's recording (saved speech) on this machine's GPU and store it on
 * the reader server, where every device plays it as if the browser had made it.
 *
 *   npm run render -w @reader/render -- list
 *   npm run render -w @reader/render -- <document> [options]
 *
 * <document> is an id, the start of one (6+ characters) or part of a title. Options:
 *   --cleanup <id>     the clean-up to speak (default: the one last used in the reader)
 *   --no-cleanup       the document as is
 *   --voice <id>       Kokoro voice (default am_eric)
 *   --ks <speed>       Kokoro speed (default 1.3; playback stretches it to the reader's pace)
 *   --format <f>       opus16 | opus24 | opus32 (default opus24)
 *   --backend <b>      auto | cuda | cpu | dml (default auto: CUDA, else the CPU)
 *   --jobs <n>         segments synthesized at once (default: 3 on CUDA, 1 otherwise)
 *   --from-word <n>    start here and wrap round (default 0)
 *   --limit <n>        render at most n segments this run
 *   --dry-run          show what would be rendered, change nothing
 *   --server <url>     the reader server (default $READER_SERVER)
 *
 * The defaults match a recording started in the reader with default settings, so both add to
 * the same recording. Ctrl-C stops after the segments in flight; run again to resume. */
import { parseArgs } from 'node:util';
import type { SkipMapJSON } from '@reader/core';
import { DEFAULT_KOKORO_VOICE } from '@reader/voice/src/clarity';
import { RemoteSegmentStore } from '@reader/voice/src/saved/remote';
import { normalizeKs } from '@reader/voice/src/saved/store';
import type { SavedFormat } from '@reader/voice/src/saved/codec';
import { ChromeHost } from './chrome/host';
import { resolveDoc } from './doc';
import { FileStyles, MODEL_FILE, modelFile } from './models';
import { renderRecording, todoList, type Progress } from './pipeline';
import { createRunner, DEFAULT_JOBS, type BackendChoice } from './runners';
import { ReaderServer } from './server';
import { createCore, createPhonemizer } from './voice';

const FORMATS = ['opus16', 'opus24', 'opus32'] as const;
/** Share of an existing recording's stored keys that must be in this reading (the rest can be
 *  segments the reader stored before a clean-up change, which it later prunes). */
const KEY_MATCH_MIN = 0.9;

const { values: a, positionals } = parseArgs({
  allowPositionals: true,
  options: {
    cleanup: { type: 'string' },
    'no-cleanup': { type: 'boolean', default: false },
    voice: { type: 'string', default: DEFAULT_KOKORO_VOICE },
    ks: { type: 'string', default: '1.3' },
    format: { type: 'string', default: 'opus24' },
    backend: { type: 'string', default: 'auto' },
    jobs: { type: 'string' },
    'from-word': { type: 'string', default: '0' },
    limit: { type: 'string' },
    'dry-run': { type: 'boolean', default: false },
    server: { type: 'string', default: process.env.READER_SERVER },
    help: { type: 'boolean', short: 'h', default: false },
  },
});

const log = (s = '') => console.log(s);
const fail = (s: string): never => { console.error(`error: ${s}`); process.exit(1); };
const mins = (ms: number) => (ms < 60_000 ? `${Math.round(ms / 1000)} s` : `${Math.floor(ms / 60_000)} min ${Math.round((ms % 60_000) / 1000)} s`);

async function list(server: ReaderServer) {
  const docs = await server.documents();
  for (const d of docs) {
    log(`${d.id.slice(0, 12)}  ${d.title || d.name}  (${d.kind}, ${d.words.toLocaleString()} words)`);
    for (const c of d.cleanups) log(`    clean-up  ${c.id}  ${c.name} · ${c.marks} marks${c.id === d.lastCleanupId ? ' · last used' : ''}`);
    for (const r of d.recordings) {
      const pct = r.segments ? ` · ${Math.round((100 * r.stored) / r.segments)}%` : '';
      log(`    recording ${r.voice} ×${r.ks} ${r.format} · ${r.cleanupId ? 'clean-up ' + r.cleanupId : 'no clean-up'} · ${r.stored} segments, ${(r.bytes / 1e6).toFixed(1)} MB${pct}`);
    }
  }
}

async function render(server: ReaderServer, q: string) {
  const format = a.format as SavedFormat;
  if (!FORMATS.includes(format as (typeof FORMATS)[number])) fail(`--format must be one of ${FORMATS.join(', ')}`);
  const ks = normalizeKs(Number(a.ks));
  if (!Number.isFinite(ks)) fail('--ks must be a number');
  const voice = a.voice!;

  const doc = resolveDoc(await server.documents(), q);
  const cleanupId = a['no-cleanup'] ? null : (a.cleanup ?? doc.lastCleanupId ?? null);
  const cleanup = cleanupId ? await server.cleanup(cleanupId) : null;
  if (cleanup && cleanup.documentId !== doc.id) fail(`clean-up ${cleanupId} belongs to another document`);
  log(`${doc.title || doc.name} · ${cleanup ? `clean-up “${cleanup.name}”` : 'no clean-up'} · ${voice} ×${ks.toFixed(2)} · ${format}`);

  const host = await ChromeHost.start();
  try {
    const file = await server.documentFile(doc.id);
    const book = await host.bookSegments(file.data, doc.name, file.type, doc.id, (cleanup?.map ?? null) as SkipMapJSON | null);
    // The player finds audio by keys made from the words it reads, so this reading must be the
    // reader's. Two checks: the library's word count (from the browser that added the document),
    // and, stronger, the keys of a recording already started in the reader.
    if (book.words !== doc.words) {
      log(`warning: this machine reads ${book.words.toLocaleString()} words in the document, the library has ${doc.words.toLocaleString()}; ` +
        'segments where the readings differ won’t be found by the player');
    }
    if (book.lost) log(`warning: ${book.lost} of ${book.marks} clean-up marks no longer match the text (the reader drops them too)`);
    const words = book.segments.reduce((n, s) => n + s.e - s.s + 1, 0);
    const existing = doc.recordings.find((r) => r.cleanupId === cleanupId && r.voice === voice && Math.abs(r.ks - ks) < 0.005 && r.format === format);
    const sizes = existing ? (await server.recording(existing.id).index()).sizes : {};
    const stored = Object.keys(sizes);
    if (stored.length) {
      const ours = new Set(book.segments.map((s) => s.key));
      const match = stored.filter((k) => ours.has(k)).length;
      const share = match / stored.length;
      log(`keys check: ${match.toLocaleString()} of the ${stored.length.toLocaleString()} segments already stored are in this reading`);
      if (share < KEY_MATCH_MIN) {
        const why = `only ${(100 * share).toFixed(0)}% of the stored segments match this reading of the document (at least ${100 * KEY_MATCH_MIN}% needed): ` +
          'this machine splits the book differently from the reader that started the recording, so the player wouldn’t find what is rendered here';
        if (a['dry-run']) log(`warning: ${why}`); else fail(`${why}. Nothing was rendered.`);
      }
    }

    if (a['dry-run']) {
      const todo = todoList(book.segments, (k) => k in sizes, Number(a['from-word']));
      const todoWords = todo.reduce((n, s) => n + s.e - s.s + 1, 0);
      log(`${book.segments.length.toLocaleString()} segments, ${words.toLocaleString()} words · ${existing ? `recording ${existing.id}` : 'no recording yet'}`);
      log(`already stored: ${book.segments.filter((s) => s.key in sizes).length.toLocaleString()} segments · to render: ${todo.length.toLocaleString()} segments, ${todoWords.toLocaleString()} words`);
      return;
    }

    const rec = await server.createRecording(doc.id, { cleanupId, voice, ks, format });
    const store = await RemoteSegmentStore.open(server.recording(rec.id), {
      bookId: doc.id, title: book.title || 'Untitled', profile: { voice: rec.voice, ks: rec.ks, format: rec.format as SavedFormat }, cache: null,
    });
    const remaining = todoList(book.segments, (k) => store.has(k));
    log(`recording ${rec.id} · ${book.segments.length.toLocaleString()} segments, ${words.toLocaleString()} words · ${remaining.length.toLocaleString()} to render`);
    if (!remaining.length) { log('nothing to do: the recording is complete'); return; }

    const model = await modelFile(a.server!, MODEL_FILE, log);
    const backend = a.backend as BackendChoice;
    const runner = await createRunner(model, backend, a.jobs ? Number(a.jobs) : undefined, log);
    const jobs = a.jobs ? Number(a.jobs) : DEFAULT_JOBS[runner.backend];
    log(`voice on ${runner.backend.toUpperCase()}, ${jobs} at once`);
    if (runner.backend === 'dml') log('warning: DirectML’s word timings drift up to 32 ms from the CPU’s (see npm run bench); prefer cuda or cpu');
    const core = createCore(await createPhonemizer(), runner, new FileStyles(a.server!));

    const stop = new AbortController();
    let stopping = false;
    process.on('SIGINT', () => {
      if (stopping) process.exit(130);
      stopping = true;
      stop.abort();
      log('\nstopping after the segments in flight (Ctrl-C again to quit now)');
    });

    const tty = process.stdout.isTTY;
    let lastLine = 0;
    const show = (p: Progress, final = false) => {
      const now = performance.now();
      if (!final && now - lastLine < (tty ? 500 : 10_000)) return;
      lastLine = now;
      const rt = p.elapsedMs ? p.audioS / (p.elapsedMs / 1000) : 0;
      const eta = p.wordsDone ? (p.elapsedMs / p.wordsDone) * (p.wordsTodo - p.wordsDone) : 0;
      const line = `${((100 * p.wordsDone) / Math.max(1, p.wordsTodo)).toFixed(1).padStart(5)}%  ${p.done}/${p.todo} segments · ${rt.toFixed(1)}× realtime · ` +
        `${Math.round((p.wordsDone / Math.max(1, p.elapsedMs)) * 60_000).toLocaleString()} words/min · ${final ? `took ${mins(p.elapsedMs)}` : `${mins(eta)} left`}` +
        (p.failed ? ` · ${p.failed} failed` : '');
      if (tty) process.stdout.write(`\r${line}\x1b[K${final ? '\n' : ''}`); else log(line);
    };

    try {
      const p = await renderRecording({
        core, host, store, all: book.segments, jobs, fromWord: Number(a['from-word']), limit: a.limit ? Number(a.limit) : undefined, signal: stop.signal,
        onProgress: (x) => show(x),
        onError: (seg, e) => { if (tty) process.stdout.write('\n'); log(`failed: words ${seg.s}–${seg.e} (“${seg.words.filter(Boolean).slice(0, 6).join(' ')}…”): ${e.message}`); },
      });
      show(p, true);
      const left = todoList(book.segments, (k) => store.has(k)).length;
      log(left ? `${left.toLocaleString()} segments still to render${stop.signal.aborted ? ' (stopped): run again to continue' : ''}` : 'the recording is complete');
    } finally {
      await runner.dispose().catch(() => {});
    }
  } finally {
    await host.close().catch(() => {});
  }
}

async function main() {
  const cmd = positionals[0];
  if (a.help || !cmd) {
    log('usage: reader-render list | reader-render <document> [--cleanup <id> | --no-cleanup] [--voice am_eric] [--ks 1.3]\n' +
      '       [--format opus24] [--backend auto|cuda|cpu|dml] [--jobs n] [--from-word n] [--limit n] [--dry-run] [--server url]');
    return;
  }
  if (!a.server) throw new Error('name the reader server: --server <url>, or set READER_SERVER');
  const server = new ReaderServer(a.server);
  if (cmd === 'list') await list(server);
  else await render(server, positionals.slice(cmd === 'render' ? 1 : 0).join(' '));
}

main().catch((e) => { console.error(`error: ${(e as Error).message ?? e}`); process.exit(1); });
