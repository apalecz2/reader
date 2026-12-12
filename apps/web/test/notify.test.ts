import { describe, expect, it, vi } from 'vitest';
import { dismiss, notify, useNotices } from '../src/state/notify';

describe('notify', () => {
  it('updates by id, caps the stack, and expires', () => {
    vi.useFakeTimers();
    notify({ id: 'v', text: 'Loading', progress: 0.1, ms: 0 });
    notify({ id: 'v', text: 'Loading', progress: 0.5, ms: 0 });
    expect(useNotices.getState().items).toHaveLength(1);
    expect(useNotices.getState().items[0].progress).toBe(0.5);
    for (let i = 0; i < 5; i++) notify({ text: `m${i}`, ms: 1000 });
    expect(useNotices.getState().items.map((x) => x.text)).toEqual(['m1', 'm2', 'm3', 'm4']);
    vi.advanceTimersByTime(1000);
    expect(useNotices.getState().items).toHaveLength(0);
    notify({ id: 'v', text: 'Loading', ms: 0 });
    vi.advanceTimersByTime(60_000);
    dismiss('v');
    expect(useNotices.getState().items).toHaveLength(0);
    vi.useRealTimers();
  });

  it('leaves first in, first out, and merges a repeated message', () => {
    vi.useFakeTimers();
    notify({ text: 'long', ms: 5000 });
    notify({ text: 'short', ms: 1000 });
    notify({ text: 'short', ms: 1000 });
    expect(useNotices.getState().items.map((x) => x.text)).toEqual(['long', 'short']);
    vi.advanceTimersByTime(1000);
    expect(useNotices.getState().items.map((x) => x.text)).toEqual(['long', 'short']); // waits for the one above
    vi.advanceTimersByTime(4000);
    expect(useNotices.getState().items).toHaveLength(0);
    vi.useRealTimers();
  });
});
