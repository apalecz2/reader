/* Voice spike runner: serves the spike page and runs each configuration in the
 * installed Google Chrome, then writes results/<config>.json and results/summary.md.
 *
 *   node tools/voice-spike/run.mjs [config ...]      (default: all)
 *   SPIKE_HEADED=1 node tools/voice-spike/run.mjs    (visible window: real GPU path)
 */
import { spawn } from 'node:child_process';
import { readFileSync, writeFileSync, existsSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright-core';

const here = dirname(fileURLToPath(import.meta.url));
const PORT = 5199;
const CONFIGS = {
  'phonemes': 'phonemes=1',
  'webgpu-fp32': 'ep=webgpu&model=fp32',
  'webgpu-q8c': 'ep=webgpu&model=q8c',
  'webgpu-fp16': 'ep=webgpu&model=fp16',
  'wasm-fp32-t4': 'ep=wasm&model=fp32&threads=4',
  'wasm-q8c-t4': 'ep=wasm&model=q8c&threads=4',
  'wasm-q8c-t1': 'ep=wasm&model=q8c&threads=1',
};
const wanted = process.argv.slice(2).length ? process.argv.slice(2) : Object.keys(CONFIGS);
const extra = process.env.SPIKE_QUERY ? '&' + process.env.SPIKE_QUERY : '';

const server = spawn('npx', ['vite', '--port', String(PORT), '--strictPort'], { cwd: here, stdio: 'pipe' });
await new Promise((res, rej) => {
  const t = setTimeout(() => rej(new Error('vite did not start')), 30000);
  server.stdout.on('data', (d) => { if (String(d).includes(String(PORT))) { clearTimeout(t); res(); } });
  server.stderr.on('data', (d) => process.stderr.write(d));
});

const headed = !!process.env.SPIKE_HEADED;
const browser = await chromium.launch({
  channel: 'chrome', headless: !headed,
  args: ['--enable-unsafe-webgpu', '--enable-features=WebGPUDeveloperFeatures', '--js-flags=--max-old-space-size=8192'],
});
try {
  for (const name of wanted) {
    const q = CONFIGS[name];
    if (!q) { console.log(`unknown config ${name}`); continue; }
    if (/model=(\w+)/.test(q) && !existsSync(join(here, 'public', 'models', `kokoro-timed-${q.match(/model=(\w+)/)[1]}.onnx`))) {
      console.log(`skip ${name}: model file missing`);
      continue;
    }
    console.log(`\n=== ${name}`);
    const page = await browser.newPage();
    page.on('console', (m) => { const t = m.text(); if (!t.startsWith('[vite]')) console.log('  ' + t); });
    page.on('pageerror', (e) => console.log('  pageerror ' + e));
    await page.goto(`http://localhost:${PORT}/?${q}${extra}`);
    await page.waitForFunction(() => window.__results, null, { timeout: 30 * 60 * 1000, polling: 1000 });
    const res = await page.evaluate(() => window.__results);
    writeFileSync(join(here, 'results', `${name}.json`), JSON.stringify(res, null, 1));
    await page.close();
  }
} finally {
  await browser.close();
  server.kill();
}

/* ---------------------------------------------------------------- summary */
const rows = [];
for (const name of Object.keys(CONFIGS)) {
  const f = join(here, 'results', `${name}.json`);
  if (!existsSync(f) || name === 'phonemes') continue;
  const r = JSON.parse(readFileSync(f, 'utf8'));
  rows.push(`| ${name} | ${r.model_mb ?? '–'} | ${r.session_ms ?? '–'} | ${r.warmup_ms ?? '–'} | ${r.summary?.rtf ?? '–'} | ${r.summary?.native_rtf ?? '–'} | ${r.summary?.frames_equal_pct ?? '–'} | ${r.summary?.worst_start_err_ms ?? '–'} | ${r.error || (r.summary?.failed_cases ? `${r.summary.failed_cases} failed` : 'ok')} |`);
}
const ph = existsSync(join(here, 'results', 'phonemes.json')) ? JSON.parse(readFileSync(join(here, 'results', 'phonemes.json'), 'utf8')).phonemes : null;
const md = `# Voice spike results

Generated ${new Date().toISOString()} · ${headed ? 'headed' : 'headless'} Chrome

| Config | Model MB | Session ms | Warm-up ms | Realtime × | Native realtime × | Durations equal % | Worst word-start error ms | Status |
|---|---|---|---|---|---|---|---|---|
${rows.join('\n')}

Phonemes (espeak-ng WASM vs Python phonemizer): ${ph ? `${ph.sentencesEqual}/${ph.sentences} sentences, ${ph.wordsEqual}/${ph.words} words identical` : 'not run'}
`;
writeFileSync(join(here, 'results', 'summary.md'), md);
console.log('\n' + md);
