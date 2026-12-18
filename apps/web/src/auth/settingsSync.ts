/* Settings follow the account between devices (the cloud build): signing in loads the saved ones,
 * and changes are saved a couple of seconds after the last one. The last device to save wins.
 * Self-hosted, settings stay per device as before. */
import { api } from '../library/api';
import { replaceSettings, useSettings } from '../state/settings';
import { CLOUD, onUserChange, useAuth } from './auth';

let timer: ReturnType<typeof setTimeout> | undefined;
let applying = false;

export function installSettingsSync(): void {
  if (!CLOUD) return;
  onUserChange((id) => {
    clearTimeout(timer);
    if (!id) return;
    void api.settings().then((saved) => {
      if (!saved) { void api.saveSettings(useSettings.getState().settings).catch(() => {}); return; } // a new account starts with this device's
      applying = true;
      try { replaceSettings(saved.settings); } finally { applying = false; }
    }).catch(() => { /* offline: this device's settings for now */ });
  });
  useSettings.subscribe((s, p) => {
    if (applying || s.settings === p.settings || useAuth.getState().status !== 'signedIn') return;
    clearTimeout(timer);
    timer = setTimeout(() => void api.saveSettings(useSettings.getState().settings).catch(() => {}), 2000);
  });
}
