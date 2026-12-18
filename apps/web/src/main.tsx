import * as player from './player/player';
import { createRoot } from 'react-dom/client';
import 'dockview-react/dist/styles/dockview.css';
import './styles.css';
import { App } from './app/App';
import { useReader } from './state/reader';
import { useSettings } from './state/settings';
import { useWorkspace } from './app/workspace';
import { useClean } from './state/clean';
import { useLab } from './lab/profile';
import { PASSAGES } from './lab/passages';
import { useSession } from './state/session';
import { useLibrary } from './library/library';
import { navigate, useRoute } from './app/route';
import { useSavedSpeech } from './voice/savedSpeech';
import { initAuth } from './auth/auth';
import { installSettingsSync } from './auth/settingsSync';
import { notify, useNotices } from './state/notify';

// the cloud build signs in first (auth.ts); a self-hosted build has no accounts and skips this
installSettingsSync();
void initAuth();

createRoot(document.getElementById('root')!).render(<App />);

// test hook (read-only state access for the end-to-end run)
(window as any).__reader = {
  reader: useReader, settings: useSettings, workspace: useWorkspace, clean: useClean, lab: useLab, passages: PASSAGES,
  session: useSession, library: useLibrary, route: useRoute, navigate, saved: useSavedSpeech,
  engine: player.currentEngine, pickEngine: player.pickEngine, go: player.go, notices: useNotices, notify,
};
