/* End-to-end check of the pre-render prototype in headless Chrome (WebGPU):
 * render the sample, check it's stored as Opus and the model unloads, then play from
 * storage at 600 wpm, stretched, with no model loaded. Needs the voice model in
 * tools/voice-assets/out. Run: npm run e2e (from prototypes/prerender). */
import { spawn } from 'node:child_process';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright-core';

const dir = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const PORT = 5181;
const URL = `http://localhost:${PORT}/`;
const server = spawn(resolve(dir, '../../node_modules/.bin/vite'), ['--port', String(PORT), '--strictPort'], { cwd: dir, stdio: 'pipe' });
await new Promise((res, rej) => {
  const t = setTimeout(() => rej(new Error('dev server did not start')), 20000);
  server.stdout.on('data', (d) => { if (String(d).includes('localhost')) { clearTimeout(t); res(); } });
  server.on('exit', (c) => rej(new Error('dev server exited ' + c)));
});

let failed = 0;
const check = (name, ok, detail = '') => { console.log(`${ok ? 'ok  ' : 'FAIL'} ${name}${ok || !detail ? '' : ' · ' + detail}`); if (!ok) failed++; };

let browser;
try {
  browser = await chromium.launch({ channel: 'chrome', headless: true, args: ['--enable-unsafe-webgpu', '--autoplay-policy=no-user-gesture-required'] });
  const ctx = await browser.newContext({ viewport: { width: 1400, height: 900 } });
  const pr = await ctx.newPage();
  const errors = [];
  pr.on('pageerror', (e) => errors.push(String(e)));
  await pr.goto(URL);
  // start clean: delete an earlier render of the sample
  await pr.waitForFunction(() => window.__prerender?.session());
  await pr.evaluate(async () => { const root = await navigator.storage.getDirectory(); try { await root.removeEntry('prerender', { recursive: true }); } catch {} });
  await pr.reload();
  await pr.waitForFunction(() => window.__prerender?.session());
  await pr.getByText('Render this book').click();
  await pr.waitForSelector('text=Whole book rendered', { timeout: 180000 });
  const st = await pr.evaluate(() => { const s = window.__prerender.session(); return { done: s.renderer.stats.done, total: s.renderer.stats.total, bytes: s.store.bytes(), format: s.store.meta.format, loaded: window.__prerender.webSynth.loaded() }; });
  check('the sample renders and is stored as Opus', st.done === st.total && st.format.startsWith('opus') && st.bytes > 50000 && st.bytes < 1e6, JSON.stringify(st));
  check('the model unloads when rendering ends', !st.loaded);
  await pr.fill('.pr-num', '600');
  await pr.click('button:has-text("Play")');
  // the dev server's first start can be slow: wait for the word to move (up to 15 s)
  const pos = () => +document.querySelector('.pr-pos').innerText.match(/word ([\d,]+)/)[1].replace(/,/g, '');
  await pr.waitForFunction(`(${pos})() > 10`, null, { timeout: 15000 }).catch(() => {});
  const p = await pr.evaluate(() => { const s = window.__prerender.session(); return { hits: s.stored.stats.hits, loaded: window.__prerender.webSynth.loaded(), rate: s.voice.pace().rate, idx: +document.querySelector('.pr-pos').innerText.match(/word ([\d,]+)/)[1].replace(/,/g, '') }; });
  check('plays from storage at 600 wpm, stretched, with no model loaded', p.hits >= 2 && p.idx > 10 && p.rate > 1.5 && !p.loaded, JSON.stringify(p));
  check('no page errors', !errors.length, errors.join(' | '));
} catch (e) {
  check('run', false, String(e?.stack || e));
} finally {
  await browser?.close();
  server.kill();
}
console.log(failed ? `${failed} failed` : 'all passed');
process.exit(failed ? 1 : 0);
