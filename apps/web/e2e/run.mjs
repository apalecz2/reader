/* End-to-end check of the built app in the installed Google Chrome (headless).
 *   npm run build && node apps/web/e2e/run.mjs
 * Speech is replaced by a scripted fake so read-aloud can be checked without audio. */
import { spawn } from 'node:child_process';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright-core';
import { epubBytes, pdfBytes } from './fixtures.mjs';

const here = dirname(fileURLToPath(import.meta.url));
const web = resolve(here, '..');
const PORT = 4179;
const URL = `http://localhost:${PORT}/`;

const tmp = mkdtempSync(join(tmpdir(), 'reader-e2e-'));
const epubPath = join(tmp, 'e2e-book.epub');
const pdfPath = join(tmp, 'e2e-doc.pdf');
writeFileSync(epubPath, await epubBytes());
writeFileSync(pdfPath, pdfBytes());

const server = spawn('npx', ['vite', 'preview', '--port', String(PORT), '--strictPort'], { cwd: web, stdio: 'pipe' });
await new Promise((res, rej) => {
  const t = setTimeout(() => rej(new Error('preview server did not start')), 20000);
  server.stdout.on('data', (d) => { if (String(d).includes(String(PORT))) { clearTimeout(t); res(); } });
  server.stderr.on('data', (d) => process.stderr.write(d));
});

const results = [];
const check = (name, ok, detail = '') => { results.push({ name, ok, detail }); console.log(`${ok ? '✓' : '✗'} ${name}${detail ? ` — ${detail}` : ''}`); };

const FAKE_SPEECH = () => {
  class U { constructor(t) { this.text = t; this.rate = 1; } }
  const fake = {
    speaking: false, pending: false, paused: false, spoken: [],
    getVoices: () => [{ name: 'Fake Voice', lang: 'en-US', localService: true, default: true }],
    addEventListener() {}, removeEventListener() {},
    cancel() { this.gen = (this.gen || 0) + 1; this.speaking = false; }, resume() {},
    speak(u) {
      const g = this.gen; this.spoken.push(u.text); this.speaking = true;
      const words = u.text.split(' ');
      let idx = 0, k = 0;
      setTimeout(() => {
        if (g !== this.gen) return;
        u.onstart?.({});
        const step = () => {
          if (g !== this.gen) return;
          if (k >= words.length) { this.speaking = false; u.onend?.({}); return; }
          if (words[k]) u.onboundary?.({ name: 'word', charIndex: idx });
          idx += words[k].length + 1; k++;
          setTimeout(step, 30 / u.rate);
        };
        step();
      }, 5);
    },
  };
  Object.defineProperty(window, 'speechSynthesis', { value: fake, configurable: true });
  window.SpeechSynthesisUtterance = U;
};

let browser;
try {
  browser = await chromium.launch({ channel: 'chrome', headless: true, args: ['--enable-unsafe-webgpu', '--autoplay-policy=no-user-gesture-required'] });
  const ctx = await browser.newContext({ viewport: { width: 1500, height: 900 } });
  await ctx.addInitScript(FAKE_SPEECH);
  const page = await ctx.newPage();
  const errors = [];
  page.on('pageerror', (e) => errors.push(String(e)));
  // a missing voice server is expected (it's optional): only other failures count
  page.on('console', (m) => { if (m.type() === 'error' && !(m.location()?.url || '').includes('/voice-api/')) errors.push(m.text()); });
  const state = () => page.evaluate(() => { const s = window.__reader.reader.getState(); return { index: s.index, playing: s.playing, bookId: s.bookId, title: s.book?.title, words: s.book?.words.length, kind: s.book?.kind }; });
  const word = () => page.locator('.word').textContent();

  await page.goto(URL);
  await page.waitForSelector('.dv-tab');
  const tabs = await page.locator('.dv-tab').allInnerTexts();
  check('default Read layout opens its panels', ['Chapters', 'Focal Reader', 'Original', 'Library'].every((t) => tabs.some((x) => x.includes(t))), tabs.join(', '));

  // open the EPUB through the file picker
  const [chooser] = await Promise.all([page.waitForEvent('filechooser'), page.locator('.topbar .btn', { hasText: 'Open' }).click()]);
  await chooser.setFiles(epubPath);
  await page.waitForFunction(() => window.__reader.reader.getState().book?.title === 'E2E Test Book');
  let s = await state();
  check('EPUB opens', s.words > 100, `${s.words} words`);
  check('focal shows the first word', (await word()).trim() === 'Alpha', await word());
  check('chapters panel lists the TOC', (await page.locator('.toc-item').count()) === 3);

  // the original page renders in its frame with the current word highlighted
  const frame = page.frameLocator('.book-frame');
  await frame.locator('.w.cur').first().waitFor();
  check('original page highlights the current word', (await frame.locator('.w.cur').first().innerText()) === 'Alpha');

  // silent RSVP playback
  await page.keyboard.press('9'); // 900 wpm
  await page.keyboard.press('Space');
  await page.waitForTimeout(1200);
  await page.keyboard.press('Space');
  s = await state();
  check('RSVP plays and pauses', s.index > 5 && !s.playing, `index ${s.index}`);
  await page.waitForTimeout(100);
  const cur = (await frame.locator('.w.cur').first().innerText()).trim();
  check('page highlight follows the reader', cur === (await word()).trim(), `${cur} / ${(await word()).trim()}`);

  // navigation
  await page.keyboard.press(']');
  s = await state();
  check('next chapter (])', (await page.locator('.chapter-title').innerText()).includes('Beta'), `index ${s.index}`);
  await page.keyboard.press('Shift+ArrowRight');
  const afterSent = (await state()).index;
  check('next sentence (Shift+→)', afterSent > s.index, `${s.index} → ${afterSent}`);

  // click a word in the original page → reader jumps there
  await frame.locator('.w', { hasText: 'Another' }).nth(2).click();
  await page.waitForTimeout(100);
  check('clicking a word on the page moves the reader', (await word()).trim() === 'Another');

  // read aloud with the (fake) browser voice: words follow the voice's boundary events
  await page.evaluate(() => window.__reader.settings.getState().set('voice', { engine: 'browser' }));
  await page.keyboard.press('v');
  const startIdx = (await state()).index;
  await page.keyboard.press('Space');
  await page.waitForTimeout(1500);
  const spoken = await page.evaluate(() => window.speechSynthesis.spoken.length);
  await page.keyboard.press('Space');
  s = await state();
  check('read aloud drives the words', spoken >= 1 && s.index > startIdx + 5, `${spoken} utterances, ${startIdx} → ${s.index}`);
  check('pace readout shows while read aloud is on', await page.locator('.pace').isVisible());
  await page.keyboard.press('v');

  // natural voice: Kokoro in the browser on WebGPU (real model, real audio), then the voice server
  const natural = async (engineId, name, timeout, device) => {
    await page.evaluate((id) => window.__reader.settings.getState().set('voice', { engine: id }), engineId);
    // load first (the model download), so the timing below is the engine's own
    await page.evaluate((id) => window.__reader.pickEngine().prepare(), engineId);
    await page.keyboard.press('v');
    const from = (await state()).index;
    const t0 = Date.now();
    await page.keyboard.press('Space');
    let ok = true;
    try {
      await page.waitForFunction((f) => window.__reader.reader.getState().index > f + 3, from, { timeout, polling: 200 });
    } catch { ok = false; }
    const firstMs = Date.now() - t0;
    await page.waitForTimeout(ok ? 2000 : 0);
    const info = await page.evaluate(() => { const e = window.__reader.engine(); return { id: e.id, st: e.status ? e.status() : null, pace: e.pace(), report: e.report() }; });
    if (/ resume /.test(info.report)) console.log(info.report.split('\n').filter((l) => / (audio|resume|start) /.test(l)).slice(0, 30).join('\n'));
    if (!ok) {
      console.log(info.report);
      console.log(JSON.stringify(await page.evaluate(() => {
        const e = window.__reader.engine();
        return { started: e.started, waiting: e.waiting, active: e.active, buffering: e.buffering, cur: e.cur && [e.cur.s, e.cur.e],
          els: e.els.map((a) => ({ key: a._key, src: a.src.slice(0, 30), paused: a.paused, rs: a.readyState, ns: a.networkState, ct: a.currentTime, err: a.error && a.error.message, rate: a.playbackRate, dur: a.duration })) };
      })));
    }
    await page.keyboard.press('Space');
    const to = (await state()).index;
    await page.keyboard.press('v');
    check(name, ok && info.id === engineId && to > from + 5 && (!device || device.test(info.st?.device || '')),
      `${(info.report.match(/ resume /g) || []).length} resumes · phonemes ${info.st?.exactPhonemes === false ? 'approximate' : 'exact'} · ${info.st?.device || '?'} · ${info.st?.rtf ? info.st.rtf.toFixed(1) + '× realtime · ' : ''}first words after ${firstMs} ms · ${from} → ${to}`);
    return info;
  };
  await natural('kokoro-web', 'natural voice in the browser (WebGPU) drives the words', 60000, /WebGPU/);
  const serverUp = await page.evaluate(() => fetch('/voice-api/api/status').then((r) => r.ok).catch(() => false));
  if (serverUp) await natural('kokoro-server', 'natural voice from the voice server drives the words', 60000, /server/);
  else console.log('- natural voice from the voice server: skipped (start workers/voice/server.py to include it)');
  await page.evaluate(() => window.__reader.settings.getState().set('voice', { engine: 'auto' }));
  const autoId = await page.evaluate(() => window.__reader.pickEngine().id);
  check('Automatic picks the WebGPU natural voice on this device', autoId === 'kokoro-web', autoId);

  // command palette → Listen preset
  await page.keyboard.press(process.platform === 'darwin' ? 'Meta+k' : 'Control+k');
  await page.locator('.palette input').fill('layout listen');
  await page.keyboard.press('Enter');
  await page.waitForTimeout(200);
  const listenTabs = await page.locator('.dv-tab').allInnerTexts();
  check('command palette applies the Listen preset', listenTabs.length === 1 && listenTabs[0].includes('Focal'), listenTabs.join(', '));

  // reload: layout, position and library persist
  const before = await state();
  await page.waitForTimeout(500);
  await page.evaluate(() => window.dispatchEvent(new Event('beforeunload')));
  await page.reload();
  await page.waitForSelector('.dv-tab');
  const tabsAfter = await page.locator('.dv-tab').allInnerTexts();
  check('layout persists across reload', tabsAfter.length === 1, tabsAfter.join(', '));
  await page.keyboard.press('h'); // library
  await page.locator('.book-open').first().waitFor();
  check('library lists the book with progress', (await page.locator('.book-card.reading .book-name').innerText()).includes('E2E Test Book'));
  await page.locator('.book-open').first().click();
  await page.waitForFunction(() => window.__reader.reader.getState().book !== null);
  const after = await state();
  check('reading position resumes', after.index === before.index, `${before.index} → ${after.index}`);

  // PDF: back to Read layout, open the PDF, page renders with a highlight
  await page.locator('.preset-picker select').selectOption('Read');
  const [chooser2] = await Promise.all([page.waitForEvent('filechooser'), page.locator('.topbar .btn', { hasText: 'Open' }).click()]);
  await chooser2.setFiles(pdfPath);
  await page.waitForFunction(() => window.__reader.reader.getState().book?.kind === 'pdf');
  s = await state();
  check('PDF opens', s.words > 10, `${s.words} words, first "${(await word()).trim()}"`);
  await page.locator('.pdf-page canvas').waitFor();
  await page.locator('.pdf-hl').first().waitFor();
  check('PDF page renders with the word highlighted', await page.locator('.pdf-hl').first().isVisible());
  check('PDF outline becomes chapters', (await page.locator('.toc-item').allInnerTexts()).some((t) => t.includes('Part 3')));
  await page.keyboard.press(']');
  await page.waitForTimeout(300);
  check('PDF page view follows to the next part', (await page.locator('.panel-title').innerText()).includes('Page 2'));

  check('no page errors', errors.length === 0, errors.slice(0, 3).join(' | '));
  await page.screenshot({ path: join(tmp, 'read-layout.png') });
  console.log(`screenshot: ${join(tmp, 'read-layout.png')}`);
} catch (e) {
  check('run completed', false, e.stack || String(e));
} finally {
  await browser?.close();
  server.kill();
}
const failed = results.filter((r) => !r.ok);
console.log(`\n${results.length - failed.length}/${results.length} checks passed`);
process.exit(failed.length ? 1 : 0);
