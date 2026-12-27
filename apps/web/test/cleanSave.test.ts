// @vitest-environment jsdom
/* Clean-up autosave against a fake server: offline saves retry until they land (also after
 * leaving the book), and a conflict keeps this device's marks as a copy before loading the latest. */
import { loadText } from '@reader/core';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { create } from 'zustand';

vi.mock('../src/state/session', () => ({
  useSession: create(() => ({ docId: null as string | null, doc: null as unknown, cleanupId: null as string | null, recordingId: null })),
  chooseCleanup: vi.fn(),
  isSample: () => false,
}));
vi.mock('../src/library/library', () => ({ refreshDoc: vi.fn(async () => undefined) }));
const cached = new Map<string, any>();
vi.mock('../src/library/db', () => ({ cache: {
  putCleanup: async (c: any) => { cached.set(c.id, c); }, cleanup: async (id: string) => cached.get(id), removeCleanup: async (id: string) => { cached.delete(id); },
} }));

const { installClean, useClean } = await import('../src/state/clean');
const { setBookState } = await import('../src/state/reader');
const { useSession } = await import('../src/state/session');

type Put = { id: string; rev: string | null; marks: number };
let mode: 'ok' | 'offline' | 'conflict' = 'ok';
let copyFails = false;
const removed: string[] = [];
const puts: Put[] = [];
const created: string[] = [];
/** While set, saves wait for it (a save in flight). */
let gate: Promise<void> | null = null;
const info = (id: string, rev = 1) => ({ id, documentId: 'd', name: 'Mine', origin: 'manual', createdAt: 0, updatedAt: 0, rev, marks: 0 });

vi.stubGlobal('fetch', async (url: string, init: RequestInit = {}) => {
  const method = init.method ?? 'GET';
  const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
  let m: RegExpMatchArray | null;
  if (url.endsWith('/ai/profiles')) return json({ profiles: [] });
  if (method === 'POST' && url.endsWith('/documents/d/cleanups')) {
    const name = JSON.parse(String(init.body)).name;
    created.push(name);
    return json({ ...info('copy'), name, map: null }, 201);
  }
  if ((m = url.match(/\/cleanups\/(\w+)$/))) {
    if (method === 'GET') return json({ ...info(m[1]), map: null });
    if (method === 'DELETE') { removed.push(m[1]); return new Response(null, { status: 204 }); }
    const rev = new Headers(init.headers).get('If-Match');
    if (m[1] !== 'copy' && mode === 'offline') throw new TypeError('Failed to fetch');
    if (gate) await gate;
    if (m[1] === 'copy' && copyFails) return json({ error: 'full' }, 413);
    puts.push({ id: m[1], rev, marks: JSON.parse(String(init.body)).marks.length });
    if (m[1] !== 'copy' && mode === 'conflict') return json({ error: 'this clean-up was changed elsewhere' }, 409);
    return json(info(m[1], Number(rev) + 1));
  }
  return json({ error: 'not found' }, 404);
});

async function open(cleanupId: string) {
  useSession.setState({ docId: 'd', cleanupId, doc: {} as never });
  await vi.waitFor(() => expect(useClean.getState().cleanup?.id).toBe(cleanupId));
  return useClean.getState().map!;
}
const mark = (id: string, w0: number) => ({ id, w0, w1: w0 + 1, category: 'url', reason: '' });

describe('clean-up autosave', async () => {
  const book = await loadText('One two three four five six seven eight nine ten eleven twelve.', 'Book');
  installClean();
  setBookState(book, 'd', 0);

  afterEach(() => { vi.useRealTimers(); puts.length = 0; created.length = 0; mode = 'ok'; copyFails = false; removed.length = 0; });

  it('retries a save that failed offline until the server is back', async () => {
    const map = await open('c1');
    vi.useFakeTimers();
    mode = 'offline';
    map.addProposals([mark('a', 1)]);
    await vi.advanceTimersByTimeAsync(700);
    expect(useClean.getState().save).toBe('unsaved');
    mode = 'ok';
    await vi.advanceTimersByTimeAsync(10_000);
    expect(puts).toEqual([{ id: 'c1', rev: '1', marks: 1 }]);
    expect(useClean.getState().save).toBe('saved');
  });

  it('on a conflict, keeps this device’s marks as a copy, then loads the latest', async () => {
    const map = await open('c2');
    vi.useFakeTimers();
    mode = 'conflict';
    map.addProposals([mark('a', 1), mark('b', 4)]);
    await vi.advanceTimersByTimeAsync(700);
    vi.useRealTimers();
    mode = 'ok';
    await vi.waitFor(() => expect(useClean.getState().map).not.toBe(map));
    expect(created).toEqual(['Mine (this device)']);
    expect(puts).toEqual([{ id: 'c2', rev: '1', marks: 2 }, { id: 'copy', rev: '1', marks: 2 }]);
    expect(useClean.getState().map!.list()).toHaveLength(0);
  });

  it('an edit made while a save is in flight is saved before switching clean-ups', async () => {
    const map = await open('c3');
    let release!: () => void;
    gate = new Promise((r) => { release = r; });
    vi.useFakeTimers();
    map.addProposals([mark('a', 1)]);
    await vi.advanceTimersByTimeAsync(700); // the first save is now waiting on the server
    map.addProposals([mark('b', 4)]);
    gate = null;
    release();
    await vi.advanceTimersByTimeAsync(0);
    expect(useClean.getState().save).toBe('unsaved');
    vi.useRealTimers();
    useSession.setState({ cleanupId: 'c4' }); // switching flushes the waiting save
    await vi.waitFor(() => expect(useClean.getState().cleanup?.id).toBe('c4'));
    expect(puts).toEqual([{ id: 'c3', rev: '1', marks: 1 }, { id: 'c3', rev: '2', marks: 2 }]);
  });

  /** Mark `id` offline, then open another clean-up. */
  async function editOfflineAndLeave(id: string) {
    const map = await open(id);
    vi.useFakeTimers();
    mode = 'offline';
    map.addProposals([mark('a', 1)]);
    await vi.advanceTimersByTimeAsync(700);
    vi.useRealTimers();
    await open('other');
    expect(puts).toEqual([]);
  }

  it('marks made offline are sent when the clean-up is opened again', async () => {
    await editOfflineAndLeave('c5');
    mode = 'ok';
    expect((await open('c5')).list()).toHaveLength(1);
    expect(puts).toEqual([{ id: 'c5', rev: '1', marks: 1 }]);
    expect(useClean.getState()).toMatchObject({ save: 'saved', cleanup: { rev: 2 } });
    expect(cached.get('c5').unsent).toBeUndefined();
  });

  it('…and still shown while offline', async () => {
    await editOfflineAndLeave('c6');
    expect((await open('c6')).list()).toHaveLength(1);
    expect(cached.get('c6').unsent).toBe(true);
  });

  it('…and kept as a copy if another device saved meanwhile', async () => {
    await editOfflineAndLeave('c7');
    mode = 'conflict';
    expect((await open('c7')).list()).toHaveLength(0);
    expect(puts.at(-1)).toEqual({ id: 'copy', rev: '1', marks: 1 });
    expect(created).toHaveLength(1);
    expect(cached.get('c7').unsent).toBeUndefined();
  });

  it('…and stay on this device if that copy can’t be saved', async () => {
    await editOfflineAndLeave('c8');
    mode = 'conflict';
    copyFails = true;
    expect((await open('c8')).list()).toHaveLength(1);
    expect(cached.get('c8')).toMatchObject({ unsent: true, rev: 1 });
    expect(removed).toEqual(['copy']);
  });
});
