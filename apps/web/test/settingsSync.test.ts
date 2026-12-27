// @vitest-environment jsdom
/* Settings between devices: changes that weren't sent go to the account at the next sign-in, and
 * never to someone else's. */
import { beforeEach, expect, it, vi } from 'vitest';
import { create } from 'zustand';

let changeUser!: (id: string | null) => void;
vi.mock('../src/auth/auth', () => {
  const useAuth = create(() => ({ status: 'signedOut', userId: null as string | null }));
  return { CLOUD: true, useAuth, onUserChange: (fn: (id: string | null) => void) => {
    changeUser = (id) => { useAuth.setState({ status: id ? 'signedIn' : 'signedOut', userId: id }); fn(id); };
  } };
});
const server = { saved: null as unknown, offline: false, saves: 0 };
vi.mock('../src/library/api', () => ({ api: {
  settings: async () => (server.saved ? { settings: server.saved, updatedAt: 1 } : null),
  saveSettings: async (s: unknown) => { if (server.offline) throw new Error('offline'); server.saves++; server.saved = s; },
} }));

const { installSettingsSync } = await import('../src/auth/settingsSync');
const { replaceSettings, useSettings } = await import('../src/state/settings');
installSettingsSync();
const wpm = () => useSettings.getState().settings.reader.wpm;
const withWpm = (n: number) => { const s = structuredClone(useSettings.getState().settings); s.reader.wpm = n; return s; };

beforeEach(() => { vi.useFakeTimers(); changeUser(null); localStorage.clear(); Object.assign(server, { saved: withWpm(300), offline: false, saves: 0 }); });

async function changeOffline() {
  changeUser('ann');
  await vi.advanceTimersByTimeAsync(0);
  expect(wpm()).toBe(300); // loaded from the account
  server.offline = true;
  replaceSettings(withWpm(450));
  await vi.advanceTimersByTimeAsync(2500);
  changeUser(null);
  server.offline = false;
}

it('sends changes made offline at the next start, then loads as usual', async () => {
  await changeOffline();
  changeUser('ann');
  await vi.advanceTimersByTimeAsync(0);
  expect(wpm()).toBe(450);
  expect((server.saved as { reader: { wpm: number } }).reader.wpm).toBe(450);
  changeUser(null);
  server.saved = withWpm(500); // another device
  changeUser('ann');
  await vi.advanceTimersByTimeAsync(0);
  expect(wpm()).toBe(500);
  expect(server.saves).toBe(1);
});

it('never sends one person’s settings to another account', async () => {
  await changeOffline();
  changeUser('bob');
  await vi.advanceTimersByTimeAsync(5000);
  expect(wpm()).toBe(300);
  expect(server.saves).toBe(0);
});
