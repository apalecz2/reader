// @vitest-environment jsdom
/* "Remove unused parts" deletes only when the reading is the recording's own: with its
 * clean-up unapplied or not loaded, every stored segment looks unused. */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { create } from 'zustand';

const rec = { id: 'r', documentId: 'd', cleanupId: 'c' };
const pruned: string[][] = [];
vi.mock('../src/state/session', () => ({
  currentRecording: () => rec, chooseRecording: vi.fn(), isSample: () => false,
  useSession: create(() => ({ docId: 'd', cleanupId: 'c', recordingId: 'r' })),
}));
vi.mock('../src/state/clean', () => ({ useClean: create(() => ({ cleanup: { id: 'c' } as { id: string } | null, map: {} as unknown })) }));
vi.mock('../src/library/library', () => ({ refreshDoc: vi.fn(async () => undefined) }));
vi.mock('../src/library/api', () => ({
  ApiError: class extends Error {},
  api: { pruneRecording: vi.fn(async (_rid: string, keep: string[]) => { pruned.push(keep); return { removed: 0 }; }) },
}));

const { pruneRecording, unusedSegments, useSavedSpeech } = await import('../src/voice/savedSpeech');
const { useClean } = await import('../src/state/clean');
const { useSettings } = await import('../src/state/settings');

const store = { readOnly: false, has: () => true, unused: (keep: string[]) => ['old1', 'old2', 'kept'].filter((k) => !keep.includes(k)), forget: vi.fn() };
useSavedSpeech.setState({ store: store as never, segments: [{ key: 'kept' }] as never });

describe('pruneRecording', () => {
  afterEach(() => { pruned.length = 0; useSettings.getState().set('clean', { apply: true }); useClean.setState({ cleanup: { id: 'c' }, map: {} } as never); });

  it('removes nothing while the recording’s clean-up isn’t applied', async () => {
    useSettings.getState().set('clean', { apply: false });
    expect(unusedSegments()).toBe(0);
    expect(await pruneRecording()).toBe(0);
    expect(pruned).toEqual([]);
  });

  it('removes nothing while the recording’s clean-up is still loading', async () => {
    useClean.setState({ cleanup: null, map: null } as never);
    expect(await pruneRecording()).toBe(0);
    expect(pruned).toEqual([]);
  });

  it('removes what the reading no longer uses once it is the recording’s', async () => {
    expect(unusedSegments()).toBe(2);
    expect(await pruneRecording()).toBe(2);
    expect(pruned).toEqual([['kept']]);
  });
});
