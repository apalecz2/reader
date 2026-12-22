/* On a phone, everything the slim top bar and controls leave out: a sheet from the bottom of the screen. */
import { Icon } from '../panels/icons';
import * as player from '../player/player';
import { openCompanion } from '../state/companions';
import { setNoticesOpen, useNotices } from '../state/notify';
import { isSample, useSession } from '../state/session';
import { useSettings } from '../state/settings';
import { ui } from './appCommands';
import { Dialog } from './Dialog';
import { openView } from './SideBar';
import { showPanel } from './workspace';

export function MoreSheet({ onClose }: { onClose: () => void }) {
  const voiceOn = useSettings((s) => s.settings.voice.enabled);
  const unseen = useNotices((s) => s.unseen);
  const companions = useSession((s) => (isSample() ? null : s.doc?.companions));
  // close first, so what opens next isn't behind this
  const item = (icon: string, label: string, run: () => void) => (
    <button key={label} className="sheet-item" onClick={() => { onClose(); setTimeout(run, 0); }}><Icon name={icon} /><span>{label}</span></button>
  );
  return (
    <Dialog label="More" className="sheet" onClose={onClose}>
      <div className="modal-card">
        <div className="modal-head"><h2>More</h2><button className="icon-btn" onClick={onClose} aria-label="Close"><Icon name="close" /></button></div>
        <h3>Page</h3>
        <div className="sheet-grid">
          {item('target', 'Focal Reader', () => showPanel('focal'))}
          {item('page', 'Original page', () => showPanel('original'))}
          {companions?.map((c) => item('page', c.title, () => openCompanion(c.id)))}
        </div>
        <h3>This book</h3>
        <div className="sheet-grid">
          {item('toc', 'Chapters', () => openView('chapters'))}
          {item('clean', 'Clean-up', () => openView('review'))}
          {item('listen', 'Voice and recording', () => openView('voice'))}
          {item('bell', unseen ? `Alerts (${unseen} new)` : 'Alerts', () => setNoticesOpen(true))}
        </div>
        <h3>Playback</h3>
        <div className="sheet-grid">
          {item('prevCh', 'Previous chapter', player.prevChapter)}
          {item('nextCh', 'Next chapter', player.nextChapter)}
          {item('voice', voiceOn ? 'Turn off read aloud' : 'Read aloud', () => player.setVoiceEnabled(!voiceOn))}
        </div>
        <h3>App</h3>
        <div className="sheet-grid">
          {item('settings', 'Settings', () => ui.openSettings())}
          {item('command', 'All commands', () => ui.openPalette())}
        </div>
      </div>
    </Dialog>
  );
}
