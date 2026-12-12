/* Where state/notify.ts's popups show: over everything, whichever page or panels are showing. */
import { useEffect } from 'react';
import { dismiss, notify, useNotices } from '../state/notify';
import { useSettings } from '../state/settings';
import { LoadBar, useVoiceStatus } from '../voice/voiceStatus';
import { Icon } from '../panels/icons';

/** `corner`: top-right under the app's top bar, or bottom-right where a page has no bar (the library). */
export function Notifications({ corner = 'top' }: { corner?: 'top' | 'bottom' }) {
  const items = useNotices((s) => s.items);
  const hud = useNotices((s) => s.hud);
  const hudSize = useSettings((s) => s.settings.reader.hudSize);
  return (
    <>
      <VoiceLoadingNotice />
      <div className={`notices ${corner}`} role="status" aria-live="polite">
        {items.map((n) => (
          <div key={n.id} className="notice">
            <div className="notice-line">
              <b>{n.text}</b>
              {n.progress != null && <span>{Math.round(n.progress * 100)}%</span>}
              <button className="icon-btn" aria-label="Dismiss" title="Dismiss" onClick={() => dismiss(n.id)}><Icon name="close" /></button>
            </div>
            {n.progress !== undefined && <LoadBar value={n.progress} />}
            {n.detail && <div className="notice-detail">{n.detail}</div>}
          </div>
        ))}
      </div>
      {/* keyed so each change replays the pop-in */}
      {hud && <div key={hud.seq} className={`hud ${hudSize}`} role="status" aria-live="polite">{hud.text}</div>}
    </>
  );
}

/** While the natural voice loads, a progress notification says so (pressing Play waits for it). */
function VoiceLoadingNotice() {
  const v = useVoiceStatus();
  const on = v.enabled && v.phase === 'loading';
  useEffect(() => {
    if (on) notify({ id: 'voice-loading', text: 'Loading the natural voice', progress: v.progress, detail: `${v.line}\n${v.detail}`, ms: 0 });
    else dismiss('voice-loading');
  }, [on, v.progress, v.line, v.detail]);
  return null;
}
