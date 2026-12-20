/* The blob store: book files, attached files and recording segments, by key.
 *
 *   <owner>/files/<sha256>               a file, stored once per owner by its hash
 *   <owner>/rec/<recording>/<key>.seg    one recording segment
 *
 * Two implementations behind one interface:
 *   disk   a folder (self-hosted). Clients upload through PUT /api/v1/blobs/:token, a signed,
 *          expiring token naming the key, the size and the hash, which the server checks as the
 *          bytes stream in; files are served by the library routes directly.
 *   s3     any S3 API (Cloudflare R2, MinIO, AWS). Clients upload and download with presigned
 *          URLs, so the bytes never pass through the API (the API stays small and stateless).
 *
 * Keys are built by the library from validated parts (uuid, hex hash, ids, segment keys), never
 * from raw input; the disk store checks every path stays under its root anyway. */
import { createHash, createHmac, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import { createReadStream, createWriteStream } from 'node:fs';
import { mkdir, readFile, rename, rm, stat, writeFile } from 'node:fs/promises';
import { dirname, join, resolve, sep } from 'node:path';
import type { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { AwsClient } from 'aws4fetch';

/** Where a client sends one object. */
export interface UploadTarget { url: string; method: 'PUT'; headers: Record<string, string> }

/** How to give a client one object: a URL to fetch it from, or the bytes to stream. */
export type BlobRead = { redirect: string } | { stream: Readable; size: number };

export interface BlobStore {
  readonly kind: 'disk' | 's3';
  /** Write an object from the server (segments, imports). */
  put(key: string, data: Buffer): Promise<void>;
  /** Read an object on the server (export, tests); null if missing. */
  get(key: string): Promise<Buffer | null>;
  /** An object's size; null if missing. */
  size(key: string): Promise<number | null>;
  /** Where a client uploads `key`: `size` bytes with this SHA-256 (hex). */
  uploadTarget(key: string, o: { size: number; sha256: string }): Promise<UploadTarget>;
  /** How a client reads `key` (null: missing, as far as the store can tell cheaply). */
  read(key: string): Promise<BlobRead | null>;
  /** Delete one key, or every key under a prefix ending in '/'. */
  delete(keyOrPrefix: string): Promise<void>;
  /** Is the store reachable? (health) */
  check(): Promise<void>;
}

const TTL_S = 60 * 60;

/* ------------------------------------------------------------------ disk */

interface UploadToken { k: string; n: number; h: string; e: number }

export class DiskBlobStore implements BlobStore {
  readonly kind = 'disk';
  private secret: Buffer;

  /** `apiBase`: where the upload route is, as the browser sees it (e.g. /api). */
  constructor(readonly root: string, private apiBase = '/api', secret?: string) {
    this.root = resolve(root);
    // tokens live an hour; a new secret per process only costs uploads in flight across a restart
    this.secret = secret ? Buffer.from(secret) : randomBytes(32);
  }

  private path(key: string): string {
    const p = resolve(this.root, key);
    if (!p.startsWith(this.root + sep)) throw new Error(`bad blob key ${key}`);
    return p;
  }

  async put(key: string, data: Buffer) {
    const p = this.path(key);
    await mkdir(dirname(p), { recursive: true });
    const tmp = `${p}.${randomUUID()}.part`;
    await writeFile(tmp, data);
    await rename(tmp, p);
  }

  async get(key: string) {
    try { return await readFile(this.path(key)); } catch { return null; }
  }

  async size(key: string) {
    try { return (await stat(this.path(key))).size; } catch { return null; }
  }

  async uploadTarget(key: string, o: { size: number; sha256: string }): Promise<UploadTarget> {
    const tok: UploadToken = { k: key, n: o.size, h: o.sha256, e: Math.floor(Date.now() / 1000) + TTL_S };
    const body = Buffer.from(JSON.stringify(tok)).toString('base64url');
    const sig = createHmac('sha256', this.secret).update(body).digest('base64url');
    return { url: `${this.apiBase}/v1/blobs/${body}.${sig}`, method: 'PUT', headers: { 'Content-Type': 'application/octet-stream' } };
  }

  /** Check an upload token; null if forged or expired. */
  openToken(token: string): UploadToken | null {
    const [body, sig] = token.split('.');
    if (!body || !sig) return null;
    const want = createHmac('sha256', this.secret).update(body).digest();
    const got = Buffer.from(sig, 'base64url');
    if (got.length !== want.length || !timingSafeEqual(got, want)) return null;
    try {
      const t = JSON.parse(Buffer.from(body, 'base64url').toString()) as UploadToken;
      return t.e * 1000 > Date.now() ? t : null;
    } catch { return null; }
  }

  /** Receive an upload: stream to a temporary file, check its size and hash, then move it in place. */
  async receive(t: UploadToken, body: Readable): Promise<void> {
    const p = this.path(t.k);
    await mkdir(dirname(p), { recursive: true });
    const tmp = `${p}.${randomUUID()}.part`;
    const hash = createHash('sha256');
    let n = 0;
    try {
      await pipeline(body, async function* (src) {
        for await (const chunk of src as AsyncIterable<Buffer>) {
          n += chunk.length;
          if (n > t.n) throw new UploadError(`more than the ${t.n} bytes announced`);
          hash.update(chunk);
          yield chunk;
        }
      }, createWriteStream(tmp));
      if (n !== t.n) throw new UploadError(`${n} bytes, not the ${t.n} announced`);
      const h = hash.digest('hex');
      if (h !== t.h) throw new UploadError(`the file's SHA-256 is ${h}, not ${t.h}`);
      await rename(tmp, p);
    } finally {
      await rm(tmp, { force: true });
    }
  }

  async read(key: string): Promise<BlobRead | null> {
    const p = this.path(key);
    try {
      const { size } = await stat(p);
      return { stream: createReadStream(p), size };
    } catch { return null; }
  }

  async delete(keyOrPrefix: string) {
    await rm(this.path(keyOrPrefix.replace(/\/$/, '')), { recursive: true, force: true });
  }

  async check() { await mkdir(this.root, { recursive: true }); }
}

export class UploadError extends Error {}

/* -------------------------------------------------------------------- s3 */

export interface S3Options {
  /** e.g. https://<account>.r2.cloudflarestorage.com */
  endpoint: string;
  bucket: string;
  accessKeyId: string;
  secretAccessKey: string;
  region?: string;
  fetch?: typeof fetch;
}

export class S3BlobStore implements BlobStore {
  readonly kind = 's3';
  private aws: AwsClient;
  private f: typeof fetch;

  constructor(private o: S3Options) {
    this.aws = new AwsClient({ accessKeyId: o.accessKeyId, secretAccessKey: o.secretAccessKey, service: 's3', region: o.region ?? 'auto' });
    this.f = o.fetch ?? ((...a) => fetch(...a));
  }

  private url(key = '') { return `${this.o.endpoint.replace(/\/$/, '')}/${this.o.bucket}/${key}`; }

  private async send(url: string, init: RequestInit = {}): Promise<Response> {
    return this.f(await this.aws.sign(url, init));
  }

  private async presign(key: string, method: 'GET' | 'PUT'): Promise<string> {
    const u = new URL(this.url(key));
    u.searchParams.set('X-Amz-Expires', String(TTL_S));
    return (await this.aws.sign(u.toString(), { method, aws: { signQuery: true } })).url;
  }

  async put(key: string, data: Buffer) {
    const r = await this.send(this.url(key), { method: 'PUT', body: data as unknown as BodyInit });
    if (!r.ok) throw new Error(`blob store: PUT ${key}: HTTP ${r.status}`);
  }

  async get(key: string) {
    const r = await this.send(this.url(key));
    if (r.status === 404) return null;
    if (!r.ok) throw new Error(`blob store: GET ${key}: HTTP ${r.status}`);
    return Buffer.from(await r.arrayBuffer());
  }

  async size(key: string) {
    const r = await this.send(this.url(key), { method: 'HEAD' });
    if (r.status === 404) return null;
    if (!r.ok) throw new Error(`blob store: HEAD ${key}: HTTP ${r.status}`);
    return Number(r.headers.get('content-length') ?? 0);
  }

  // shortcut: the size and hash aren't part of the signature (R2 has no POST policies), so the
  // commit counts the stored size, an upload never committed is swept after the URL expires, and
  // a wrong hash only affects the uploader's own copy. Sign x-amz-checksum-sha256 if R2 enforces it.
  async uploadTarget(key: string): Promise<UploadTarget> {
    return { url: await this.presign(key, 'PUT'), method: 'PUT', headers: { 'Content-Type': 'application/octet-stream' } };
  }

  async read(key: string): Promise<BlobRead> { return { redirect: await this.presign(key, 'GET') }; }

  /** The first page (up to 1000) of keys under a prefix. */
  private async listPage(prefix: string): Promise<string[]> {
    const u = new URL(this.url());
    u.searchParams.set('list-type', '2');
    u.searchParams.set('prefix', prefix);
    const r = await this.send(u.toString());
    if (!r.ok) throw new Error(`blob store: list ${prefix}: HTTP ${r.status}`);
    return [...(await r.text()).matchAll(/<Key>([^<]+)<\/Key>/g)].map((m) => m[1]);
  }

  private async deleteOne(key: string) {
    const r = await this.send(this.url(key), { method: 'DELETE' });
    if (!r.ok && r.status !== 404) throw new Error(`blob store: DELETE ${key}: HTTP ${r.status}`);
  }

  async delete(keyOrPrefix: string) {
    if (!keyOrPrefix.endsWith('/')) return this.deleteOne(keyOrPrefix);
    // list the first page again after deleting it, rather than paging through a listing that changes
    for (let page = await this.listPage(keyOrPrefix); page.length; page = await this.listPage(keyOrPrefix)) {
      for (let i = 0; i < page.length; i += 8) await Promise.all(page.slice(i, i + 8).map((k) => this.deleteOne(k)));
    }
  }

  async check() {
    const u = new URL(this.url());
    u.searchParams.set('list-type', '2');
    u.searchParams.set('max-keys', '1');
    const r = await this.send(u.toString());
    if (!r.ok) throw new Error(`blob store: HTTP ${r.status}`);
  }
}

/** Keys, from validated parts only. */
export const keys = {
  file: (owner: string, sha: string) => `${owner}/files/${sha}`,
  segment: (owner: string, rid: string, key: string) => `${owner}/rec/${rid}/${key}.seg`,
  recording: (owner: string, rid: string) => `${owner}/rec/${rid}/`,
  owner: (owner: string) => `${owner}/`,
};

/** Join for the disk root, so callers needn't import path. */
export const blobRoot = (dataDir: string) => join(dataDir, 'blobs');
