/* User settings store, persisted to localStorage and validated by the shared schema. */
import { create } from 'zustand';
import { parseSettings, type Settings } from '@reader/shared';

const KEY = 'reader:settings';

function load(): Settings {
  try { return parseSettings(JSON.parse(localStorage.getItem(KEY) || '{}')); } catch { return parseSettings({}); }
}

interface SettingsState {
  settings: Settings;
  /** Update one section, e.g. set('reader', { wpm: 400 }). */
  set<K extends keyof Omit<Settings, 'version'>>(section: K, patch: Partial<Settings[K]>): void;
}

export const useSettings = create<SettingsState>((set, get) => ({
  settings: load(),
  set(section, patch) {
    const next = parseSettings({ ...get().settings, [section]: { ...get().settings[section], ...patch } });
    try { localStorage.setItem(KEY, JSON.stringify(next)); } catch { /* storage unavailable */ }
    set({ settings: next });
  },
}));

export const getSettings = () => useSettings.getState().settings;

/** Replace every setting (the account's, from another device), validated like the rest. */
export function replaceSettings(raw: unknown): void {
  const next = parseSettings(raw);
  try { localStorage.setItem(KEY, JSON.stringify(next)); } catch { /* storage unavailable */ }
  useSettings.setState({ settings: next });
}
