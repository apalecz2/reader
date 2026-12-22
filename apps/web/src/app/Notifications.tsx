/* Where state/notify.ts's messages show: the status island, a pill centred just under the page's header
 * (placed by CSS against the header), over the content, in colours that stand out from the page:
 * inverted, or the danger colour for a problem. Pressing it, or the bell at the foot of the activity
 * bar, opens the list in the side bar: what's showing now, then the kept problems and background work. */
import { useEffect } from 'react';
import { dismiss, notify, setNoticesOpen, useNotices, type Notice } from '../state/notify';
import { LoadBar, useVoiceStatus } from '../voice/voiceStatus';
import { Icon } from '../panels/icons';

/** The pill, for a page's header. `openable`: pressing it opens the list (only where there's a side bar). */
export function NoticeIsland({ openable = false }: { openable?: boolean }) {
  const live = useNotices((s) => s.items.at(-1));
  const open = useNotices((s) => s.open);
  const show = live && !(open && openable);
  const body = show && (
    <>
      {live.error && <Icon name="info" />}
      <span className="island-text">{live.text}</span>
      {typeof live.progress === 'number' && <span className="island-pct">{Math.round(live.progress * 100)}%</span>}
      {live.progress !== undefined && <LoadBar value={live.progress} />}
    </>
  );
  const cls = show ? 'island' + (live.error ? ' error' : '') + (live.id === 'hud' ? ' echo' : '') : '';
  return (
    <div role="status" aria-live="polite" className="island-live">
      {show && (openable
        ? <button key={live.id} className={cls} title={live.text} onClick={() => setNoticesOpen(true)}>{body}</button>
        : <div key={live.id} className={cls + ' static'} title={live.text}>{body}</div>)}
    </div>
  );
}

/** The activity bar's bell, at its foot: opens or closes the list in the side bar. */
export function NoticeBell() {
  const open = useNotices((s) => s.open);
  const unseen = useNotices((s) => s.unseen);
  return (
    <button className={'activity notif-btn' + (open ? ' on' : '')} title="Alerts: problems and background work"
      aria-pressed={open} onClick={() => setNoticesOpen(!open)}>
      <Icon name="bell" /><span>Alerts</span>
      {unseen > 0 && <i className="notif-dot" aria-label={`${unseen} new problem${unseen === 1 ? '' : 's'}`} />}
    </button>
  );
}

/** The list, as a side bar view. */
export function NoticeList() {
  const items = useNotices((s) => s.items);
  const log = useNotices((s) => s.log);
  // newest on top: what's showing now that isn't kept, then the kept ones
  const list = [...log, ...items.filter((x) => !log.some((l) => l.id === x.id))].reverse();
  return (
    <div className="notices">
      {list.map((n) => <NoticeCard key={n.id} n={n} />)}
      {!list.length && <div className="notice-empty">Nothing needs your attention</div>}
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
