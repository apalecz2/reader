/* The end-to-end fixtures: the reader server (a fresh one, with an empty library, for each spec
 * file), a fake claude-runner, a scripted fake speechSynthesis, and the helpers every journey uses.
 * See playwright.config.ts for how to run. */
import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import { existsSync, mkdtempSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { test as base, expect, type Browser, type BrowserContext, type Locator, type Page } from '@playwright/test';
import { stubSupabase } from './cloud';

declare global { interface Window { __reader: any } }

const here = dirname(fileURLToPath(import.meta.url));
export const web = resolve(here, '..');
export const root = resolve(web, '../..');
const books = () => process.env.E2E_BOOKS!;
export const EPUB = () => join(books(), 'e2e-book.epub');
export const PDF = () => join(books(), 'e2e-doc.pdf');
export const TITLE = 'E2E Test Book';
export const RUNNER_KEY = 'e2e-key';
export const MOD = process.platform === 'darwin' ? 'Meta' : 'Control';

/** A fake claude-runner: it marks the paragraph "Delta paragraph 2" as a caption. */
async function startRunner(): Promise<{ url: string; calls: any[]; server: Server }> {
  const calls: any[] = [];
  const server = createServer((req, res) => {
    const send = (code: number, body: unknown) => { res.writeHead(code, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(body)); };
    if (req.method === 'GET' && req.url === '/healthz') return send(200, { ok: true });
    if (req.method !== 'POST' || req.url !== '/v1/run') return send(404, { detail: 'not found' });
    if (req.headers['x-runner-key'] !== RUNNER_KEY) return send(401, { detail: 'bad key' });
    let body = '';
    req.on('data', (d) => body += d).on('end', () => {
      const r = JSON.parse(body);
      calls.push(r);
      const m = String(r.input ?? '').match(/^#(\d+) [^\n]*Delta paragraph 2 has/m);
      const marks = m ? [{ from: +m[1], to: +m[1], category: 'caption', reason: 'fake runner', confidence: 0.9 }] : [];
      setTimeout(() => send(200, { job_id: 'j' + calls.length, status: 'succeeded', result: '', structured: { marks }, usage: { input_tokens: 500, output_tokens: 20 }, cost_usd: 0 }), 300);
    });
  });
  await new Promise<void>((res) => server.listen(0, '127.0.0.1', res));
  return { url: `http://127.0.0.1:${(server.address() as any).port}`, calls, server };
}

export interface RunningServer { url: string; dataDir: string; stop: () => void }

/** Start a server process and wait for it to say where it listens (port 0: no clashes between workers). */
export async function spawnServer(cmd: string[], env: Record<string, string>): Promise<RunningServer> {
  const dataDir = mkdtempSync(join(tmpdir(), 'reader-e2e-'));
  const proc: ChildProcess = spawn(cmd[0], cmd.slice(1), {
    cwd: root, stdio: 'pipe', shell: process.platform === 'win32',
    env: { ...process.env, READER_PORT: '0', READER_HOST: '127.0.0.1', READER_DATA_DIR: join(dataDir, 'data'), ...env },
  });
  let log = '';
  const url = await new Promise<string>((res, rej) => {
    const t = setTimeout(() => rej(new Error(`reader server did not start:\n${log}`)), 60000);
    const on = (d: Buffer) => {
      log += d;
      const m = log.match(/listening at (http:\/\/127\.0\.0\.1:\d+)/i);
      if (m) { clearTimeout(t); res(m[1] + '/'); }
    };
    proc.stdout!.on('data', on);
    proc.stderr!.on('data', on);
    proc.on('exit', (code) => { clearTimeout(t); rej(new Error(`reader server exited (${code}):\n${log}`)); });
  });
  const stop = () => {
    proc.removeAllListeners('exit');
    // npm runs the server in a child process (through a shell on Windows): end the whole tree
    if (process.platform === 'win32') spawnSync('taskkill', ['/pid', String(proc.pid), '/T', '/F'], { stdio: 'ignore' });
    else proc.kill();
  };
  return { url, dataDir, stop };
}

/** The self-hosted server, serving the built app, as `npm run server` does. */
function startSelf(runnerUrl: string, env: Record<string, string>) {
  const models = join(root, 'tools/voice-assets/out');
  return spawnServer(['npm', 'run', 'start', '-w', '@reader/server'], {
    READER_WEB_DIR: join(web, 'dist'), ...(existsSync(models) ? { READER_MODELS_DIR: models } : {}),
    CLAUDE_RUNNER_URL: runnerUrl, CLAUDE_RUNNER_KEY: RUNNER_KEY, READER_VOICE_URL: process.env.READER_VOICE_URL ?? '', ...env,
  });
}

/** Speech replaced by a scripted fake: it "speaks" a word every 30 ms (at rate 1) and records what it said. */
export const FAKE_SPEECH = () => {
  class U { text: string; rate = 1; constructor(t: string) { this.text = t; } }
  const fake: any = {
    speaking: false, pending: false, paused: false, spoken: [] as string[],
    getVoices: () => [{ name: 'Fake Voice', lang: 'en-US', localService: true, default: true }],
    addEventListener() {}, removeEventListener() {},
    cancel() { this.gen = (this.gen || 0) + 1; this.speaking = false; }, resume() {},
    speak(u: any) {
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
  (window as any).SpeechSynthesisUtterance = U;
};

// expected misses: the optional voice server, a file not yet uploaded (HEAD before upload), absent model
// files, and a new cloud account's settings (404: none saved yet)
const expectedError = (url: string) => /\/voice-api\/|\/api\/v1\/documents\/[A-Za-z0-9]+\/file$|\/api\/v1\/files\/[0-9a-f]{64}$|\/models\/|\/api\/v1\/settings$/.test(url);

/** Watch a page for errors: the test fails at its end if any came that weren't expected. */
export function watchErrors(page: Page, extra: (url: string, text: string) => boolean = () => false): string[] {
  const errors: string[] = [];
  page.on('pageerror', (e) => errors.push(String(e)));
  page.on('console', (m) => {
    const url = m.location()?.url || '';
    if (m.type() === 'error' && !expectedError(url) && !extra(url, m.text())) errors.push(`${m.text()} (${url})`);
  });
  return errors;
}

/** The helpers the journeys share, for one page. */
export function helpers(page: Page) {
  const h = {
    /** Choose in one of the app's dropdowns (app/Select.tsx): the option with this value, or else this exact label. */
    async choose(trigger: Locator, want: string) {
      await trigger.click();
      const opts = page.locator('.select-list [role="option"]');
      await opts.first().waitFor();
      const byValue = opts.and(page.locator(`[data-value="${want}"]`));
      const esc = String(want).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      await ((await byValue.count()) ? byValue : opts.filter({ hasText: new RegExp(`^\\s*${esc}\\s*$`) })).first().click();
    },
    state: () => page.evaluate(() => { const s = window.__reader.reader.getState(); return { index: s.index as number, playing: s.playing as boolean, bookId: s.bookId as string, title: s.book?.title as string, words: s.book?.words.length as number, kind: s.book?.kind as string }; }),
    word: async () => ((await page.locator('.word').textContent()) ?? '').trim(),
    idxOf: (w: string) => page.evaluate((w) => window.__reader.reader.getState().book.words.indexOf(w) as number, w),
    go: (i: number) => page.evaluate((i) => window.__reader.go(i), i),
    docs: () => page.evaluate(() => window.__reader.library.getState().docs as any[]),
    clean: () => page.evaluate(() => {
      const c = window.__reader.clean.getState();
      const n = c.map?.counts();
      return { ...n, plan: c.plan ? c.plan.skippedCount : 0, say: c.plan ? c.plan.say.size : 0 } as { pending: number; accepted: number; rejected: number; plan: number; say: number };
    }),
    setReader: (patch: object) => page.evaluate((p) => window.__reader.settings.getState().set('reader', p), patch),
    setVoice: (patch: object) => page.evaluate((p) => window.__reader.settings.getState().set('voice', p), patch),
    /** Run a command from the palette (⌘/Ctrl+K). */
    async palette(text: string) {
      await page.keyboard.press(`${MOD}+k`);
      await page.locator('.palette input').fill(text);
      await page.keyboard.press('Enter');
    },
    /** Answer the app's own question (app/Dialog.tsx's confirmAction). */
    async confirm(yes: boolean) {
      await page.locator('.confirm .btn' + (yes ? '.destructive' : ':not(.destructive)')).click();
      await expect(page.locator('.confirm')).toHaveCount(0);
    },
    preset: (name: string) => h.choose(page.locator('.preset-picker .select'), name),
    frame: () => page.frameLocator('.book-frame'),
    /** Add a book on the Library page, through its file picker. */
    async addBook(path: string) {
      const [chooser] = await Promise.all([page.waitForEvent('filechooser'), page.locator('.home-actions .btn', { hasText: 'Add books' }).click()]);
      await chooser.setFiles(path);
    },
    /** From the Library page, open the book with this title and wait until it is loaded. */
    async openBook(title: string) {
      await page.locator('.lib-book', { hasText: title }).locator('.lib-go').click();
      await page.waitForFunction((t) => window.__reader.reader.getState().book?.title === t, title, { timeout: 15000 });
      await page.waitForSelector('.dv-tab');
    },
    /** Go to the library, add the test EPUB and open it (the usual start of a journey). */
    async startWithEpub() {
      await page.goto('/');
      await h.addBook(EPUB());
      await page.locator('.lib-book .lib-name', { hasText: TITLE }).waitFor({ timeout: 20000 });
      await h.openBook(TITLE);
    },
  };
  return h;
}

export type App = ReturnType<typeof helpers>;

interface Fixtures {
  /** Extra environment for this spec file's server (test.use({ serverEnv })). */
  serverEnv: Record<string, string>;
  /** Console errors this spec expects (by URL or text), e.g. while the server is cut off. */
  allowedErrors: RegExp | null;
  server: RunningServer;
  app: App & { errors: string[] };
  /** Another device: a fresh browser context (nothing cached) on the same server. */
  newDevice: () => Promise<{ context: BrowserContext; page: Page; app: App }>;
}
interface WorkerFixtures {
  runner: { url: string; calls: any[] };
  servers: { file?: string; srv?: RunningServer };
}

export const contextOptions = { viewport: { width: 1500, height: 900 } };

export async function deviceIn(browser: Browser, baseURL: string, cloud = false) {
  const context = await browser.newContext({ ...contextOptions, baseURL });
  await context.addInitScript(FAKE_SPEECH);
  if (cloud) await stubSupabase(context);
  const page = await context.newPage();
  return { context, page, app: helpers(page) };
}

export const test = base.extend<Fixtures, WorkerFixtures>({
  runner: [async ({}, use) => {
    const r = await startRunner();
    await use(r);
    r.server.close();
  }, { scope: 'worker' }],
  servers: [async ({}, use) => {
    const s: WorkerFixtures['servers'] = {};
    await use(s);
    s.srv?.stop();
  }, { scope: 'worker' }],
  serverEnv: [{}, { option: true }],
  allowedErrors: [null, { option: true }],
  // a new server (an empty library) for each spec file, and for each repeat of it, so no run of a
  // journey sees another's books or saved state
  server: async ({ servers, runner, serverEnv }, use, info) => {
    const key = `${info.file}#${info.repeatEachIndex}`;
    if (servers.file !== key) {
      servers.srv?.stop();
      servers.srv = info.project.name === 'cloud'
        ? await spawnServer(['npx', 'tsx', 'apps/web/e2e/cloud-server.ts'], { READER_WEB_DIR: join(web, 'dist-cloud'), ...serverEnv })
        : await startSelf(runner.url, serverEnv);
      servers.file = key;
    }
    await use(servers.srv!);
  },
  baseURL: async ({ server }, use) => use(server.url),
  context: async ({ context }, use, info) => {
    await context.addInitScript(FAKE_SPEECH);
    if (info.project.name === 'cloud') await stubSupabase(context);
    await use(context);
  },
  app: async ({ page, allowedErrors }, use) => {
    const errors = watchErrors(page, (url, text) => !!allowedErrors && (allowedErrors.test(url) || allowedErrors.test(text)));
    await use(Object.assign(helpers(page), { errors }));
    expect(errors, 'errors in the page').toEqual([]);
  },
  newDevice: async ({ browser, server }, use, info) => {
    const opened: BrowserContext[] = [];
    await use(async () => { const d = await deviceIn(browser, server.url, info.project.name === 'cloud'); opened.push(d.context); return d; });
    for (const c of opened) await c.close();
  },
});

export { expect };
