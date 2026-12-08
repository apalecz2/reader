/* Score AI profiles against hand-labelled books. Port of skip_marker/eval.
 *
 *   npm run eval -w @reader/ai                                     rules only, every fixture
 *   npm run eval -w @reader/ai -- --profile runner-haiku            via claude-runner from this process
 *                                                                  (CLAUDE_RUNNER_URL, CLAUDE_RUNNER_KEY)
 *   npm run eval -w @reader/ai -- --server http://127.0.0.1:8787/api --profile runner-haiku
 *                                                                  as a job on the reader server
 *
 * A fixture is <name>.blocks.json (the app's "Export blocks") plus <name>.gold.json:
 * {"marks": [{w0, w1, category}], "ignore": [{w0, w1}]}, the prototype's format; the default
 * directory is prototypes/skip_marker/eval/fixtures.
 * Options: --fixtures DIR, --fixture NAME (repeatable), --review PROFILE, --votes N, --no-rules,
 * --categories a,b, --instructions TEXT, --json OUT. */
import { readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { AIProfile, SkipCleanInput, SkipCleanResult } from '@reader/shared';
import {
  CATEGORIES, DirectTransport, Doc, score, ServerTransport, type AITransport, type DocJSON,
} from '../src';
import { SERVER_PROFILES } from '../src/server';

const here = dirname(fileURLToPath(import.meta.url));
const args = process.argv.slice(2).filter((a) => a !== '--');
const opt = (name: string) => { const i = args.indexOf(name); return i >= 0 ? args[i + 1] : undefined; };
const all = (name: string) => args.flatMap((a, i) => (a === name ? [args[i + 1]] : []));
const has = (name: string) => args.includes(name);

const fixturesDir = resolve(opt('--fixtures') ?? join(here, '../../../prototypes/skip_marker/eval/fixtures'));
const names = all('--fixture').length ? all('--fixture')
  : readdirSync(fixturesDir).filter((f) => f.endsWith('.blocks.json')).map((f) => f.slice(0, -'.blocks.json'.length)).sort();
const profiles = all('--profile');
const runs: (string | null)[] = has('--no-rules') ? profiles : [null, ...profiles];
const review = opt('--review');
const votes = parseInt(opt('--votes') ?? '1', 10);

let transport: AITransport;
const server = opt('--server');
if (server) transport = new ServerTransport({ base: server });
else {
  // in this process: the server's profiles, calling claude-runner directly
  const list: AIProfile[] = SERVER_PROFILES;
  const runner = process.env.CLAUDE_RUNNER_URL && process.env.CLAUDE_RUNNER_KEY
    ? { url: process.env.CLAUDE_RUNNER_URL, key: process.env.CLAUDE_RUNNER_KEY } : undefined;
  transport = new DirectTransport({ runner, metadata: { purpose: 'eval' }, profile: (id) => list.find((p) => p.id === id) });
}

const pct = (x: number | null) => (x === null ? '  –  ' : `${(x * 100).toFixed(0).padStart(4)}%`);
const results: unknown[] = [];

for (const name of names) {
  const blocks = JSON.parse(readFileSync(join(fixturesDir, `${name}.blocks.json`), 'utf8')) as DocJSON;
  const goldFile = JSON.parse(readFileSync(join(fixturesDir, `${name}.gold.json`), 'utf8'));
  const gold = goldFile.marks as { w0: number; w1: number; category: string }[];
  const ignore = goldFile.ignore ?? [];
  const cats = [...new Set(gold.map((g) => g.category))].sort();
  const prefs = { ...(goldFile.prefs ?? { categories: cats }) };
  if (opt('--categories') !== undefined) prefs.categories = opt('--categories')!.split(',');
  if (opt('--instructions') !== undefined) prefs.instructions = opt('--instructions');
  const doc = Doc.fromJSON(blocks);
  console.log(`\n${name}: ${doc.blocks.length} blocks, ${doc.nWords} words, ${gold.length} gold marks (${cats.join(', ')})`);

  for (const prof of runs) {
    const label = (prof ?? 'rules only') + (review && prof ? ` + review ${review}` : '');
    const input: SkipCleanInput = { doc: blocks as SkipCleanInput['doc'], prefs, profile: prof ?? undefined,
      reviewer: prof ? review : undefined, votes, useRules: !has('--no-rules') };
    const t = Date.now();
    let res: SkipCleanResult;
    try {
      res = await transport.runTask<SkipCleanResult>('skip-clean', input, {
        onEvent: (e) => { if (e.type === 'log') console.error(`    · ${e.msg}`); },
      });
    } catch (e) {
      console.log(`  ${label}: FAILED: ${(e as Error).message}`);
      continue;
    }
    const secs = (Date.now() - t) / 1000;
    const disputed = (m: SkipCleanResult['marks'][number]) => m.review?.verdict === 'disagree';
    const pred = res.marks.filter((m) => m.say === undefined && !disputed(m));
    const rewords = res.marks.filter((m) => m.say !== undefined).length;
    const s = score(pred, gold, ignore);
    const nDisputed = res.marks.filter(disputed).length;
    console.log(`  ${label.padEnd(38)} precision ${pct(s.precision)}  recall ${pct(s.recall)}  ` +
      `${res.marks.length - rewords} skips, ${rewords} rewordings${nDisputed ? ` (${nDisputed} disputed)` : ''}  ${secs.toFixed(1).padStart(5)}s  ` +
      `${res.usage.calls} calls  ~$${res.usage.cost_usd.toFixed(4)}`);
    for (const [c, v] of Object.entries(s.cats)) {
      console.log(`      ${(CATEGORIES[c]?.[0] ?? c).padEnd(30)} recall ${pct(v.recall)}  precision ${pct(v.precision)}`);
    }
    results.push({ fixture: name, profile: prof, review, seconds: secs, usage: res.usage, score: s });
  }
}
if (opt('--json')) writeFileSync(opt('--json')!, JSON.stringify(results, null, 1));
