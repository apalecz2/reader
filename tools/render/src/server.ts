/* The reader server's library API (apps/server/src/plugins/library.ts), as the renderer uses it.
 * No auth: the server is reached over the tailnet, as the app reaches it. */
import type { Cleanup, DocumentInfo, RecordingCreate, RecordingIndex, RecordingInfo } from '@reader/shared';
import type { SegmentRemote } from '@reader/voice/src/saved/remote';
import type { SavedMeta } from '@reader/voice/src/saved/store';

export class ServerError extends Error {
  constructor(readonly status: number, message: string) { super(message); this.name = 'ServerError'; }
}

export class ReaderServer {
  readonly base: string;
  constructor(readonly origin: string) { this.base = origin.replace(/\/$/, '') + '/api/v1'; }

  private async call(path: string, init?: RequestInit): Promise<Response> {
    let r: Response;
    try { r = await fetch(this.base + path, init); } catch (e) {
      throw new ServerError(0, `can't reach ${this.origin}: ${(e as Error).message}`);
    }
    if (!r.ok) {
      const body = await r.text().catch(() => '');
      let msg = body;
      try { msg = (JSON.parse(body) as { error?: string; message?: string }).error ?? msg; } catch { /* text */ }
      throw new ServerError(r.status, `${init?.method ?? 'GET'} ${path}: HTTP ${r.status}${msg ? ` (${msg.slice(0, 200)})` : ''}`);
    }
    return r;
  }

  private async json<T>(path: string, method = 'GET', body?: unknown): Promise<T> {
    const r = await this.call(path, body === undefined ? { method } : { method, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
    return (r.status === 204 ? undefined : await r.json()) as T;
  }

  documents = () => this.json<{ documents: DocumentInfo[] }>('/documents').then((r) => r.documents);
  document = (id: string) => this.json<DocumentInfo>(`/documents/${encodeURIComponent(id)}`);
  cleanup = (cid: string) => this.json<Cleanup>(`/cleanups/${encodeURIComponent(cid)}`);
  createRecording = (docId: string, c: RecordingCreate) => this.json<RecordingInfo>(`/documents/${encodeURIComponent(docId)}/recordings`, 'POST', c);

  async documentFile(id: string): Promise<{ data: Buffer; type: string }> {
    const r = await this.call(`/documents/${encodeURIComponent(id)}/file`);
    return { data: Buffer.from(await r.arrayBuffer()), type: r.headers.get('content-type') ?? '' };
  }

  /** One recording's segments and details, for RemoteSegmentStore. */
  recording(rid: string): SegmentRemote {
    const p = `/recordings/${encodeURIComponent(rid)}`;
    return {
      index: () => this.json<RecordingIndex>(p).then(({ meta, sizes }) => ({ meta, sizes })),
      put: async (key, data) => {
        await this.call(`${p}/seg/${encodeURIComponent(key)}`, { method: 'PUT', headers: { 'Content-Type': 'application/octet-stream' }, body: data as Uint8Array<ArrayBuffer> });
      },
      get: async (key) => {
        try { return new Uint8Array(await (await this.call(`${p}/seg/${encodeURIComponent(key)}`)).arrayBuffer()); } catch (e) {
          if (e instanceof ServerError && e.status === 404) return null;
          throw e;
        }
      },
      saveMeta: (meta: SavedMeta) => this.json<RecordingInfo>(`${p}/meta`, 'PUT', meta).then(() => undefined),
    };
  }
}
