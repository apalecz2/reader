/* End-to-end check of the built app, served by the reader server, in the installed Google Chrome (headless).
 *   npm run build && node apps/web/e2e/run.mjs
 * Speech is replaced by a scripted fake so read-aloud can be checked without audio, and
 * claude-runner by a small fake HTTP service. The library lives in a temporary data folder. */
import { spawn, spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join, resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright-core';
import { epubBytes, pdfBytes } from './fixtures.mjs';

const here = dirname(fileURLToPath(import.meta.url));
const web = resolve(here, '..');
const root = resolve(web, '../..');
const PORT = 4179;
const URL = `http://localhost:${PORT}/`;

const tmp = mkdtempSync(join(tmpdir(), 'reader-e2e-'));
const epubPath = join(tmp, 'e2e-book.epub');
const pdfPath = join(tmp, 'e2e-doc.pdf');
writeFileSync(epubPath, await epubBytes());
writeFileSync(pdfPath, pdfBytes());

// A fake claude-runner: it marks the paragraph "Delta paragraph 2" as a caption.
const RUNNER_KEY = 'e2e-key';
const runnerCalls = [];
const runner = createServer((req, res) => {
  const send = (code, body) => { res.writeHead(code, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(body)); };
  if (req.method === 'GET' && req.url === '/healthz') return send(200, { ok: true });
  if (req.method !== 'POST' || req.url !== '/v1/run') return send(404, { detail: 'not found' });
  if (req.headers['x-runner-key'] !== RUNNER_KEY) return send(401, { detail: 'bad key' });
  let body = '';
  req.on('data', (d) => body += d).on('end', () => {
    const r = JSON.parse(body);
    runnerCalls.push(r);
    const m = String(r.input ?? '').match(/^#(\d+) [^\n]*Delta paragraph 2 has/m);
    const marks = m ? [{ from: +m[1], to: +m[1], category: 'caption', reason: 'fake runner', confidence: 0.9 }] : [];
    setTimeout(() => send(200, { job_id: 'j' + runnerCalls.length, status: 'succeeded', result: '', structured: { marks }, usage: { input_tokens: 500, output_tokens: 20 }, cost_usd: 0 }), 300);
  });
});
await new Promise((res) => runner.listen(0, '127.0.0.1', res));
const RUNNER_URL = `http://127.0.0.1:${runner.address().port}`;

// The reader server: the built app, the library (in a temporary folder) and AI jobs, on one origin.
const models = join(root, 'tools/voice-assets/out');
const server = spawn('npm', ['run', 'start', '-w', '@reader/server'], {
  cwd: root, stdio: 'pipe', shell: process.platform === 'win32',
  env: {
    ...process.env, READER_PORT: String(PORT), READER_HOST: '127.0.0.1', READER_DATA_DIR: join(tmp, 'data'),
    READER_WEB_DIR: join(web, 'dist'), ...(existsSync(models) ? { READER_MODELS_DIR: models } : {}),
    CLAUDE_RUNNER_URL: RUNNER_URL, CLAUDE_RUNNER_KEY: RUNNER_KEY, READER_VOICE_URL: process.env.READER_VOICE_URL ?? '',
  },
});
await new Promise((res, rej) => {
  const t = setTimeout(() => rej(new Error('reader server did not start')), 30000);
  const on = (d) => { if (/listening/i.test(String(d))) { clearTimeout(t); res(); } };
  server.stdout.on('data', on);
  server.stderr.on('data', on);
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
  /** Choose in one of the app's dropdowns (app/Select.tsx): the option with this value, or else this exact label. */
  const choose = async (trigger, want) => {
    await trigger.click();
    const opts = page.locator('.select-list [role="option"]');
    await opts.first().waitFor();
    const byValue = opts.and(page.locator(`[data-value="${want}"]`));
    const esc = String(want).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    await ((await byValue.count()) ? byValue : opts.filter({ hasText: new RegExp(`^\\s*${esc}\\s*$`) })).first().click();
  };
  const errors = [];
  page.on('pageerror', (e) => errors.push(String(e)));
  // a missing voice server is expected (it's optional): only other failures count
  // expected misses: the optional voice server, a file not yet uploaded (HEAD before upload), absent model files
  const expected = (url) => /\/voice-api\/|\/api\/v1\/documents\/[A-Za-z0-9]+\/file$|\/api\/v1\/files\/[0-9a-f]{64}$|\/models\//.test(url);
  page.on('console', (m) => { if (m.type() === 'error' && !expected(m.location()?.url || '')) errors.push(`${m.text()} (${m.location()?.url})`); });
  const state = () => page.evaluate(() => { const s = window.__reader.reader.getState(); return { index: s.index, playing: s.playing, bookId: s.bookId, title: s.book?.title, words: s.book?.words.length, kind: s.book?.kind }; });
  const word = () => page.locator('.word').textContent();

  // the library page: add the EPUB, then open it from its card
  await page.goto(URL);
  await page.locator('.library-page').waitFor();
  check('the app opens on the Library page', page.url() === URL && (await page.locator('.dv-tab').count()) === 0);
  const [chooser] = await Promise.all([page.waitForEvent('filechooser'), page.locator('.home-actions .btn', { hasText: 'Add books' }).click()]);
  await chooser.setFiles(epubPath);
  await page.locator('.lib-book .lib-name', { hasText: 'E2E Test Book' }).waitFor({ timeout: 20000 });
  const lib = () => page.evaluate(() => window.__reader.library.getState().docs);
  let docs = await lib();
  const docId = docs[0]?.id;
  check('adding a book uploads it without running the rules', docs.length === 1 && docs[0].cleanups.length === 0 && !docs[0].lastCleanupId,
    JSON.stringify(docs.map((d) => ({ title: d.title, cleanups: d.cleanups.map((c) => c.name) }))));
  await page.locator('.lib-book .lib-toggle').first().click();
  const [dl] = await Promise.all([page.waitForEvent('download'), page.locator('.lib-book .lib-item .btn', { hasText: 'Download' }).first().click()]);
  check('a book expands into its original file, which downloads', dl.suggestedFilename() === 'e2e-book.epub' && docs[0].fileStored === true, dl.suggestedFilename());
  await page.locator('.lib-book .lib-go').first().click();
  await page.waitForFunction(() => window.__reader.reader.getState().book?.title === 'E2E Test Book');
  await page.waitForSelector('.dv-tab');
  check('opening a book goes to its workspace', new globalThis.URL(page.url()).pathname === `/read/${docId}`, page.url());
  const tabs = await page.locator('.dv-tab').allInnerTexts();
  check('default Read layout opens its panels, with Chapters in the side bar', ['Focal Reader', 'Original'].every((t) => tabs.some((x) => x.includes(t))) && !tabs.some((t) => t.includes('Library') || t.includes('Controls') || t.includes('Chapters')) && await page.locator('.sidebar.open [data-view="chapters"]:not([hidden])').count() === 1, tabs.join(', '));
  let s = await state();
  check('EPUB opens', s.words > 100, `${s.words} words`);
  check('focal shows the first word', (await word()).trim() === 'Alpha', await word());
  check('chapters panel lists the TOC', (await page.locator('.sidebar .toc-item').count()) === 3);
  check('the workspace opens with no clean-up', await page.locator('.session-pickers .select[aria-label="Clean-up"]').getAttribute('data-value') === '');

  // the original page renders in its frame with the current word highlighted
  const frame = page.frameLocator('.book-frame');
  await frame.locator('.w.cur').first().waitFor();
  check('original page highlights the current word', (await frame.locator('.w.cur').first().innerText()) === 'Alpha');

  // workspace: panels keep their content when hidden or moved, and the layout can't be broken
  {
    const frameWords = () => page.evaluate(() => document.querySelector('.book-frame')?.contentDocument?.querySelectorAll('.w').length ?? 0);
    const ws = () => page.evaluate(() => { const w = window.__reader.workspace.getState(); return { groups: w.api.groups.length, panels: w.api.panels.length, compact: w.compact, label: (document.querySelector('.preset-picker .select-value > span:not(.ghost)')?.textContent ?? '') + (document.querySelector('.preset-picker .select.modified') ? ' (changed)' : '') }; });
    const words0 = await frameWords();
    await page.evaluate(() => { const a = window.__reader.workspace.getState().api; a.getPanel('original').api.moveTo({ group: a.getPanel('focal').group }); });
    await page.locator('.dv-tab', { hasText: 'Focal Reader' }).click();
    await page.locator('.dv-tab', { hasText: 'Original' }).click();
    await page.waitForTimeout(300);
    check('workspace: the original page survives switching tabs', words0 > 100 && (await frameWords()) === words0, `${words0} → ${await frameWords()}`);
    await page.evaluate(() => { const a = window.__reader.workspace.getState().api; a.getPanel('original').api.moveTo({ group: a.getPanel('focal').group, position: 'bottom' }); });
    await page.waitForTimeout(300);
    check('workspace: the original page survives being moved', (await frameWords()) === words0);
    await page.evaluate(() => window.__reader.workspace.getState().api.getPanel('focal').group.api.setSize({ height: 40 }));
    check('workspace: a panel can’t be crushed below its minimum', await page.evaluate(() => window.__reader.workspace.getState().api.getPanel('focal').group.height >= 200));
    check('workspace: a changed layout says so', (await ws()).label === 'Read (changed)', (await ws()).label);
    await choose(page.locator('.preset-picker .select'), 'Reset Read layout');
    let w = await ws();
    check('workspace: the layout list resets a changed layout', w.groups === 2 && w.label === 'Read', JSON.stringify(w));
    await page.setViewportSize({ width: 600, height: 900 });
    await page.waitForTimeout(300);
    w = await ws();
    check('workspace: a narrow window gets one tab group', w.compact && w.groups === 1 && w.panels === 2, JSON.stringify(w));
    check('workspace: when narrow, the side bar floats over the layout', await page.locator('.sidebar.overlay').count() === 1);
    await page.setViewportSize({ width: 900, height: 400 });
    await page.waitForTimeout(300);
    w = await ws();
    check('workspace: a short window (a phone on its side) is compact too', w.compact && w.groups === 1, JSON.stringify(w));
    await page.setViewportSize({ width: 1500, height: 900 });
    await page.waitForTimeout(300);
    w = await ws();
    check('workspace: the full layout comes back when wide', !w.compact && w.groups === 2 && (await frameWords()) === words0, JSON.stringify(w));
    await page.evaluate(() => { for (const p of [...window.__reader.workspace.getState().api.panels]) p.api.close(); });
    await page.locator('.ws-empty').waitFor();
    await page.locator('.ws-empty button', { hasText: 'Reset' }).click();
    check('workspace: with every panel closed there is a way back', (await ws()).groups === 2);
    await frame.locator('.w.cur').first().waitFor();
  }

  // the side bar: one view at a time beside the layout, toggled like VS Code's; a view moves to a tab and back
  {
    const mod = process.platform === 'darwin' ? 'Meta' : 'Control';
    const side = () => page.evaluate(() => {
      const w = window.__reader.workspace.getState();
      const el = document.querySelector('.sidebar');
      return { open: !!el && el.classList.contains('open'), view: w.side.view, tabs: w.api.panels.map((p) => p.id).sort().join(','), shown: document.querySelector('.side-view:not([hidden])')?.dataset.view };
    });
    await page.keyboard.press(`${mod}+b`);
    let b = await side();
    check('side bar: ⌘/Ctrl+B closes it', !b.open, JSON.stringify(b));
    await page.keyboard.press(`${mod}+b`);
    b = await side();
    check('side bar: ⌘/Ctrl+B opens it on the same view', b.open && b.shown === 'chapters', JSON.stringify(b));
    await page.locator('.activity[aria-label="Clean-up"]').click();
    b = await side();
    check('side bar: the activity bar switches the view', b.open && b.shown === 'review', JSON.stringify(b));
    await page.locator('.activity[aria-label="Clean-up"]').click();
    b = await side();
    check('side bar: clicking the shown view’s icon closes it', !b.open, JSON.stringify(b));
    await page.keyboard.press('t');
    b = await side();
    check('side bar: T shows Chapters there', b.open && b.shown === 'chapters', JSON.stringify(b));
    await page.locator('.side-head button[aria-label="Open as a tab"]').click();
    await page.waitForTimeout(200);
    b = await side();
    check('side bar: a view opens as a tab instead', !b.open && b.tabs.includes('chapters') && (await page.locator('.dv-tab', { hasText: 'Chapters' }).count()) === 1 && (await page.locator('.toc-item').count()) === 3, JSON.stringify(b));
    await page.keyboard.press('t');
    b = await side();
    check('side bar: as a tab, it works like a tab (T closes it)', !b.open && !b.tabs.includes('chapters'), JSON.stringify(b));
    await page.keyboard.press('t');
    await page.locator('.dv-tab', { hasText: 'Chapters' }).click();
    await page.locator('.tab-actions button[aria-label="Move to the side bar"]').click();
    await page.waitForTimeout(200);
    b = await side();
    check('side bar: a tab moves back into the side bar', b.open && b.shown === 'chapters' && !b.tabs.includes('chapters'), JSON.stringify(b));
    await page.locator('.side-head button[aria-label="Open as a tab"]').click();
    await page.locator('.activity[aria-label="Chapters"]').click();
    await page.waitForTimeout(200);
    b = await side();
    check('side bar: a view in a tab comes back with its icon (never shown twice)', b.open && b.shown === 'chapters' && !b.tabs.includes('chapters'), JSON.stringify(b));
    const w0 = await page.locator('.sidebar').evaluate((el) => el.offsetWidth);
    const box = await page.locator('.side-resize').boundingBox();
    await page.mouse.move(box.x + 3, box.y + 200);
    await page.mouse.down();
    await page.mouse.move(box.x + 83, box.y + 200, { steps: 4 });
    await page.mouse.up();
    const w1 = await page.locator('.sidebar').evaluate((el) => el.offsetWidth);
    check('side bar: dragging its edge resizes it', Math.abs(w1 - w0 - 80) <= 4, `${w0} → ${w1}`);
    await page.locator('.side-resize').dblclick();
  }

  // which bar spans the window: the side bar's full height (default) or the controls bar's full width
  {
    const geo = () => page.evaluate(() => {
      const r = (q) => document.querySelector(q)?.getBoundingClientRect();
      const bar = r('.controls-bar.open'), sideEl = r('.sidebar'), act = r('.activity-bar');
      return { barLeft: Math.round(bar.left), sideRight: Math.round(sideEl.right), sideBottom: Math.round(sideEl.bottom), actBottom: Math.round(act.bottom), barTop: Math.round(bar.top), h: innerHeight };
    });
    let g = await geo();
    check('layout: by default the side bar takes the full height', g.barLeft >= g.sideRight - 1 && g.sideBottom === g.h && g.actBottom === g.h, JSON.stringify(g));
    await page.keyboard.press(process.platform === 'darwin' ? 'Meta+Comma' : 'Control+Comma');
    await choose(page.locator('.settings-modal .select[aria-label="Which bar spans the window"]'), 'controls');
    await page.keyboard.press('Escape');
    g = await geo();
    check('layout: the setting gives the controls bar the full width instead', g.barLeft === 0 && Math.abs(g.sideBottom - g.barTop) <= 1 && Math.abs(g.actBottom - g.barTop) <= 1, JSON.stringify(g));
    check('layout: the choice is remembered', await page.evaluate(() => localStorage.getItem('reader:full-span')) === 'controls');
    await page.keyboard.press(process.platform === 'darwin' ? 'Meta+k' : 'Control+k');
    await page.locator('.palette input').fill('swap full-height');
    await page.keyboard.press('Enter');
    // the palette runs its command just after it closes
    await page.waitForFunction(() => window.__reader.workspace.getState().fullSpan === 'side', null, { timeout: 2000 }).catch(() => {});
    g = await geo();
    check('layout: the command palette swaps it back', g.barLeft >= g.sideRight - 1 && g.sideBottom === g.h, JSON.stringify(g));
  }

  // every built-in preset: its tabs, the side bar's view (or closed) and the controls bar
  {
    const now = () => page.evaluate(() => {
      const w = window.__reader.workspace.getState();
      const sideEl = document.querySelector('.sidebar');
      return {
        tabs: w.api.panels.map((p) => p.id).sort().join(','), side: sideEl?.classList.contains('open') ? document.querySelector('.side-view:not([hidden])')?.dataset.view ?? '?' : null,
        bar: !!document.querySelector('.controls-bar.open'), label: document.querySelector('.preset-picker .select-value > span:not(.ghost)')?.textContent,
      };
    });
    const want = {
      Read: { tabs: 'focal,original', side: 'chapters', bar: true },
      Listen: { tabs: 'focal', side: null, bar: true },
      Browse: { tabs: 'focal,original', side: 'chapters', bar: true },
      Process: { tabs: 'focal,original', side: 'review', bar: true },
      Lab: { tabs: 'lab', side: null, bar: false },
    };
    const got = {};
    for (const name of Object.keys(want)) {
      await choose(page.locator('.preset-picker .select'), name);
      await page.waitForTimeout(150);
      got[name] = await now();
    }
    const bad = Object.keys(want).filter((n) => { const x = want[n], y = got[n]; return x.tabs !== y.tabs || x.side !== y.side || x.bar !== y.bar || y.label !== n; });
    check('presets: each built-in preset sets its tabs, side bar and controls', bad.length === 0, bad.map((n) => `${n}: ${JSON.stringify(got[n])}`).join('; '));

    // a preset of your own keeps the side bar and the controls as they were
    await choose(page.locator('.preset-picker .select'), 'Read');
    await page.locator('.activity[aria-label="Recording"]').click();
    await page.keyboard.press(process.platform === 'darwin' ? 'Meta+j' : 'Control+j');
    await page.keyboard.press(process.platform === 'darwin' ? 'Meta+Comma' : 'Control+Comma');
    page.once('dialog', (d) => d.accept('Mine'));
    await page.locator('.settings-modal .btn', { hasText: 'Save current layout as preset' }).click();
    await page.keyboard.press('Escape');
    await choose(page.locator('.preset-picker .select'), 'Listen');
    await choose(page.locator('.preset-picker .select'), 'Mine');
    await page.waitForTimeout(150);
    const mine = await now();
    check('presets: your own preset brings back its side bar view and controls', mine.tabs === 'focal,original' && mine.side === 'speech' && !mine.bar && mine.label === 'Mine', JSON.stringify(mine));
    await choose(page.locator('.preset-picker .select'), 'Read');
    check('presets: back to Read', JSON.stringify(await now()) === JSON.stringify({ ...want.Read, label: 'Read' }), JSON.stringify(await now()));
  }

  // the playback controls: a bar pinned under the workspace (no tab header), or a panel under a page
  {
    const bar = () => page.locator('.controls-bar.open').count();
    const controlsPanel = () => page.evaluate(() => !!window.__reader.workspace.getState().api.getPanel('controls'));
    check('controls: the bar is under the workspace by default', (await bar()) === 1 && !(await controlsPanel()));
    await page.keyboard.press('ControlOrMeta+j');
    check('controls: ⌘/Ctrl+J hides the bar', (await bar()) === 0);
    await page.keyboard.press('ControlOrMeta+j');
    check('controls: ⌘/Ctrl+J shows it again', (await bar()) === 1);
    await page.locator('.dv-tab', { hasText: 'Focal Reader' }).click();
    await page.locator('.controls-bar button[aria-label="Open controls as a panel"]').click();
    await page.waitForTimeout(200);
    const placed = await page.evaluate(() => {
      const a = window.__reader.workspace.getState().api;
      const c = a.getPanel('controls'), f = a.getPanel('focal');
      if (!c || !f) return null;
      const cr = c.group.element.getBoundingClientRect(), fr = f.group.element.getBoundingClientRect();
      return { below: cr.top >= fr.bottom - 2, sameColumn: Math.abs(cr.left - fr.left) < 2 && Math.abs(cr.width - fr.width) < 2, alone: c.group.panels.length === 1 };
    });
    check('controls: as a panel, it splits under the current page', (await bar()) === 0 && !!placed && placed.below && placed.sameColumn && placed.alone, JSON.stringify(placed));
    await page.keyboard.press('ControlOrMeta+j');
    check('controls: bringing the bar back closes the panel', (await bar()) === 1 && !(await controlsPanel()));
  }

  // settings: an overlay (⌘/Ctrl+,), not a panel; search narrows it; Escape closes it
  {
    const mod = process.platform === 'darwin' ? 'Meta' : 'Control';
    check('settings: no Settings tab in the layout', !(await page.locator('.dv-tab').allInnerTexts()).some((t) => t.includes('Settings')));
    await page.keyboard.press(`${mod}+Comma`);
    await page.locator('.settings-modal').waitFor();
    const rows0 = await page.locator('.settings-body .row').count();
    await page.locator('.settings-top input').fill('typeface');
    const rows1 = await page.locator('.settings-body .row').count();
    const nav = await page.locator('.settings-nav button').allInnerTexts();
    check('settings: search narrows to matching settings', rows0 > 1 && rows1 === 1 && nav.length === 1 && nav[0] === 'Reading', `${rows0} → ${rows1}, ${nav}`);
    const before = await page.evaluate(() => window.__reader.reader.getState().playing);
    await page.keyboard.press('Space');
    check('settings: typing in the overlay doesn’t reach the reader', (await page.evaluate(() => window.__reader.reader.getState().playing)) === before);
    await page.locator('.settings-top input').fill('');
    const jumps = [];
    for (const name of ['Workspace', 'Appearance', 'Read aloud', 'Reading', 'Workspace']) {
      await page.locator('.settings-nav button', { hasText: name }).click();
      await page.waitForTimeout(150);
      jumps.push(await page.evaluate((name) => {
        const body = document.querySelector('.settings-body');
        const h = [...body.querySelectorAll('section h3')].find((x) => x.textContent === name);
        const top = h.getBoundingClientRect().top - body.getBoundingClientRect().top;
        return { on: document.querySelector('.settings-nav button.on')?.textContent, top: Math.round(top) };
      }, name));
    }
    check('settings: each section in the list jumps to the top and stays selected, even the last',
      jumps.every((j, i) => j.on === ['Workspace', 'Appearance', 'Read aloud', 'Reading', 'Workspace'][i] && j.top >= 0 && j.top < 40), JSON.stringify(jumps));
    await page.keyboard.press('Escape');
    check('settings: Escape closes it', (await page.locator('.settings-modal').count()) === 0);
    await page.locator('.top-app button[aria-label="Settings"]').click();
    await page.locator('.settings-modal').waitFor();
    await page.mouse.click(5, 300);
    check('settings: clicking outside closes it', (await page.locator('.settings-modal').count()) === 0);
  }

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
  check('pace readout stays hidden while the voice keeps the set pace', !(await page.locator('.pace').isVisible()));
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
  // the model files come from tools/voice-assets/export.py; without them the natural voice can't be checked
  const haveModels = await page.evaluate(() => fetch('/models/kokoro-timed-fp32.onnx', { method: 'HEAD' }).then((r) => r.ok).catch(() => false));
  if (!haveModels) console.log('- natural voice: skipped (no model files: run tools/voice-assets/export.py)');
  else {
    await natural('kokoro-web', 'natural voice in the browser (WebGPU) drives the words', 60000, /WebGPU/);
    const serverUp = await page.evaluate(() => fetch('/voice-api/api/status').then((r) => r.ok).catch(() => false));
    if (serverUp) await natural('kokoro-server', 'natural voice from the voice server drives the words', 60000, /server/);
    else console.log('- natural voice from the voice server: skipped (start workers/voice/server.py to include it)');
    check('the default natural voice is am_eric (clearest at speed)', await page.evaluate(() => window.__reader.engine().voice?.()) === 'am_eric',
      await page.evaluate(() => window.__reader.engine().voice?.()));
    await page.evaluate(() => window.__reader.settings.getState().set('voice', { engine: 'auto' }));
    const autoId = await page.evaluate(() => window.__reader.pickEngine().id);
    check('Automatic picks the WebGPU natural voice on this device', autoId === 'kokoro-web', autoId);

    // memory: the model unloads (≈2 GB back) and reloads from this device, with its status in view
    {
      const status = () => page.evaluate(() => { const st = window.__reader.pickEngine().status(); return { status: st.status, stage: st.stage, unloaded: !!st.unloaded, cached: !!st.cached }; });
      await page.evaluate(() => window.__reader.settings.getState().set('voice', { engine: 'kokoro-web', enabled: true }));
      await page.waitForSelector('.voice-chip[data-phase=ready]', { timeout: 5000 }).catch(() => {});
      check('the top bar shows the natural voice is ready', (await page.locator('.voice-chip').textContent().catch(() => '')).includes('Voice ready'));
      await page.evaluate(() => window.__reader.pickEngine().unload());
      let st = await status();
      check('unloading frees the model', st.status === 'idle' && st.unloaded && !(await page.evaluate(() => window.__reader.pickEngine().holdsModel())), JSON.stringify(st));
      check('the top bar says the voice was unloaded', (await page.locator('.voice-chip').textContent()).includes('unloaded'));
      const stored = st.cached; // a private (incognito) context has no room to store the 325 MB model
      const seen = new Set();
      const watch = setInterval(() => { status().then((s) => s.stage && seen.add(s.stage)).catch(() => {}); }, 50);
      await page.evaluate(() => { void window.__reader.pickEngine().prepare(); });
      const panel = await page.waitForSelector('.voice-loading', { timeout: 5000 }).then(() => page.locator('.voice-loading').innerText()).catch(() => '');
      check('while it loads, the reader says so with progress', /Loading the natural voice/.test(panel) && (await page.locator('.voice-chip[data-phase=loading]').count()) === 1, panel.replace(/\s+/g, ' ').slice(0, 90));
      await page.waitForSelector('.voice-chip[data-phase=ready]', { timeout: 60000 });
      clearInterval(watch);
      st = await status();
      check(stored ? 'it loads again from this device (no download)' : 'it loads again (this context can’t store the model, so it downloads)',
        st.status === 'ready' && (stored ? !seen.has('download') : seen.has('download')), [...seen].join(' → '));
      // only one model at a time: loading the CPU model unloads the WebGPU one
      await page.evaluate(() => window.__reader.settings.getState().set('voice', { engine: 'kokoro-wasm' }));
      await page.evaluate(() => window.__reader.pickEngine().prepare());
      await page.evaluate(() => window.__reader.settings.getState().set('voice', { engine: 'kokoro-web' }));
      st = await status();
      check('loading a second model unloads the first', st.status === 'idle' && !(await page.evaluate(() => window.__reader.pickEngine().holdsModel())), JSON.stringify(st));
      await page.evaluate(() => window.__reader.settings.getState().set('voice', { engine: 'auto', enabled: false }));
    }
  }

  // clean-up: run the rules (a new Rules clean-up); review them in the Process layout
  const clean = () => page.evaluate(() => {
    const c = window.__reader.clean.getState();
    const n = c.map?.counts();
    return { ...n, plan: c.plan ? c.plan.skippedCount : 0, say: c.plan ? c.plan.say.size : 0, sources: c.map ? [...new Set(c.map.list().map((m) => m.source))] : [] };
  });
  await page.keyboard.press(process.platform === 'darwin' ? 'Meta+k' : 'Control+k');
  await page.locator('.palette input').fill('run the rules');
  await page.keyboard.press('Enter');
  await page.waitForFunction(() => (window.__reader.clean.getState().map?.counts().pending ?? 0) >= 3, null, { timeout: 10000 });
  check('running the rules makes a Rules clean-up', await page.evaluate(() => window.__reader.clean.getState().cleanup?.origin === 'rules'));
  let c = await clean();
  check('the rules clean-up marks the page number, URL and abbreviation', c.pending >= 3, `${c.pending} pending`);
  await page.keyboard.press(process.platform === 'darwin' ? 'Meta+k' : 'Control+k');
  await page.locator('.palette input').fill('layout process');
  await page.keyboard.press('Enter');
  await page.locator('.mark-row').first().waitFor();
  check('Process layout opens the Clean-up review in the side bar', (await page.locator('.sidebar.open [data-view="review"]:not([hidden])').count()) === 1, `${await page.locator('.mark-row').count()} rows`);
  const abbrRow = page.locator('.mark-row', { hasText: 'e.g.' });
  await abbrRow.click();
  await frame.locator('.w.msel').first().waitFor();
  check('selecting a mark shows it on the page', (await frame.locator('.w.mk4').count()) >= 1 && (await frame.locator('.w.mk1').count()) >= 1);
  await abbrRow.locator('.mark-say input').fill('for instance');
  await abbrRow.locator('.mark-say input').press('Enter');
  await page.locator('.review-bulk .btn', { hasText: 'Accept' }).click();
  c = await clean();
  check('accept all', c.accepted >= 3 && c.pending === 0 && c.plan >= 1 && c.say === 1, JSON.stringify(c));
  check('accepted marks change on the page', (await frame.locator('.w.mk2').count()) >= 1 && (await frame.locator('.w.mk5').count()) >= 1);
  await page.locator('.review').press('u');
  check('undo', (await clean()).pending >= 1);
  await page.locator('.review-bulk .btn', { hasText: 'Accept' }).click();
  {
    const toggle = page.locator('.review-foot .apply-toggle input');
    await toggle.uncheck();
    const off = await page.evaluate(() => window.__reader.settings.getState().settings.clean.apply);
    await toggle.check();
    check('the Clean-up panel turns applying its marks on and off', off === false && await page.evaluate(() => window.__reader.settings.getState().settings.clean.apply));
  }

  // RSVP skips accepted marks
  await page.evaluate(() => document.activeElement?.blur()); // Space would press the focused button
  const idxOf = (w) => page.evaluate((w) => window.__reader.reader.getState().book.words.indexOf(w), w);
  const i42 = await idxOf('42'), iUrl = await idxOf('https://example.org/notes');
  await page.evaluate((i) => window.__reader.go(i), i42 - 5);
  await page.keyboard.press('9'); // 900 wpm
  const seen = new Set();
  await page.keyboard.press('Space');
  for (let t = 0; t < 200 && Math.max(0, ...seen) <= iUrl + 2; t++) { seen.add((await state()).index); await page.waitForTimeout(15); }
  await page.keyboard.press('Space');
  const past = Math.max(...seen);
  check('RSVP skips accepted marks', past > iUrl && !seen.has(i42) && !seen.has(iUrl), `passed to ${past}; saw 42: ${seen.has(i42)}, url: ${seen.has(iUrl)}`);

  // read aloud says the reworded form
  await page.evaluate(() => window.__reader.settings.getState().set('voice', { engine: 'browser' }));
  await page.evaluate((i) => window.__reader.go(i), (await idxOf('Some')) - 1);
  await page.evaluate(() => { window.speechSynthesis.spoken.length = 0; });
  await page.keyboard.press('v');
  await page.keyboard.press('Space');
  await page.waitForFunction(() => window.speechSynthesis.spoken.join(' ').includes('ravens'), null, { timeout: 5000 }).catch(() => {});
  if ((await state()).playing) await page.keyboard.press('Space');
  await page.keyboard.press('v');
  const said = (await page.evaluate(() => window.speechSynthesis.spoken)).join(' ');
  check('read aloud speaks the edited rewording', said.includes('for instance') && !said.includes('e.g.'), said.slice(0, 120));

  // the Rules clean-up's edits are saved on the server
  await page.waitForFunction(() => window.__reader.clean.getState().save === 'saved', null, { timeout: 10000 });
  const rulesId = await page.evaluate(() => window.__reader.clean.getState().cleanup?.id);
  const saved = await page.evaluate((id) => fetch(`/api/v1/cleanups/${id}`).then((r) => r.json()), rulesId);
  check('clean-up edits are saved on the server', saved.rev > 1 && saved.map.marks.filter((m) => m.status === 'accepted').length >= 3, `rev ${saved.rev}`);

  // an AI clean as a job on the reader server, through (fake) claude-runner, into a new clean-up
  await page.waitForFunction(() => window.__reader.clean.getState().profiles.some((p) => p.id === 'runner-haiku' && p.ready), null, { timeout: 10000 });
  await choose(page.locator('.review-line .select[aria-label="AI profile"]'), 'runner-haiku');
  await choose(page.locator('.review-line .select[aria-label="Where the marks go"]'), 'new');
  await page.locator('.review-line .btn', { hasText: 'Clean up with AI' }).click();
  // the Rules run left a "Done" too: wait for this run's, in a clean-up other than the Rules one
  await page.waitForFunction((rid) => { const c = window.__reader.clean.getState(); return c.cleanup?.id !== rid && !c.run.running && c.run.label !== 'Rules' && c.run.msg.startsWith('Done'); }, rulesId, { timeout: 15000 }).catch(() => {});
  const ai = await page.evaluate(() => { const c = window.__reader.clean.getState(); return { id: c.cleanup?.id, name: c.cleanup?.name, origin: c.cleanup?.origin, captions: c.map.list().filter((m) => m.category === 'caption').length }; });
  check('AI clean runs through claude-runner into a new clean-up', ai.id !== rulesId && ai.origin === 'ai' && ai.captions === 1 && runnerCalls.length >= 1
    && runnerCalls[0].profile === 'reader-clean' && runnerCalls[0].model === 'haiku', JSON.stringify(ai));
  check('the workspace picker follows to the new clean-up', await page.locator('.session-pickers .select[aria-label="Clean-up"]').getAttribute('data-value') === ai.id);
  await page.locator('.mark-row').first().click();
  await page.locator('.review').press('r');
  check('reject with r', (await clean()).rejected === 1);
  // back to the Rules clean-up: its accepted marks come back from the server
  await choose(page.locator('.session-pickers .select[aria-label="Clean-up"]'), rulesId);
  await page.waitForFunction((id) => window.__reader.clean.getState().cleanup?.id === id && !!window.__reader.clean.getState().map, rulesId, { timeout: 10000 });
  c = await clean();
  check('switching clean-ups loads the chosen one', c.accepted >= 3 && c.pending === 0, JSON.stringify(c));
  check('the choice is remembered for the book', (await page.evaluate(() => window.__reader.session.getState().cleanupId)) === rulesId
    && new globalThis.URL(page.url()).searchParams.get('c') === rulesId, page.url());

  // clean up with your own AI chat: make the prompt, paste a reply, import it into a new clean-up
  await page.locator('.review-note .btn.link', { hasText: 'Use your own AI chat' }).click();
  await page.locator('.chat-card').waitFor({ timeout: 5000 });
  const promptText = () => page.locator('.chat-prompt').innerText();
  const standard = await promptText();
  await page.locator('.chat-preset', { hasText: 'Just page clutter' }).click();
  const minimal = await promptText();
  await page.locator('.chat-cat', { hasText: 'Index' }).locator('button', { hasText: 'Skip' }).click();
  const custom = await promptText();
  check('the chat prompt follows the options', standard.includes('E2E Test Book') && standard.includes('- abbreviation:') && !minimal.includes('- index:')
    && custom.includes('- index:') && (await page.locator('.chat-card .review-note', { hasText: 'Custom' }).count()) === 1);
  await page.locator('.chat-tabs .chip', { hasText: 'Import' }).click();
  await page.locator('.chat-reply').fill('Sure!\n```json\n{"format":"reader-cleanup","done":true,"marks":[\n' +
    '{"action":"say","category":"spoken","text":"several ordinary words","before":"Beta paragraph 2 has","say":"a few plain words","reason":"test"},\n' +
    '{"action":"skip","category":"caption","text":"Not in this book at all"},\n]}\n```');
  await page.waitForFunction(() => /1<\/b> placed/.test(document.querySelector('.chat-preview')?.innerHTML ?? ''), null, { timeout: 5000 });
  check('the pasted reply is previewed', (await page.locator('.chat-unplaced summary').innerText()).includes('1'));
  await page.locator('.chat-import .btn.primary').click();
  await page.waitForFunction((id) => { const c = window.__reader.clean.getState(); return c.cleanup && c.cleanup.id !== id && c.map?.size === 1; }, rulesId, { timeout: 10000 });
  const chatMark = await page.evaluate(() => { const c = window.__reader.clean.getState(); const m = c.map.list()[0]; return { name: c.cleanup.name, say: m.say, source: m.source, status: m.status, text: window.__reader.reader.getState().book.words.slice(m.w0, m.w1).join(' ') }; });
  check('a chat reply imports as marks to review', chatMark.say === 'a few plain words' && chatMark.source === 'chat' && chatMark.status === 'pending'
    && chatMark.text === 'several ordinary words,' && chatMark.name.startsWith('AI chat') && (await page.locator('.chat-card').count()) === 0, JSON.stringify(chatMark));
  check('the imported mark shows as from your AI', (await page.locator('.mark-row .mark-src').first().innerText()) === 'your AI');
  await choose(page.locator('.session-pickers .select[aria-label="Clean-up"]'), rulesId);
  await page.waitForFunction((id) => window.__reader.clean.getState().cleanup?.id === id && !!window.__reader.clean.getState().map, rulesId, { timeout: 10000 });

  // reading options: chunks and word style
  const setReader = (patch) => page.evaluate((p) => window.__reader.settings.getState().set('reader', p), patch);
  await page.evaluate(() => document.activeElement?.blur());
  await setReader({ chunkSize: 3, chunkPhrase: false, fixation: 'bold' });
  await page.evaluate((i) => window.__reader.go(i), await idxOf('has'));
  await page.waitForTimeout(100);
  check('chunks show several words with bold starts', (await word()).includes('has several ordinary') && (await page.locator('.word b').count()) >= 3, (await word()).trim());
  await page.keyboard.press('6'); // 600 wpm
  const steps = [];
  let prevIdx = (await state()).index;
  await page.keyboard.press('Space');
  for (let t = 0; t < 120 && steps.length < 4; t++) { const i = (await state()).index; if (i !== prevIdx) { steps.push(i - prevIdx); prevIdx = i; } await page.waitForTimeout(20); }
  await page.keyboard.press('Space');
  check('RSVP advances a chunk at a time', steps.length >= 2 && steps.filter((d) => d > 1).length >= steps.length / 2, steps.join(','));

  // guided scroll
  await page.keyboard.press('g');
  await page.locator('.sv-text span.cur').first().waitFor();
  const curI = async () => +(await page.locator('.sv-text span.cur').first().getAttribute('data-i'));
  s = await state();
  check('guided scroll highlights the current chunk', (await curI()) <= s.index && s.index - (await curI()) < 3, `${await curI()} / ${s.index}`);
  const scrollFrom = s.index;
  await page.keyboard.press('Space');
  await page.waitForFunction((f) => window.__reader.reader.getState().index > f + 5, scrollFrom, { timeout: 5000 }).catch(() => {});
  await page.keyboard.press('Space');
  s = await state();
  check('guided scroll follows playback', s.index > scrollFrom + 5 && (await curI()) <= s.index && s.index - (await curI()) < 3, `${scrollFrom} → ${s.index}, highlight at ${await curI()}`);
  const target = page.locator('.sv-text span', { hasText: 'follows' }).nth(3);
  const ti = +(await target.getAttribute('data-i'));
  await target.click();
  check('clicking a word in guided scroll moves the reader', (await state()).index === ti);
  await page.keyboard.press('g');
  await setReader({ chunkSize: 1, fixation: 'pivot' });

  // speed training sets the starting pace
  await setReader({ speedRamp: { on: true, from: 325, to: 400, minutes: 10 } });
  check('speed training starts at its first pace', await page.evaluate(() => window.__reader.settings.getState().settings.reader.wpm) === 325);
  await setReader({ speedRamp: { on: false, from: 325, to: 400, minutes: 10 } });

  // Voice Lab: a silent-reading calibration, answering right once and then wrong twice
  await page.keyboard.press(process.platform === 'darwin' ? 'Meta+k' : 'Control+k');
  await page.locator('.palette input').fill('layout lab');
  await page.keyboard.press('Enter');
  await page.locator('.lab').waitFor();
  {
    const labTabs = await page.locator('.dv-tab').allInnerTexts();
    check('Lab layout is the Voice Lab on its own, without the controls bar', labTabs.length === 1 && labTabs[0].includes('Voice Lab') && (await page.locator('.controls-bar.open').count()) === 0, labTabs.join(', '));
  }
  await choose(page.locator('.lab-row .select').nth(0), 'read');
  await choose(page.locator('.lab-row .select').nth(1), 'recall');
  await page.locator('.lab-row input[type=number]').nth(0).fill('800');
  await page.locator('.lab-row input[type=number]').nth(1).fill('100');
  await page.locator('.lab .btn', { hasText: 'Start calibration' }).click();
  const answerPassage = async (right) => {
    await page.locator('.lab .btn', { hasText: 'Play passage' }).click();
    await page.locator('.lab-check legend').waitFor({ timeout: 15000 });
    const q = await page.locator('.lab-check legend').innerText();
    const ans = await page.evaluate((q) => { const p = window.__reader.passages.find((x) => x.question === q); return p.options[p.answer]; }, q);
    const labels = await page.locator('.lab-check fieldset label').allInnerTexts();
    const k = right ? labels.findIndex((t) => t.trim() === ans) : labels.findIndex((t) => t.trim() !== ans);
    await page.locator('.lab-check fieldset label').nth(k).click();
    await page.locator('.lab-check .btn', { hasText: 'Check' }).click();
    const ok = await page.locator('.lab-feedback .ok').count();
    await page.locator('.lab-feedback .btn').click();
    return ok;
  };
  const r1 = await answerPassage(true), r2 = await answerPassage(false), r3 = await answerPassage(false);
  const result = await page.locator('.lab-body h4').innerText();
  check('calibration scores answers and finds the ceiling', r1 === 1 && r2 === 0 && r3 === 0 && result.includes('830 wpm'), result);
  await page.locator('.lab-tabs .chip', { hasText: 'Profile' }).click();
  check('the profile shows the reading ceiling', (await page.locator('.lab-rec').first().innerText()).includes('830 wpm'));

  // a listening calibration with the browser voice plays the passage through the Lab's own engine
  await page.locator('.lab-tabs .chip', { hasText: 'Calibrate' }).click();
  await choose(page.locator('.lab-row .select').nth(1), 'recall');
  await choose(page.locator('.lab-config .select').first(), 'browser');
  await page.locator('.lab-row input[type=number]').nth(0).fill('300');
  await page.evaluate(() => { window.speechSynthesis.spoken.length = 0; });
  await page.locator('.lab .btn', { hasText: 'Start calibration' }).click();
  await page.locator('.lab .btn', { hasText: 'Play passage' }).click();
  await page.locator('.lab-check legend').waitFor({ timeout: 15000 });
  const heard = (await page.evaluate(() => window.speechSynthesis.spoken)).join(' ');
  const q2 = await page.locator('.lab-check legend').innerText();
  const ptext = await page.evaluate((q) => window.__reader.passages.find((x) => x.question === q).text, q2);
  check('a listening passage is spoken by the Lab', heard.includes(ptext.split(' ').slice(0, 4).join(' ')) && !(await state()).playing, heard.slice(0, 80));

  // command palette → Listen preset
  await page.keyboard.press(process.platform === 'darwin' ? 'Meta+k' : 'Control+k');
  await page.locator('.palette input').fill('layout listen');
  await page.keyboard.press('Enter');
  await page.waitForTimeout(200);
  const listenTabs = await page.locator('.dv-tab').allInnerTexts();
  check('command palette applies the Listen preset', listenTabs.length === 1 && listenTabs[0].includes('Focal'), listenTabs.join(', '));
  check('the Listen preset brings the controls bar back', (await page.locator('.controls-bar.open').count()) === 1);

  // reload: the same document, clean-up, layout and position come back
  const before = await state();
  await page.waitForTimeout(500);
  await page.reload();
  await page.waitForFunction(() => window.__reader.reader.getState().book?.title === 'E2E Test Book', null, { timeout: 15000 });
  await page.waitForSelector('.dv-tab');
  const tabsAfter = await page.locator('.dv-tab').allInnerTexts();
  check('layout persists across reload', tabsAfter.length === 1, tabsAfter.join(', '));
  await page.waitForFunction((id) => window.__reader.clean.getState().cleanup?.id === id, rulesId, { timeout: 10000 }).catch(() => {});
  let after = await state();
  check('reload reopens the document with its clean-up and position', after.index === before.index
    && (await page.evaluate(() => window.__reader.clean.getState().cleanup?.id)) === rulesId, `${before.index} → ${after.index}`);
  // leaving for the library sends the position to the server
  await page.keyboard.press('h');
  await page.locator('.library-page .lib-go').first().waitFor();
  check('H goes to the Library page', new globalThis.URL(page.url()).pathname === '/');
  check('library lists the book with progress', (await page.locator('.lib-book.reading .lib-name').innerText()).includes('E2E Test Book'));
  await page.waitForFunction((i) => fetch('/api/v1/documents').then((r) => r.json()).then((d) => d.documents[0]?.position?.index === i), before.index, { timeout: 8000, polling: 500 }).catch(() => {});
  docs = await page.evaluate(() => fetch('/api/v1/documents').then((r) => r.json()).then((d) => d.documents));
  check('the reading position is kept on the server', docs[0]?.position?.index === before.index && docs[0]?.lastCleanupId === rulesId, JSON.stringify(docs[0]?.position));
  // another device (a fresh browser context, nothing cached) opens it where it was left
  {
    const ctx2 = await browser.newContext({ viewport: { width: 1200, height: 800 } });
    await ctx2.addInitScript(FAKE_SPEECH);
    const p2 = await ctx2.newPage();
    await p2.goto(URL);
    await p2.locator('.lib-book .lib-go').first().click();
    await p2.waitForFunction(() => window.__reader.reader.getState().book?.title === 'E2E Test Book', null, { timeout: 15000 });
    await p2.waitForFunction(() => !!window.__reader.clean.getState().map, null, { timeout: 10000 });
    const o = await p2.evaluate(() => ({ index: window.__reader.reader.getState().index, cleanup: window.__reader.clean.getState().cleanup?.id, accepted: window.__reader.clean.getState().map.counts().accepted }));
    check('another device opens the book where it was left, with its clean-up', o.index === before.index && o.cleanup === rulesId && o.accepted >= 3, JSON.stringify(o));
    await ctx2.close();
  }
  await page.locator('.lib-book .lib-go').first().click();
  await page.waitForFunction(() => window.__reader.reader.getState().book !== null);
  after = await state();
  check('reading position resumes', after.index === before.index, `${before.index} → ${after.index}`);

  // PDF: books are only added on the Library page; add the PDF there, open its card, back to Read layout
  check('the workspace has no add-a-book button', (await page.locator('.topbar .icon-btn[aria-label="Add a book"]').count()) === 0);
  await page.locator('.topbar .btn', { hasText: 'Library' }).click();
  await page.locator('.library-page').waitFor();
  const [chooser2] = await Promise.all([page.waitForEvent('filechooser'), page.locator('.home-actions .btn', { hasText: 'Add books' }).click()]);
  await chooser2.setFiles(pdfPath);
  const pdfCard = page.locator('.lib-book').filter({ hasNotText: 'E2E Test Book' });
  await pdfCard.locator('.lib-go').waitFor({ timeout: 20000 });
  check('adding a book on the Library page does not open it', (await page.locator('.library-page').count()) === 1);
  await pdfCard.locator('.lib-go').click();
  await page.waitForFunction(() => window.__reader.reader.getState().book?.kind === 'pdf');
  await choose(page.locator('.preset-picker .select'), 'Read');
  s = await state();
  check('PDF opens', s.words > 10, `${s.words} words, first "${(await word()).trim()}"`);
  await page.locator('.pdf-page canvas').first().waitFor();
  await page.locator('.pdf-hl').first().waitFor();
  check('PDF page renders with the word highlighted', await page.locator('.pdf-hl').first().isVisible());
  check('PDF outline becomes chapters', (await page.locator('.toc-item').allInnerTexts()).some((t) => t.includes('Part 3')));
  await page.keyboard.press(']');
  await page.waitForTimeout(300);
  check('PDF page view follows to the next part', (await page.locator('.panel-title').innerText()).includes('Page 2'));
  // browsing the page view: chapter steps pass a chapter that starts mid-page; page steps reach every page
  const pdfChapter = async () => ((await page.locator('.original .select .select-value > span:not(.ghost)').textContent()) ?? '').trim();
  await choose(page.locator('.original .select'), 'Part 1');
  const chSeen = [];
  for (let k = 0; k < 3; k++) { await page.locator('[aria-label="Show next chapter"]').click(); await page.waitForTimeout(200); chSeen.push(await pdfChapter()); }
  check('PDF next chapter steps through a mid-page chapter', chSeen.join(',') === 'Part 2,Part 2b,Part 3', chSeen.join(','));
  await page.locator('[aria-label="Show previous chapter"]').click();
  await page.waitForTimeout(200);
  check('PDF previous chapter steps back', (await pdfChapter()) === 'Part 2b', await pdfChapter());
  await page.locator('[aria-label="Scroll through all pages"]').click(); // one page at a time
  await choose(page.locator('.original .select'), 'Part 1');
  await page.locator('[aria-label="Next page"]').click();
  await page.locator('[aria-label="Next page"]').click();
  await page.waitForTimeout(200);
  check('PDF single-page mode steps to the last page', (await page.locator('.original .panel-title').innerText()).includes('Page 3'));
  check('PDF single-page mode shows one page', (await page.locator('.pdf-page:not([hidden])').count()) === 1);
  await page.locator('[aria-label="Scroll through all pages"]').click(); // back to scrolling

  check('no page errors', errors.length === 0, errors.slice(0, 3).join(' | '));
  await page.screenshot({ path: join(tmp, 'read-layout.png') });
  console.log(`screenshot: ${join(tmp, 'read-layout.png')}`);
} catch (e) {
  check('run completed', false, e.stack || String(e));
} finally {
  await browser?.close();
  // npm runs the server in a child process (through a shell on Windows): end the whole tree
  if (process.platform === 'win32') spawnSync('taskkill', ['/pid', String(server.pid), '/T', '/F'], { stdio: 'ignore' });
  else server.kill();
  runner.close();
}
const failed = results.filter((r) => !r.ok);
console.log(`\n${results.length - failed.length}/${results.length} checks passed`);
process.exit(failed.length ? 1 : 0);
