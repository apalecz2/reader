/* A headless Chrome page running the app's own code (page.ts): it parses the book into keyed
 * segments and does the Opus encoding, exactly as the reader does in a browser.
 *
 * Why Chrome: Node has no WebCodecs, and libopus with other settings would shift every word
 * timing by the difference in codec delay; jsdom's parser and Node's font metrics can split a
 * book (PDFs especially) into different words, which gives different segment keys. Encoding
 * runs at about 125× realtime, far ahead of synthesis. Uses the installed Google Chrome
 * (playwright-core, channel 'chrome'). */
import { readFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';
import { chromium, type Browser, type Page } from 'playwright-core';
import type { SkipMapJSON } from '@reader/core';
import type { Encoded, SavedFormat } from '@reader/voice/src/saved/codec';
import type { PageBook } from './page';

const ORIGIN = 'https://reader-render.local'; // any https origin: WebCodecs needs a secure context
const ENTRY = fileURLToPath(new URL('./page.ts', import.meta.url));
const PDFJS = join(dirname(createRequire(import.meta.url).resolve('pdfjs-dist/package.json')), 'build');

/** The PCM the browser encodes: its worker's 16-bit WAV, read back. */
export function toInt16(pcm: Float32Array): Int16Array {
  const out = new Int16Array(pcm.length);
  for (let i = 0; i < pcm.length; i++) out[i] = Math.round(Math.max(-1, Math.min(1, pcm[i])) * 32767);
  return out;
}

const b64 = (u: Uint8Array) => Buffer.from(u.buffer, u.byteOffset, u.byteLength).toString('base64');
const unb64 = (s: string) => new Uint8Array(Buffer.from(s, 'base64'));

type PageApi = {
  bookSegments(name: string, docId: string, map: SkipMapJSON | null): Promise<PageBook>;
  encode(s: string, f: string): Promise<{ packets: string[]; samples: number; description: string | null }>;
  decode(p: string[], n: number, f: string, d: string | null): Promise<{ pcm: string; rate: number }>;
};

export class ChromeHost {
  /** The document file served at /doc. */
  private doc: { body: Buffer; type: string } | null = null;

  private constructor(private browser: Browser, private page: Page) {}

  static async start(): Promise<ChromeHost> {
    const bundle = await build({ entryPoints: [ENTRY], bundle: true, format: 'iife', platform: 'browser', charset: 'utf8', write: false, logLevel: 'silent' });
    const js = bundle.outputFiles[0].text;
    const browser = await chromium.launch({ channel: 'chrome', headless: true }).catch((e: Error) => {
      throw new Error(`could not start Google Chrome (needed for Opus and for reading the book): ${e.message.split('\n')[0]}`);
    });
    try {
      const page = await browser.newPage();
      const host = new ChromeHost(browser, page);
      await page.route(`${ORIGIN}/**`, async (route) => {
        const path = new URL(route.request().url()).pathname;
        // UTF-8 said twice: the app's regexes hold literal dashes and quotes (words.ts), and a page read
        // as windows-1252 turns [—–] into a class that also matches “ and ”, splitting words differently
        if (path === '/') return route.fulfill({ contentType: 'text/html; charset=utf-8', body: `<!doctype html><meta charset="utf-8"><script>${js.replace(/<\/script/gi, '<\\/script')}</script>` });
        if (path === '/doc' && host.doc) return route.fulfill({ contentType: host.doc.type, body: host.doc.body });
        const pdf = /^\/pdfjs\/(pdf(?:\.worker)?\.min\.mjs)$/.exec(path);
        if (pdf) return route.fulfill({ contentType: 'text/javascript; charset=utf-8', body: await readFile(join(PDFJS, pdf[1])) });
        return route.fulfill({ status: 404, body: '' });
      });
      await page.goto(`${ORIGIN}/`);
      const ok = await page.evaluate(() => typeof AudioEncoder !== 'undefined' && !!(globalThis as { renderPage?: unknown }).renderPage);
      if (!ok) throw new Error('Chrome has no WebCodecs AudioEncoder');
      return host;
    } catch (e) {
      await browser.close();
      throw e;
    }
  }

  /** Parse a document as the reader does and cut it into the voice's keyed segments. */
  async bookSegments(file: Buffer, name: string, type: string, docId: string, cleanupMap: SkipMapJSON | null): Promise<PageBook> {
    this.doc = { body: file, type: type || 'application/octet-stream' };
    try {
      return await this.page.evaluate(([n, id, m]) => (globalThis as unknown as { renderPage: PageApi }).renderPage.bookSegments(n, id, m), [name, docId, cleanupMap] as const);
    } finally {
      this.doc = null;
    }
  }

  /** Encode 16-bit samples (see toInt16) as the browser does. */
  async encode(int16: Int16Array, format: SavedFormat): Promise<Encoded> {
    const r = await this.page.evaluate(([s, f]) => (globalThis as unknown as { renderPage: PageApi }).renderPage.encode(s, f),
      [b64(new Uint8Array(int16.buffer, int16.byteOffset, int16.byteLength)), format] as const);
    return { packets: r.packets.map(unb64), samples: r.samples, description: r.description ? unb64(r.description) : undefined };
  }

  /** Decode as the player does (for checks). */
  async decode(packets: Uint8Array[], samples: number, format: SavedFormat, description?: Uint8Array): Promise<{ pcm: Float32Array; rate: number }> {
    const r = await this.page.evaluate(([p, n, f, d]) => (globalThis as unknown as { renderPage: PageApi }).renderPage.decode(p, n, f, d),
      [packets.map(b64), samples, format, description ? b64(description) : null] as const);
    const u = unb64(r.pcm);
    return { pcm: new Float32Array(u.buffer.slice(u.byteOffset, u.byteOffset + u.byteLength)), rate: r.rate };
  }

  async close(): Promise<void> { await this.browser.close(); }
}
