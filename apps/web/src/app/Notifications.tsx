/* Where state/notify.ts's popups show. Notifications: a bell in the page's header whose area drops
 * out of it over the content, joined to the button: a new one peeks out on its own; the bell opens
 * it to all of them. The HUD: over everything, whichever page or panels are showing. */
import { useEffect, useRef } from 'react';
import { dismiss, notify, setNoticesOpen, useNotices, type Notice } from '../state/notify';
import { useSettings } from '../state/settings';
import { LoadBar, useVoiceStatus } from '../voice/voiceStatus';
import { Icon } from '../panels/icons';

/** The bell and its area, for a page's header. */
export function Notifications() {
  const items = useNotices((s) => s.items);
  const log = useNotices((s) => s.log);
  const open = useNotices((s) => s.open);
  const ref = useRef<HTMLDivElement>(null);
  const shown = open ? [...log].reverse() : items; // opened: newest on top
  // a press anywhere else closes it
  useEffect(() => {
    if (!open) return;
    const fn = (e: PointerEvent) => { if (!ref.current?.contains(e.target as Node)) setNoticesOpen(false); };
    document.addEventListener('pointerdown', fn);
    return () => document.removeEventListener('pointerdown', fn);
  }, [open]);
  return (
    <div ref={ref} className={'notif' + (open || items.length ? ' showing' : '')}
      onKeyDown={(e) => { if (open && e.key === 'Escape') { e.stopPropagation(); setNoticesOpen(false); } }}>
      <button className={'icon-btn notif-btn' + (open ? ' active' : '')} title="Notifications" aria-label="Notifications"
        aria-expanded={open} onClick={() => setNoticesOpen(!open)}>
        <Icon name="bell" />
      </button>
      <div className={'notices' + (open ? ' open' : '')} role="status" aria-live="polite">
        {shown.map((n) => <NoticeCard key={n.id} n={n} />)}
        {open && !log.length && <div className="notice-empty">No notifications</div>}
      </div>
    </div>
  );
}

function NoticeCard({ n }: { n: Notice }) {
  return (
    <div className="notice">
      <div className="notice-line">
        <b>{n.text}</b>
        {n.progress != null && <span>{Math.round(n.progress * 100)}%</span>}
        <button className="icon-btn" aria-label="Dismiss" title="Dismiss" onClick={() => dismiss(n.id)}><Icon name="close" /></button>
      </div>
      {n.progress !== undefined && <LoadBar value={n.progress} />}
      {n.detail && <div className="notice-detail">{n.detail}</div>}
    </div>
  );
}

/** The HUD, and the voice's loading notification: mounted once, whichever page shows. */
export function GlobalPopups() {
  const hud = useNotices((s) => s.hud);
  const hudSize = useSettings((s) => s.settings.reader.hudSize);
  return (
    <>
      <VoiceLoadingNotice />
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
