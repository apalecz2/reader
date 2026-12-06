import * as player from './player/player';
import { createRoot } from 'react-dom/client';
import 'dockview-react/dist/styles/dockview.css';
import './styles.css';
import { App } from './app/App';
import { useReader } from './state/reader';
import { useSettings } from './state/settings';
import { useWorkspace } from './app/workspace';
import { useClean } from './state/clean';

createRoot(document.getElementById('root')!).render(<App />);

// test hook (read-only state access for the end-to-end run)
(window as any).__reader = { reader: useReader, settings: useSettings, workspace: useWorkspace, clean: useClean, engine: player.currentEngine, pickEngine: player.pickEngine, go: player.go };
