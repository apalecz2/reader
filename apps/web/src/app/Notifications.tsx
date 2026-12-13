/* Where state/notify.ts's messages show: the status island, a pill centred just under the page's header
 * (placed by CSS against the header, though it's mounted with the bell), in colours that stand out from
 * the page: inverted, or the danger colour for a problem. Pressing it or the bell opens the list in the
 * same spot: what's showing now, then the kept problems and background work. */
import { useEffect, useRef } from 'react';
import { dismiss, notify, setNoticesOpen, useNotices, type Notice } from '../state/notify';
import { LoadBar, useVoiceStatus } from '../voice/voiceStatus';
import { Icon } from '../panels/icons';

/** The island and its list, for a page's header. */
export function Notifications() {
  const items = useNotices((s) => s.items);
  const log = useNotices((s) => s.log);
  const open = useNotices((s) => s.open);
  const unseen = useNotices((s) => s.unseen);
  const ref = useRef<HTMLDivElement>(null);
  const live = items.at(-1);
  // newest on top: what's showing now that isn't kept, then the kept ones
  const list = [...log, ...items.filter((x) => !log.some((l) => l.id === x.id))].reverse();
  // a press anywhere else closes it
  useEffect(() => {
    if (!open) return;
    const fn = (e: PointerEvent) => { if (!ref.current?.contains(e.target as Node)) setNoticesOpen(false); };
    document.addEventListener('pointerdown', fn);
    return () => document.removeEventListener('pointerdown', fn);
  }, [open]);
  return (
    <div ref={ref} className="notif" onKeyDown={(e) => { if (open && e.key === 'Escape') { e.stopPropagation(); setNoticesOpen(false); } }}>
      <button className={'icon-btn notif-btn' + (open ? ' active' : '')} title="Notifications" aria-label="Notifications"
        aria-expanded={open} onClick={() => setNoticesOpen(!open)}>
        <Icon name="bell" />
        {unseen > 0 && <i className="notif-dot" aria-label={`${unseen} new problem${unseen === 1 ? '' : 's'}`} />}
      </button>
      <div role="status" aria-live="polite" className="island-live">
        {live && !open && (
          <button key={live.id} className={'island' + (live.error ? ' error' : '') + (live.id === 'hud' ? ' echo' : '')}
            title={live.text} onClick={() => setNoticesOpen(true)}>
            {live.error && <Icon name="info" />}
            <span className="island-text">{live.text}</span>
            {typeof live.progress === 'number' && <span className="island-pct">{Math.round(live.progress * 100)}%</span>}
            {live.progress !== undefined && <LoadBar value={live.progress} />}
          </button>
        )}
      </div>
      {open && (
        <div className="notices">
          {list.map((n) => <NoticeCard key={n.id} n={n} />)}
          {!list.length && <div className="notice-empty">Nothing needs your attention</div>}
        </div>
      )}
    </div>
  );
}

function NoticeCard({ n }: { n: Notice }) {
  return (
    <div className={'notice' + (n.error ? ' error' : '')}>
      <div className="notice-line">
        {n.error && <Icon name="info" />}
        <b>{n.text}</b>
        {typeof n.progress === 'number' && <span>{Math.round(n.progress * 100)}%</span>}
        <button className="icon-btn" aria-label="Dismiss" title="Dismiss" onClick={() => dismiss(n.id)}><Icon name="close" /></button>
      </div>
      {n.progress !== undefined && <LoadBar value={n.progress} />}
      {n.detail && <div className="notice-detail">{n.detail}</div>}
    </div>
  );
}

/** What raises messages whichever page shows: mounted once. */
export function GlobalPopups() {
  return <VoiceLoadingNotice />;
}

/** While the natural voice loads, a progress message says so (pressing Play waits for it). */
function VoiceLoadingNotice() {
  const v = useVoiceStatus();
  const on = v.enabled && v.phase === 'loading';
  useEffect(() => {
    if (on) notify({ id: 'voice-loading', text: 'Loading the natural voice', progress: v.progress, detail: `${v.line}\n${v.detail}`, ms: 0 });
    else dismiss('voice-loading');
  }, [on, v.progress, v.line, v.detail]);
  return null;
}
