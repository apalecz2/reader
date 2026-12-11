/* The renderer must cut a book into the same keyed segments as the reader, or the player can't
 * find what it renders. The reference here is the app's own loader and segmenter under jsdom
 * (as packages/core's tests run them); the renderer runs the same code in headless Chrome.
 * A page decoded with the wrong charset once split words at dashes and quotes differently. */
import { JSDOM } from 'jsdom';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { loadFile } from '@reader/core';
import { voiceSegments } from '@reader/voice/src/kokoro/segments';
import { keySegments } from '@reader/voice/src/saved/savedSynth';
import { HTML_FILE, makeEpub, PLAIN_TEXT } from '../../../packages/core/test/fixtures';
import { epubBytes } from '../../../apps/web/e2e/fixtures.mjs';
import { ChromeHost } from '../src/chrome/host';
import { todoList } from '../src/pipeline';

const seg = (s: number, e: number, key: string) => ({ s, e, key, words: [] as string[] });

describe('todoList', () => {
  const all = [seg(0, 4, 'a'), seg(5, 9, 'b'), seg(10, 14, 'a'), seg(15, 19, 'c'), seg(20, 24, 'd')];
  it('skips stored keys and repeats, from the start', () => {
    expect(todoList(all, (k) => k === 'c').map((s) => s.key)).toEqual(['a', 'b', 'd']);
  });
  it('starts at the segment holding the word and wraps round', () => {
    expect(todoList(all, () => false, 12).map((s) => s.s)).toEqual([10, 15, 20, 5]); // 0 has the same key as 10
  });
});

/* ------------------------------------------------------------ keys: Chrome vs jsdom */

async function reference(file: File) {
  const { window } = new JSDOM('');
  const g = globalThis as Record<string, unknown>;
  const saved = { DOMParser: g.DOMParser, Node: g.Node };
  g.DOMParser = window.DOMParser; g.Node = window.Node;
  try {
    const book = await loadFile(file);
    return keySegments(voiceSegments({ words: book.words, flags: book.flags } as never)).filter((s) => !s.silent).map(({ s, e, key }) => ({ s, e, key }));
  } finally {
    Object.assign(g, saved);
  }
}

let host: ChromeHost | null = null;
beforeAll(async () => { host = await ChromeHost.start().catch(() => null); }, 60_000);
afterAll(async () => { await host?.close(); });

const books: [string, () => Promise<File>][] = [
  ['EPUB with notes, dashes, quotes and invisible characters', () => makeEpub({ nav: true, ncx: true })],
  ['the end-to-end EPUB', async () => new File([await epubBytes()], 'e2e.epub')],
  ['plain text', async () => new File([PLAIN_TEXT], 'plain.txt', { type: 'text/plain' })],
  ['HTML', async () => new File([HTML_FILE], 'page.html', { type: 'text/html' })],
];

describe('segment keys match the reader’s', () => {
  for (const [name, make] of books) {
    it(name, async (ctx) => {
      if (!host) return ctx.skip(); // no Google Chrome on this machine
      const file = await make();
      const want = await reference(file);
      const got = await host.bookSegments(Buffer.from(await file.arrayBuffer()), file.name, file.type, 'doc', null);
      expect(got.segments.map(({ s, e, key }) => ({ s, e, key }))).toEqual(want);
      expect(want.length).toBeGreaterThan(0);
    }, 60_000);
  }
});
