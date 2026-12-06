/* Library: books kept on this device, grouped by reading state, with time estimates. */
import { useCallback, useEffect, useState } from 'react';
import { avgMultiplier, fmtTime } from '@reader/core';
import type { BookMeta } from '@reader/shared';
import { library, positions } from '../library/db';
import { onLibraryChange, openFromLibrary, openSample, removeBook } from '../library/open';
import { pickFile } from '../library/pick';
import { showPanel } from '../app/workspace';
import { useReader } from '../state/reader';
import { useSettings } from '../state/settings';
import { Icon } from './icons';

type State = 'reading' | 'new' | 'done';
interface Entry { m: BookMeta; index: number; at: number; state: State }

const rtf = typeof Intl !== 'undefined' && Intl.RelativeTimeFormat ? new Intl.RelativeTimeFormat(undefined, { numeric: 'auto' }) : null;
function ago(ts: number | undefined): string {
  if (!ts) return '';
  const s = (ts - Date.now()) / 1000;
  const units: [Intl.RelativeTimeFormatUnit, number][] = [['year', 31536000], ['month', 2592000], ['week', 604800], ['day', 86400], ['hour', 3600], ['minute', 60]];
  for (const [u, sec] of units) if (Math.abs(s) >= sec) return rtf ? rtf.format(Math.round(s / sec), u) : new Date(ts).toLocaleDateString();
  return 'just now';
}

function Cover({ m }: { m: BookMeta }) {
  if (m.cover) return <div className="cover"><img src={m.cover} alt="" /></div>;
  let h = 0;
  for (const ch of m.title || '') h = (h * 31 + ch.charCodeAt(0)) % 360;
  return <div className="cover cover-ph" style={{ ['--h' as any]: h }}><span>{m.title || m.name}</span></div>;
}

export function LibraryPanel() {
  const [entries, setEntries] = useState<Entry[] | null>(null);
  const [available, setAvailable] = useState(true);
  const currentId = useReader((s) => s.bookId);
  const { wpm, smart } = useSettings((s) => s.settings.reader);
  const voice = useSettings((s) => s.settings.voice.enabled);
  const readMinutes = (words: number) => (words / wpm) * avgMultiplier(smart, voice);

  const refresh = useCallback(async () => {
    let metas: BookMeta[] = [];
    try { metas = await library.all(); setAvailable(true); } catch (e) { console.warn(e); setAvailable(false); }
    setEntries(metas.map((m) => {
      const pos = positions.get(m.id);
      const index = pos && pos.index < m.words ? pos.index : 0;
      const finished = m.words > 0 && (index >= m.words - 1 || index / m.words >= 0.995);
      return { m, index, at: pos?.at || m.lastOpened || m.addedAt, state: finished ? 'done' : index > 0 ? 'reading' : 'new' };
    }));
  }, []);

  useEffect(() => { refresh(); return onLibraryChange(refresh); }, [refresh]);
  // progress changes while reading: refresh when the book changes or playback pauses
  useEffect(() => useReader.subscribe((s, p) => { if (s.bookId !== p.bookId || (p.playing && !s.playing)) refresh(); }), [refresh]);

  const open = async (id: string) => {
    if (await openFromLibrary(id)) showPanel('focal');
    else await pickFile();
  };

  const remove = async (m: BookMeta) => {
    if (!confirm(`Remove “${m.title}” from your library?\n\nThe saved copy and your reading position will be deleted.`)) return;
    await removeBook(m.id);
  };

  const card = (b: Entry) => {
    const { m } = b;
    const n = Math.max(1, m.words);
    const pct = Math.min(100, (b.index / Math.max(1, n - 1)) * 100);
    const ch = b.state === 'reading' ? m.toc.filter((t) => t.w <= b.index).pop() : undefined;
    return (
      <article key={m.id} className={'book-card ' + b.state + (m.id === currentId ? ' current' : '')}>
        <button className="book-open" onClick={() => open(m.id)} title={b.state === 'done' ? 'Read again' : b.state === 'reading' ? 'Continue reading' : 'Start reading'}>
          <Cover m={m} />
          <div className="book-info">
            <div className="book-name">{m.title || m.name}</div>
            {m.author && <div className="book-author">{m.author}</div>}
            {ch && <div className="book-chapter">{ch.l}</div>}
            {!m.stored && <div className="badge">Choose the file again to read</div>}
            <div className="book-meta">
              {b.state !== 'new' && <div className="book-bar"><i style={{ width: pct.toFixed(1) + '%' }} /></div>}
              {b.state === 'reading' && <><span><b>{fmtTime(readMinutes(n - b.index))} left</b> · {Math.floor(pct)}%</span><span>Read {ago(b.at)}</span></>}
              {b.state === 'new' && <><span><b>{fmtTime(readMinutes(n))}</b> to read</span><span>{m.words.toLocaleString()} words</span></>}
              {b.state === 'done' && <><span><b>Finished</b> {ago(b.at)}</span><span>{m.words.toLocaleString()} words · {fmtTime(readMinutes(n))}</span></>}
            </div>
          </div>
        </button>
        <button className="icon-btn small book-remove" title="Remove from library" aria-label={`Remove ${m.title} from library`} onClick={() => remove(m)}>
          <Icon name="close" />
        </button>
      </article>
    );
  };

  const groups: [string, (e: Entry[]) => string, Entry[]][] = entries ? [
    ['Continue reading', (e) => `${fmtTime(e.reduce((s, b) => s + readMinutes(b.m.words - b.index), 0))} left in total`,
      entries.filter((b) => b.state === 'reading').sort((a, b) => b.at - a.at)],
    ['Not started', (e) => `${fmtTime(e.reduce((s, b) => s + readMinutes(b.m.words), 0))} of reading`,
      entries.filter((b) => b.state === 'new').sort((a, b) => b.m.addedAt - a.m.addedAt)],
    ['Finished', (e) => `${e.length} ${e.length === 1 ? 'book' : 'books'}`,
      entries.filter((b) => b.state === 'done').sort((a, b) => b.at - a.at)],
  ] : [];

  return (
    <div className="library">
      <div className="library-head">
        <div>
          <h1>Library</h1>
          {entries && entries.length > 0 && <p className="home-sub">{entries.length} {entries.length === 1 ? 'book' : 'books'} · estimates at {wpm} wpm{smart && !voice ? ' with smart pauses' : ''}</p>}
        </div>
        <div className="home-actions">
          <button className="btn primary" onClick={() => pickFile()}><Icon name="open" /><span>Open a book</span></button>
          <button className="btn" onClick={async () => { await openSample(); showPanel('focal'); }}>Try the sample</button>
        </div>
      </div>
      {entries && entries.length === 0 && (
        <div className="empty-card">
          <div className="empty-word"><span>Re</span><b>a</b><span>d</span></div>
          <h2>One word at a time, always in the same spot.</h2>
          <p>Drop an <strong>EPUB</strong>, <strong>PDF</strong> or <strong>TXT</strong> file anywhere, or open one. Books you open are kept here, on this device only.</p>
        </div>
      )}
      {groups.filter(([, , list]) => list.length).map(([title, summary, list]) => (
        <section className="shelf" key={title}>
          <h2>{title}<small>{summary(list)}</small></h2>
          <div className="shelf-grid">{list.map(card)}</div>
        </section>
      ))}
      {!available && <div className="home-note">Your browser is blocking storage for this page, so books can’t be saved to a library. You can still open and read files.</div>}
    </div>
  );
}
