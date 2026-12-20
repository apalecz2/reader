/* The blob stores on their own: the S3 store's requests (against a fake S3), and the disk store's
 * signed upload tokens. */
import { createHash } from 'node:crypto';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { describe, expect, it } from 'vitest';
import { DiskBlobStore, S3BlobStore, UploadError } from '../src/blobs';

describe('S3 store', () => {
  // a fake bucket: PUT/GET/HEAD/DELETE by key, and list-type=2 paged two keys at a time
  const objects = new Map<string, Buffer>();
  const calls: string[] = [];
  const fake = (async (req: Request) => {
    const u = new URL(req.url);
    expect(req.headers.get('authorization')).toMatch(/^AWS4-HMAC-SHA256 Credential=AK\//);
    const key = decodeURIComponent(u.pathname.replace(/^\/bucket\/?/, ''));
    calls.push(`${req.method} ${key}${u.searchParams.has('list-type') ? `?prefix=${u.searchParams.get('prefix')}` : ''}`);
    if (u.searchParams.get('list-type') === '2') {
      const all = [...objects.keys()].filter((k) => k.startsWith(u.searchParams.get('prefix') ?? '')).sort();
      const from = Number(u.searchParams.get('continuation-token') ?? 0);
      const page = all.slice(from, from + 2);
      const more = from + 2 < all.length;
      return new Response(`<ListBucketResult>${page.map((k) => `<Contents><Key>${k}</Key></Contents>`).join('')}<IsTruncated>${more}</IsTruncated>` +
        `${more ? `<NextContinuationToken>${from + 2}</NextContinuationToken>` : ''}</ListBucketResult>`);
    }
    if (req.method === 'PUT') { objects.set(key, Buffer.from(await req.arrayBuffer())); return new Response(null, { status: 200 }); }
    const o = objects.get(key);
    if (req.method === 'DELETE') { objects.delete(key); return new Response(null, { status: 204 }); }
    if (!o) return new Response('NoSuchKey', { status: 404 });
    return new Response(req.method === 'HEAD' ? null : new Uint8Array(o), { headers: { 'content-length': String(o.length) } });
  }) as unknown as typeof fetch;
  const s3 = new S3BlobStore({ endpoint: 'https://acct.r2.example', bucket: 'bucket', accessKeyId: 'AK', secretAccessKey: 'SK', fetch: fake });

  it('puts, gets, sizes and deletes objects', async () => {
    await s3.put('u/files/abc', Buffer.from('hello'));
    expect((await s3.get('u/files/abc'))?.toString()).toBe('hello');
    expect(await s3.size('u/files/abc')).toBe(5);
    expect(await s3.size('u/files/none')).toBeNull();
    await s3.delete('u/files/abc');
    expect(await s3.get('u/files/abc')).toBeNull();
  });

  it('deletes a prefix across list pages', async () => {
    for (const k of ['u/rec/r1/a.seg', 'u/rec/r1/b.seg', 'u/rec/r1/c.seg', 'u/rec/r2/a.seg']) await s3.put(k, Buffer.from('x'));
    calls.length = 0;
    await s3.delete('u/rec/r1/');
    expect([...objects.keys()]).toEqual(['u/rec/r2/a.seg']);
    expect(calls.filter((c) => c.startsWith('GET')).length).toBe(3); // two pages, then an empty one
  });

  it('presigns uploads and downloads for an hour, without the secret in them', async () => {
    const up = await s3.uploadTarget('u/files/abc');
    const u = new URL(up.url);
    expect(u.origin + u.pathname).toBe('https://acct.r2.example/bucket/u/files/abc');
    expect(u.searchParams.get('X-Amz-Expires')).toBe('3600');
    expect(u.searchParams.get('X-Amz-Signature')).toMatch(/^[0-9a-f]{64}$/);
    expect(up.url).not.toContain('SK');
    const down = await s3.read('u/files/abc');
    expect('redirect' in down && new URL(down.redirect).searchParams.get('X-Amz-Credential')).toMatch(/^AK\//);
  });
});

describe('disk store uploads', () => {
  const data = Buffer.from('a book');
  const sha = createHash('sha256').update(data).digest('hex');
  const disk = new DiskBlobStore(mkdtempSync(join(tmpdir(), 'reader-blobs-')), '/api', 'secret');
  const tokenOf = async (size = data.length, h = sha) => (await disk.uploadTarget(`u/files/${sha}`, { size, sha256: h })).url.split('/').pop()!;

  it('accepts the announced bytes', async () => {
    const t = disk.openToken(await tokenOf())!;
    await disk.receive(t, Readable.from([data]));
    expect((await disk.get(`u/files/${sha}`))?.equals(data)).toBe(true);
  });

  it('refuses tampered tokens, other sizes and other hashes', async () => {
    const tok = await tokenOf();
    const [body, sig] = tok.split('.');
    const forged = Buffer.from(JSON.stringify({ ...JSON.parse(Buffer.from(body, 'base64url').toString()), n: 1e9 })).toString('base64url');
    expect(disk.openToken(`${forged}.${sig}`)).toBeNull();
    expect(disk.openToken(`${body}.x${sig.slice(1)}`)).toBeNull();
    await expect(disk.receive(disk.openToken(await tokenOf(3))!, Readable.from([data]))).rejects.toBeInstanceOf(UploadError);
    await expect(disk.receive(disk.openToken(await tokenOf(data.length, '0'.repeat(64)))!, Readable.from([data]))).rejects.toThrow('SHA-256');
  });

  it('keeps keys inside its folder', async () => {
    await expect(disk.put('../escape', data)).rejects.toThrow('bad blob key');
  });
});
