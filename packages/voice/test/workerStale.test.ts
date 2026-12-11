/* The voice worker notices a new export of the model files on the server. */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { stale } from '../src/kokoro/worker';

const cached = (h: Record<string, string>) => new Response('x', { headers: h });
const server = (h: Record<string, string> | Error) => vi.stubGlobal('fetch', async () => { if (h instanceof Error) throw h; return new Response(null, { headers: h }); });

describe('stale', () => {
  afterEach(() => vi.unstubAllGlobals());

  it('compares ETags, else sizes', async () => {
    server({ ETag: 'W/"b"', 'Content-Length': '10' });
    expect(await stale('/m', cached({ ETag: 'W/"a"', 'Content-Length': '10' }))).toBe(true);
    expect(await stale('/m', cached({ ETag: 'W/"b"', 'Content-Length': '99' }))).toBe(false);
    expect(await stale('/m', cached({ 'Content-Length': '12' }))).toBe(true);   // cached before ETags were kept
    expect(await stale('/m', cached({ 'Content-Length': '10' }))).toBe(false);
  });

  it('keeps the cache when the server is unreachable or says nothing', async () => {
    server(new TypeError('Failed to fetch'));
    expect(await stale('/m', cached({ ETag: 'a' }))).toBe(false);
    server({});
    expect(await stale('/m', cached({ ETag: 'a', 'Content-Length': '1' }))).toBe(false);
  });
});
