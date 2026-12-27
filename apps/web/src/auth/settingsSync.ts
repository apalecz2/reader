/* Settings follow the account between devices (the cloud build): signing in loads the saved ones,
 * and changes are saved a couple of seconds after the last one. The last device to save wins.
 * Changes that couldn't be sent are remembered (UNSENT) and sent at the next start, instead of
 * being replaced by the older saved ones. Self-hosted, settings stay per device as before. */
import { api } from '../library/api';
import { replaceSettings, useSettings } from '../state/settings';
import { CLOUD, onUserChange, useAuth } from './auth';

/** The id of the user whose changes on this device aren't saved to their account yet. */
const UNSENT = 'reader:settings-unsent';
const unsent = () => { try { return localStorage.getItem(UNSENT); } catch { return null; } };
const setUnsent = (id: string | null) => {
  try { if (id) localStorage.setItem(UNSENT, id); else localStorage.removeItem(UNSENT); } catch { /* storage unavailable */ }
};

let timer: ReturnType<typeof setTimeout> | undefined;
let applying = false;

async function push(): Promise<void> {
  const { settings } = useSettings.getState();
  const id = useAuth.getState().userId;
  try { await api.saveSettings(settings); } catch { return; /* still marked unsent */ }
  if (useSettings.getState().settings === settings && unsent() === id) setUnsent(null);
}

export function installSettingsSync(): void {
  if (!CLOUD) return;
  onUserChange((id) => {
    clearTimeout(timer);
    if (!id) return;
    if (unsent() === id) { void push(); return; }
    setUnsent(null); // another account's: these settings are about to be replaced
    void api.settings().then((saved) => {
      if (useAuth.getState().userId !== id || unsent() === id) return; // signed out, or changed here meanwhile
      if (!saved) { void push(); return; } // a new account starts with this device's
      applying = true;
      try { replaceSettings(saved.settings); } finally { applying = false; }
    }).catch(() => { /* offline: this device's settings for now */ });
  });
  useSettings.subscribe((s, p) => {
    const { status, userId } = useAuth.getState();
    if (applying || s.settings === p.settings || status !== 'signedIn') return;
    setUnsent(userId);
    clearTimeout(timer);
    timer = setTimeout(() => void push(), 2000);
  });
}
