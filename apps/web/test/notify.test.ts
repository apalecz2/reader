import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { dismiss, hud, notify, setNoticesOpen, useNotices } from '../src/state/notify';

beforeEach(() => { vi.useFakeTimers(); useNotices.setState({ items: [], log: [], open: false, unseen: 0 }); });
afterEach(() => vi.useRealTimers());
const texts = (k: 'items' | 'log') => useNotices.getState()[k].map((x) => x.text);

describe('notify', () => {
  it('updates by id, caps what shows, and expires', () => {
    notify({ id: 'v', text: 'Loading', progress: 0.1, ms: 0 });
    notify({ id: 'v', text: 'Loading', progress: 0.5, ms: 0 });
    expect(useNotices.getState().items).toHaveLength(1);
    expect(useNotices.getState().items[0].progress).toBe(0.5);
    for (let i = 0; i < 5; i++) notify({ text: `m${i}`, ms: 1000 });
    expect(texts('items')).toEqual(['m1', 'm2', 'm3', 'm4']);
    vi.advanceTimersByTime(1000);
    expect(useNotices.getState().items).toHaveLength(0);
    notify({ id: 'v', text: 'Loading', ms: 0 });
    vi.advanceTimersByTime(60_000);
    dismiss('v');
    expect(useNotices.getState().items).toHaveLength(0);
  });

  it('each leaves on its own time, and a repeated message is one', () => {
    notify({ text: 'long', ms: 5000 });
    notify({ text: 'short', ms: 1000 });
    notify({ text: 'short', ms: 1000 });
    expect(texts('items')).toEqual(['long', 'short']);
    vi.advanceTimersByTime(1000);
    expect(texts('items')).toEqual(['long']);
  });

  it('keeps only problems and background work, and marks unseen problems', () => {
    notify({ text: 'Copied' });
    hud('320 wpm');
    notify({ text: 'Save failed', error: true });
    notify({ id: 'p', text: 'Summarising', progress: null, ms: 0 });
    expect(texts('log')).toEqual(['Save failed', 'Summarising']);
    expect(useNotices.getState().unseen).toBe(1);
    setNoticesOpen(true);
    expect(useNotices.getState().unseen).toBe(0);
    setNoticesOpen(false);
    expect(useNotices.getState().items).toHaveLength(0);
    // a progress update to one already seen doesn't show again
    notify({ id: 'p', text: 'Summarising', progress: 0.5, ms: 0 });
    expect(useNotices.getState().items).toHaveLength(0);
  });

  it('the hud replaces itself', () => {
    hud('16px');
    hud('17px');
    expect(texts('items')).toEqual(['17px']);
    vi.advanceTimersByTime(900);
    expect(useNotices.getState().items).toHaveLength(0);
  });
});
