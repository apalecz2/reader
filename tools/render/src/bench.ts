/* reader-render bench: how fast each native backend renders, and whether its word timings
 * match the CPU's (the voice spike's gate: worst word-start error under 10 ms).
 *
 *   npm run bench -w @reader/render -- [--server URL] [--backends dml,cpu] [--jobs 1,2,3] [--voice am_eric] [--ks 1.3]
 *
 * The text is the feasibility study's sample (docs/prerender-feasibility.md): the built-in
 * sample plus the Voice Lab passages, cut into segments the way the player cuts them. */
import { parseArgs } from 'node:util';
import { FLAG_PARA_END } from '@reader/core';
import { voiceSegments } from '@reader/voice/src/kokoro/segments';
import { SAMPLE_TEXT } from '../../../apps/web/src/library/sample';
import { PASSAGES } from '../../../apps/web/src/lab/passages';
import { FileStyles, MODEL_FILE, modelFile } from './models';
import { createRunner, type Backend } from './runners';
import { createCore, createPhonemizer } from './voice';

const { values: a } = parseArgs({
  options: {
    server: { type: 'string', default: process.env.READER_SERVER },
    backends: { type: 'string', default: 'cpu,dml,cuda' },
    jobs: { type: 'string', default: '1,2,3' },
    voice: { type: 'string', default: 'am_eric' },
    ks: { type: 'string', default: '1.3' },
  },
});

function sampleSegments(): string[][] {
  const paras = [
    ...SAMPLE_TEXT.split(/\n\s*\n/),
    ...PASSAGES.map((p) => p.text),
  ].map((p) => p.trim()).filter(Boolean);
  const words: string[] = [];
  const flags: number[] = [];
  for (const p of paras) {
    const w = p.split(/\s+/).filter(Boolean);
    words.push(...w);
    flags.push(...w.map((_, i) => (i === w.length - 1 ? FLAG_PARA_END : 0)));
  }
  return voiceSegments({ words, flags: Uint8Array.from(flags), lang: 'en' } as never)
    .filter((s) => !s.silent).map((s) => s.words);
}

interface Run { starts: number[][]; audioS: number; wallS: number }

async function render(core: ReturnType<typeof createCore>, segs: string[][], jobs: number, voice: string, ks: number): Promise<Run> {
  const starts: number[][] = new Array(segs.length);
  let audioS = 0, next = 0;
  const t0 = performance.now();
  await Promise.all(Array.from({ length: jobs }, async () => {
    for (let i = next++; i < segs.length; i = next++) {
      const r = await core.synth(segs[i], voice, ks, 0);
      starts[i] = r.starts;
      audioS += r.speechS;
    }
  }));
  return { starts, audioS, wallS: (performance.now() - t0) / 1000 };
}

/** Word starts against the reference: the worst difference, and how many words are off by over 10 ms. */
function startErrors(a: number[][], b: number[][]): string {
  let worst = 0, over = 0, n = 0;
  a.forEach((s, i) => s.forEach((t, k) => {
    const d = Math.abs(t - b[i][k]) * 1000;
    worst = Math.max(worst, d); n++;
    if (d > 10) over++;
  }));
  return `worst ${worst.toFixed(1)} ms, ${over}/${n} words over 10 ms`;
}

async function main() {
  if (!a.server) throw new Error('name the reader server: --server <url>, or set READER_SERVER');
  const log = (s: string) => console.log(s);
  const segs = sampleSegments();
  const nWords = segs.reduce((n, s) => n + s.length, 0);
  log(`sample: ${segs.length} segments, ${nWords} words; voice ${a.voice} at ×${a.ks}`);
  const model = await modelFile(a.server!, MODEL_FILE, log);
  const styles = new FileStyles(a.server!);
  const ph = await createPhonemizer();
  const jobsList = a.jobs!.split(',').map(Number);
  let reference: number[][] | null = null;
  const rows: string[] = [];

  // the CPU goes first: its timings are the reference the others are checked against
  const backends = (a.backends!.split(',') as Backend[]).sort((x, y) => Number(y === 'cpu') - Number(x === 'cpu'));
  for (const backend of backends) {
    let runner: Awaited<ReturnType<typeof createRunner>>;
    const tl = performance.now();
    try { runner = await createRunner(model, backend, Math.max(...jobsList)); } catch (e) {
      log(`${backend}: unavailable (${(e as Error).message.split('\n')[0]})`); continue;
    }
    const core = createCore(ph, runner, styles);
    await core.synth(['Warming', 'up', 'the', 'voice.'], a.voice!, Number(a.ks), 0); // first run builds kernels
    log(`${backend}: loaded in ${((performance.now() - tl) / 1000).toFixed(1)} s`);
    for (const jobs of backend === 'cpu' ? [1] : jobsList) {
      const r = await render(core, segs, jobs, a.voice!, Number(a.ks));
      if (!reference && backend === 'cpu') reference = r.starts;
      const rt = r.audioS / r.wallS;
      const novelMin = (90000 / nWords) * r.wallS / 60;
      const err = reference && reference !== r.starts ? startErrors(r.starts, reference) : 'reference';
      const row = `${backend.padEnd(5)} jobs ${jobs}  ${rt.toFixed(1).padStart(6)}× realtime  ${(nWords / r.wallS * 60).toFixed(0).padStart(6)} words/min  novel (90k words) ${novelMin.toFixed(1).padStart(6)} min  timing ${err}`;
      log(row); rows.push(row);
    }
    await runner.dispose();
  }
  log('\n' + rows.join('\n'));
}

main().catch((e) => { console.error(e); process.exit(1); });
