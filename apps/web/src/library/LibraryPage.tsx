/* The library page: every document on the reader server. The book being read is on top (Continue
 * reading), then all of them as a list, most recently read first or by title. Clicking a book opens it;
 * its arrow shows its details and the files kept with it (the original, clean-ups with their recordings,
 * notes, summaries and attachments), each with a ⋯ menu to download, rename or delete it. */
import { Fragment, useEffect, useState, type ReactNode } from 'react';
import { avgMultiplier, fmtTime } from '@reader/core';
import { kokoroVoiceLabel } from '@reader/voice';
import type { DocumentInfo } from '@reader/shared';
import { confirmAction } from '../app/Dialog';
import { navigate, readRoute, type Route } from '../app/route';
import { Select } from '../app/Select';
import { CLOUD } from '../auth/auth';
import { AccountMenu } from '../auth/SignIn';
import { Icon } from '../panels/icons';
import { toastError } from '../state/reader';
import { useSettings } from '../state/settings';
import { api, useServer, why } from './api';
import { positions } from './db';
import {
  chooseLocalFile, copyCleanup, needsLocalFile, refreshLibrary, removeCleanup, removeCompanion, removeDocument, removeRecording, renameCleanup,
  renameCompanion, useLibrary,
} from './library';
import { SAMPLE_ID } from './open';
import { addFiles, pickFile } from './pick';
import { NoticeIsland } from '../app/Notifications';

type State = 'reading' | 'new' | 'done';

const rtf = typeof Intl !== 'undefined' && Intl.RelativeTimeFormat ? new Intl.RelativeTimeFormat(undefined, { numeric: 'auto' }) : null;
function ago(ts: number | undefined): string {
  if (!ts) return '';
  const s = (ts - Date.now()) / 1000;
  const units: [Intl.RelativeTimeFormatUnit, number][] = [['year', 31536000], ['month', 2592000], ['week', 604800], ['day', 86400], ['hour', 3600], ['minute', 60]];
  for (const [u, sec] of units) if (Math.abs(s) >= sec) return rtf ? rtf.format(Math.round(s / sec), u) : new Date(ts).toLocaleDateString();
  return 'just now';
}

const fmtMB = (b: number) => (b >= 1e9 ? (b / 1e9).toFixed(2) + ' GB' : b >= 1e6 ? (b / 1e6).toFixed(1) + ' MB' : Math.round(b / 1e3) + ' kB');

function Cover({ d }: { d: DocumentInfo }) {
  if (d.cover) return <div className="cover"><img src={d.cover} alt="" /></div>;
  let h = 0;
  for (const ch of d.title || '') h = (h * 31 + ch.charCodeAt(0)) % 360;
  return <div className="cover cover-ph" style={{ ['--h' as any]: h }}><span>{d.title || d.name}</span></div>;
}

function stateOf(d: DocumentInfo): { index: number; at: number; state: State } {
  const pos = positions.newest(d.id, d.position);
  const index = pos && pos.index < d.words ? pos.index : 0;
  const finished = !!d.finishedAt || (d.words > 0 && (index >= d.words - 1 || index / d.words >= 0.995));
  return { index, at: pos?.at || d.lastOpened || d.addedAt, state: finished ? 'done' : index > 0 ? 'reading' : 'new' };
}

const KIND: Record<string, string> = { epub: 'EPUB', pdf: 'PDF', text: 'Text', html: 'HTML', summary: 'Summary', note: 'Note', file: 'Attached file' };
const day = (ts: number) => new Date(ts).toLocaleDateString(undefined, { day: 'numeric', month: 'short', year: 'numeric' });

interface Action { label: string; run: () => void; danger?: boolean }

/** A file kept with a book: an icon, its name and details, Open, and a menu of its other actions.
 *  `onRename` adds Rename to the menu, which edits the name in place. */
function Item({ icon, name, sub, onOpen, nested, onRename, actions = [] }: {
  icon: string; name: string; sub: string; onOpen?: () => void; nested?: boolean; onRename?: (name: string) => void; actions?: Action[];
}) {
  const [editing, setEditing] = useState(false);
  const all: Action[] = [...(onRename ? [{ label: 'Rename', run: () => setEditing(true) }] : []), ...actions];
  const done = (value: string) => {
    setEditing(false);
    const n = value.trim();
    if (n && n !== name) onRename!(n);
  };
  return (
    <li className={'lib-item' + (nested ? ' nested' : '')}>
      <Icon name={icon} />
      <span className="lib-item-text">
        {editing
          ? <input type="text" autoFocus aria-label="Name" defaultValue={name} onFocus={(e) => e.target.select()} onBlur={(e) => done(e.target.value)}
              onKeyDown={(e) => { if (e.key === 'Enter') e.currentTarget.blur(); else if (e.key === 'Escape') { e.currentTarget.value = name; e.currentTarget.blur(); } }} />
          : <span className="lib-item-name">{name}</span>}
        <small>{sub}</small>
      </span>
      {onOpen && <button className="btn small" onClick={onOpen}>Open</button>}
      {all.length > 0 && (
        <Select icon="more" className="menu-btn" value="" title="More actions" aria-label={`Actions for ${name}`} onChange={(e) => all[+e.target.value].run()}>
          <option value="" hidden>{''}</option>
          {all.map((a, i) => <option key={a.label} value={i} className={a.danger ? 'danger' : undefined}>{a.label}</option>)}
        </Select>
      )}
    </li>
  );
}

/** Save a stored file (fetched with the account's token, so a plain link won't do). */
const download = (get: () => Promise<Blob>, name: string): Action => ({
  label: 'Download',
  run: () => void get().then((b) => {
    const a = document.createElement('a');
    a.href = URL.createObjectURL(b);
    a.download = name;
    a.click();
    setTimeout(() => URL.revokeObjectURL(a.href), 60_000);
  }, (e) => toastError(`Couldn’t download it: ${why(e)}`, 4000)),
});
/** Delete, once confirmed. */
const del = (title: string, run: () => void): Action => ({
  label: 'Delete', danger: true, run: () => void confirmAction({ title, action: 'Delete' }).then((ok) => { if (ok) run(); }),
});

/** Open a book's route; first, if its file is on the account's other devices only, ask for it here. */
function go(d: DocumentInfo, r: Route) {
  if (!needsLocalFile(d)) { navigate(r); return; }
  void chooseLocalFile(d).then((ok) => { if (ok) navigate(r); });
}

/** What a book's row and the Continue card say about where you are in it. */
function useReading(d: DocumentInfo) {
  const { wpm, smart } = useSettings((s) => s.settings.reader);
  const voice = useSettings((s) => s.settings.voice.enabled);
  const b = stateOf(d);
  const n = Math.max(1, d.words);
  return {
    b, title: d.title || d.name, pct: Math.min(100, (b.index / Math.max(1, n - 1)) * 100),
    left: fmtTime(((n - b.index) / wpm) * avgMultiplier(smart, voice)),
    chapter: b.state === 'reading' ? d.toc.filter((t) => t.w <= b.index).pop()?.l : undefined,
  };
}

/** The book read last, on top of the list. */
function ContinueCard({ d }: { d: DocumentInfo }) {
  const { title, pct, left, chapter } = useReading(d);
  return (
    <section className="lib-continue" aria-label="Continue reading">
      <Cover d={d} />
      <div className="lib-continue-text">
        <small>Continue reading</small>
        <h2>{title}</h2>
        <p>{[d.author, chapter].filter(Boolean).join(' · ')}</p>
        <span className="book-bar"><i style={{ width: pct.toFixed(1) + '%' }} /></span>
        <small>{Math.floor(pct)}% · {left} left</small>
      </div>
      <button className="btn primary" onClick={() => go(d, readRoute(d.id))}><Icon name="play" /><span>Continue</span></button>
    </section>
  );
}

/** A book: one row (click it to open the book; its arrow shows the details), and below it when open every file kept with it. */
function BookRow({ d }: { d: DocumentInfo }) {
  const [expanded, setExpanded] = useState(false);
  const { b, title, pct, left, chapter } = useReading(d);
  const elsewhere = useLibrary((s) => d.fileStored === false && !s.local.has(d.id));
  const open = () => go(d, readRoute(d.id));
  const recs = (cleanupId: string | null) => d.recordings.filter((r) => r.cleanupId === cleanupId).map((r) => (
    <Item key={r.id} nested icon="record" name={`${kokoroVoiceLabel(r.voice)} ×${r.ks.toFixed(2)}`}
      sub={[r.segments ? `${Math.min(100, Math.round((r.stored / r.segments) * 100))}% recorded` : 'recording', fmtMB(r.bytes), ago(r.updatedAt)].join(' · ')}
      onOpen={() => go(d, readRoute(d.id, cleanupId, r.id))}
      actions={[del(`Delete this recording (${fmtMB(r.bytes)})?`, () => void removeRecording(d.id, r.id))]} />
  ));
  const withRecordings = (cleanupId: string) => {
    const n = d.recordings.filter((r) => r.cleanupId === cleanupId).length;
    return n ? ` and its ${n} recording${n === 1 ? '' : 's'}` : '';
  };
  const remove = async () => {
    if (await confirmAction({ title: `Remove “${title}” from your library?`, action: 'Remove', body: 'Its file, clean-ups, recordings, notes and reading position will be deleted from the server.' })) void removeDocument(d.id);
  };

  return (
    <li className={'lib-book ' + b.state + (expanded ? ' open' : '')}>
      {/* the whole row opens the book, for the mouse; its button does for the keyboard and screen readers */}
      <div className="lib-row" onClick={open}>
        <button className="icon-btn lib-toggle" aria-expanded={expanded} aria-label={`Details and files of ${title}`} title={expanded ? 'Hide details' : 'Show details and files'}
          onClick={(e) => { e.stopPropagation(); setExpanded(!expanded); }}><Icon name="chevronDown" /></button>
        <Cover d={d} />
        <span className="lib-title">
          <span className="lib-name">{title}</span>
          <small>{[d.author, KIND[d.kind], chapter, elsewhere && 'file on your other devices: you’ll be asked for it'].filter(Boolean).join(' · ')}</small>
        </span>
        <span className="lib-progress">
          {b.state === 'new' ? <small>{left} to read</small> : <>
            <span className="book-bar"><i style={{ width: pct.toFixed(1) + '%' }} /></span>
            <small>{b.state === 'done' ? 'Finished' : `${Math.floor(pct)}% · ${left} left`}</small>
          </>}
        </span>
        <small className="lib-when">{b.state === 'new' ? 'Added ' + ago(d.addedAt) : ago(b.at)}</small>
        <button className="btn small lib-go" aria-label={`${b.state === 'done' ? 'Read again' : b.state === 'reading' ? 'Continue' : 'Start'}: ${title}`} onClick={(e) => { e.stopPropagation(); open(); }}>
          {b.state === 'done' ? 'Read again' : b.state === 'reading' ? 'Continue' : 'Start'}
        </button>
      </div>
      {expanded && (
        <div className="lib-details">
          <h3>Original file</h3>
          <ul>
            <Item icon="page" name={d.name} sub={`${KIND[d.kind]} · ${fmtMB(d.size)} · ${d.words.toLocaleString()} words`} onOpen={() => go(d, readRoute(d.id, null, null))}
              actions={d.fileStored !== false ? [download(() => api.file(d.id), d.name)] : []} />
            {recs(null)}
          </ul>
          <h3>Clean-ups</h3>
          {d.cleanups.length ? <ul>{d.cleanups.map((c) => (
            <Fragment key={c.id}>
              <Item icon="clean" name={c.name} sub={`${c.marks} marks · ${c.origin === 'ai' ? 'AI' : c.origin} · ${ago(c.updatedAt)}`} onOpen={() => go(d, readRoute(d.id, c.id, null))}
                onRename={(n) => void renameCleanup(d.id, c.id, n)}
                actions={[
                  { label: 'Duplicate', run: () => void copyCleanup(d.id, c.id, `${c.name} (copy)`) },
                  del(`Delete the clean-up “${c.name}”${withRecordings(c.id)}?`, () => void removeCleanup(d.id, c.id)),
                ]} />
              {recs(c.id)}
            </Fragment>
          ))}</ul> : <p className="lib-empty">None yet. Open the book and use the Clean-up panel to skip headers, footnotes and page numbers.</p>}
          <h3>Notes & summaries</h3>
          {d.companions.length ? <ul>{d.companions.map((m) => (
            <Item key={m.id} icon={m.kind === 'summary' ? 'toc' : 'page'} name={m.title} sub={`${KIND[m.kind]} · ${ago(m.updatedAt)}`}
              onRename={(n) => void renameCompanion(d.id, m.id, n)}
              actions={[...(m.kind === 'file' ? [download(() => api.companionFile(m.id), m.title)] : []), del(`Delete “${m.title}”?`, () => void removeCompanion(d.id, m.id))]} />
          ))}</ul> : <p className="lib-empty">None yet. Notes, summaries and attached files you add while reading show up here.</p>}
          <div className="lib-foot">
            <small>Added {day(d.addedAt)}{d.lastOpened > d.addedAt ? ` · last opened ${day(d.lastOpened)}` : ''}</small>
            <button className="btn small ghost danger" onClick={() => void remove()}>
              <Icon name="trash" /><span>Remove from library</span>
            </button>
          </div>
        </div>
      )}
    </li>
  );
}

type Sort = 'recent' | 'title';
const SORT_KEY = 'reader:library-sort';

export function LibraryPage() {
  const { docs, cached, adding, me } = useLibrary();
  const online = useServer((s) => s.online);
  const { wpm, smart } = useSettings((s) => s.settings.reader);
  const voice = useSettings((s) => s.settings.voice.enabled);
  const [dragging, setDragging] = useState(false);
  const [query, setQuery] = useState('');
  const [sort, setSort] = useState<Sort>(() => (localStorage.getItem(SORT_KEY) === 'title' ? 'title' : 'recent'));
  const readMinutes = (words: number) => (words / wpm) * avgMultiplier(smart, voice);

  useEffect(() => { document.title = 'Library · Reader'; void refreshLibrary(); }, []);
  // back online: reload the list
  useEffect(() => { if (online && cached) void refreshLibrary(); }, [online, cached]);

  const entries = (docs ?? []).map((d) => ({ d, ...stateOf(d) }));
  const left = entries.filter((b) => b.state !== 'done').reduce((s, b) => s + readMinutes(b.d.words - b.index), 0);
  const q = query.trim().toLowerCase();
  const byTitle = (a: DocumentInfo, b: DocumentInfo) => (a.title || a.name).localeCompare(b.title || b.name, undefined, { numeric: true, sensitivity: 'base' });
  const recent = [...entries].sort((a, b) => b.at - a.at);
  const sorted = (sort === 'title' ? (docs ?? []).slice().sort(byTitle) : recent.map((x) => x.d)).filter((d) => !q || `${d.title} ${d.author} ${d.name}`.toLowerCase().includes(q));
  const current = q ? undefined : recent.find((x) => x.state === 'reading')?.d;
  const empty = docs?.length === 0;
  const add = <button className="btn primary" disabled={!online || !!adding} onClick={() => void pickFile()}><Icon name="open" /><span>Add books</span></button>;

  return (
    <div className={'library library-page' + (dragging ? ' dragging' : '')}
      onDragOver={(e) => { if ([...e.dataTransfer.types].includes('Files')) { e.preventDefault(); setDragging(true); } }}
      onDragLeave={(e) => { if (e.currentTarget === e.target) setDragging(false); }}
      onDrop={(e) => { e.preventDefault(); setDragging(false); void addFiles([...e.dataTransfer.files]); }}>
      <div className="library-head">
        <div>
          <div className="brand"><span>Re</span><b>a</b><span>d</span></div>
          <h1>Library</h1>
          {entries.length > 0 && <p className="home-sub">{entries.length} {entries.length === 1 ? 'book' : 'books'} · {fmtTime(left)} of reading left · estimates at {wpm} wpm{smart && !voice ? ' with smart pauses' : ''}</p>}
        </div>
        <div className="home-actions">
          {!empty && add}
          {CLOUD && <AccountMenu />}
        </div>
        <NoticeIsland />
      </div>
      {!online && (
        <div className="library-banner warn">The server can’t be reached. Books cached on this device still open; changes, new books and recording wait until it’s back.
          <button className="btn small" onClick={() => void refreshLibrary()}>Try again</button></div>
      )}
      {adding && (
        <div className="library-banner">Adding “{adding.name}”…<div className="bar"><i style={{ width: Math.round(adding.fraction * 100) + '%' }} /></div></div>
      )}
      {empty && (
        <div className="empty-card">
          <div className="empty-word"><span>Re</span><b>a</b><span>d</span></div>
          <h2>One word at a time, always in the same spot.</h2>
          <p>Drop <strong>EPUB</strong>, <strong>PDF</strong> or <strong>TXT</strong> files here, or add them. {CLOUD && me && !me.storeFiles
            ? 'Your reading position, clean-ups, notes and recordings follow you to every device; the books themselves stay on yours.'
            : 'Your books are kept on your server, with their clean-ups and recordings, for every device.'}</p>
          <div className="home-actions">
            {add}
            <button className="btn" onClick={() => navigate(readRoute(SAMPLE_ID))}>Try the sample</button>
          </div>
        </div>
      )}
      {!!docs?.length && (
        <div className="lib">
          {current && <ContinueCard d={current} />}
          <div className="lib-bar">
            <input type="search" className="lib-search" placeholder="Search titles and authors" aria-label="Search the library" value={query} onChange={(e) => setQuery(e.target.value)} />
            <Select value={sort} aria-label="Sort books by" onChange={(e) => { setSort(e.target.value as Sort); localStorage.setItem(SORT_KEY, e.target.value); }}>
              <option value="recent">Recently read</option>
              <option value="title">Title</option>
            </Select>
          </div>
          <ul className="lib-list">{sorted.map((d) => <BookRow key={d.id} d={d} />)}</ul>
          {!sorted.length && <p className="lib-empty">No books match “{query}”.</p>}
        </div>
      )}
      {dragging && <div className="drop"><div>Drop to add to the library</div></div>}
    </div>
  );
}
