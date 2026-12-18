/* The library page: every document on the reader server, as a Finder-like list sorted by title.
 * A book expands into its details and the files kept with it (the original, clean-ups with their
 * recordings, notes, summaries and attachments); each opens, downloads, renames or deletes there. */
import { Fragment, useEffect, useState, type ReactNode } from 'react';
import { avgMultiplier, fmtTime } from '@reader/core';
import { kokoroVoiceLabel } from '@reader/voice';
import type { DocumentInfo } from '@reader/shared';
import { navigate, readRoute, type Route } from '../app/route';
import { CLOUD } from '../auth/auth';
import { AccountMenu } from '../auth/SignIn';
import { Icon } from '../panels/icons';
import { toastError } from '../state/reader';
import { useSettings } from '../state/settings';
import { api, useServer } from './api';
import { positions } from './db';
import {
  chooseLocalFile, copyCleanup, moveLegacyLibrary, needsLocalFile, refreshLibrary, removeCleanup, removeCompanion, removeDocument, removeRecording, renameCleanup,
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
const ask = (label: string, now: string, then: (name: string) => void) => { const n = prompt(label, now)?.trim(); if (n && n !== now) then(n); };
const day = (ts: number) => new Date(ts).toLocaleDateString(undefined, { day: 'numeric', month: 'short', year: 'numeric' });

/** A file kept with a book: an icon, its name and details, Open, and quieter actions shown on hover. */
function Item({ icon, name, sub, onOpen, nested, children }: {
  icon: string; name: string; sub: string; onOpen?: () => void; nested?: boolean; children?: ReactNode;
}) {
  return (
    <li className={'lib-item' + (nested ? ' nested' : '')}>
      <Icon name={icon} />
      <span className="lib-item-text"><span className="lib-item-name">{name}</span><small>{sub}</small></span>
      <span className="lib-item-actions">{children}</span>
      {onOpen && <button className="btn small" onClick={onOpen}>Open</button>}
    </li>
  );
}

const Act = ({ label, onClick, danger }: { label: string; onClick: () => void; danger?: boolean }) =>
  <button className={'btn small ghost' + (danger ? ' danger' : '')} onClick={onClick}>{label}</button>;
/** Save a stored file (fetched with the account's token, so a plain link won't do). */
const Download = ({ get, name }: { get: () => Promise<Blob>; name: string }) => (
  <button className="btn small ghost" onClick={() => void get().then((b) => {
    const a = document.createElement('a');
    a.href = URL.createObjectURL(b);
    a.download = name;
    a.click();
    setTimeout(() => URL.revokeObjectURL(a.href), 60_000);
  }, (e) => toastError(`Couldn’t download it: ${(e as Error).message}`, 4000))}>Download</button>
);

/** Open a book's route; first, if its file is on the account's other devices only, ask for it here. */
function go(d: DocumentInfo, r: Route) {
  if (!needsLocalFile(d)) { navigate(r); return; }
  void chooseLocalFile(d).then((ok) => { if (ok) navigate(r); });
}

/** A book: one row (click it for details), and below it when open every file kept with it. */
function BookRow({ d }: { d: DocumentInfo }) {
  const { wpm, smart } = useSettings((s) => s.settings.reader);
  const voice = useSettings((s) => s.settings.voice.enabled);
  const [expanded, setExpanded] = useState(false);
  const b = stateOf(d);
  const elsewhere = useLibrary((s) => d.fileStored === false && !s.local.has(d.id));
  const n = Math.max(1, d.words);
  const pct = Math.min(100, (b.index / Math.max(1, n - 1)) * 100);
  const mins = (w: number) => fmtTime((w / wpm) * avgMultiplier(smart, voice));
  const ch = b.state === 'reading' ? d.toc.filter((t) => t.w <= b.index).pop() : undefined;
  const title = d.title || d.name;
  const recs = (cleanupId: string | null) => d.recordings.filter((r) => r.cleanupId === cleanupId).map((r) => (
    <Item key={r.id} nested icon="record" name={`${kokoroVoiceLabel(r.voice)} ×${r.ks.toFixed(2)}`}
      sub={[r.segments ? `${Math.min(100, Math.round((r.stored / r.segments) * 100))}% recorded` : 'recording', fmtMB(r.bytes), ago(r.updatedAt)].join(' · ')}
      onOpen={() => go(d, readRoute(d.id, cleanupId, r.id))}>
      <Act danger label="Delete" onClick={() => { if (confirm(`Delete this recording (${fmtMB(r.bytes)})?`)) void removeRecording(d.id, r.id); }} />
    </Item>
  ));

  return (
    <li className={'lib-book ' + b.state + (expanded ? ' open' : '')}>
      <div className="lib-row">
        <button className="lib-toggle" aria-expanded={expanded} onClick={() => setExpanded(!expanded)} title={expanded ? 'Hide details' : 'Show details and files'}>
          <svg className="ic lib-chev" viewBox="0 0 24 24" aria-hidden><path d="M9 6l6 6-6 6" /></svg>
          <Cover d={d} />
          <span className="lib-title">
            <span className="lib-name">{title}</span>
            <small>{[d.author, KIND[d.kind], ch?.l, elsewhere && 'file on your other devices: you’ll be asked for it'].filter(Boolean).join(' · ')}</small>
          </span>
          <span className="lib-progress">
            {b.state === 'new' ? <small>{mins(n)} to read</small> : <>
              <span className="book-bar"><i style={{ width: pct.toFixed(1) + '%' }} /></span>
              <small>{b.state === 'done' ? 'Finished' : `${Math.floor(pct)}% · ${mins(n - b.index)} left`}</small>
            </>}
          </span>
          <small className="lib-when">{b.state === 'new' ? 'Added ' + ago(d.addedAt) : ago(b.at)}</small>
        </button>
        <button className={'btn small lib-go' + (b.state === 'reading' ? ' primary' : '')} onClick={() => go(d, readRoute(d.id))}>
          {b.state === 'done' ? 'Read again' : b.state === 'reading' ? 'Continue' : 'Start'}
        </button>
      </div>
      {expanded && (
        <div className="lib-details">
          <h3>Original file</h3>
          <ul>
            <Item icon="page" name={d.name} sub={`${KIND[d.kind]} · ${fmtMB(d.size)} · ${d.words.toLocaleString()} words`} onOpen={() => go(d, readRoute(d.id, null, null))}>
              {d.fileStored !== false && <Download get={() => api.file(d.id)} name={d.name} />}
            </Item>
            {recs(null)}
          </ul>
          <h3>Clean-ups</h3>
          {d.cleanups.length ? <ul>{d.cleanups.map((c) => (
            <Fragment key={c.id}>
              <Item icon="clean" name={c.name} sub={`${c.marks} marks · ${c.origin === 'ai' ? 'AI' : c.origin} · ${ago(c.updatedAt)}`} onOpen={() => go(d, readRoute(d.id, c.id, null))}>
                <Act label="Rename" onClick={() => ask('Rename this clean-up:', c.name, (n) => void renameCleanup(d.id, c.id, n))} />
                <Act label="Duplicate" onClick={() => void copyCleanup(d.id, c.id, `${c.name} (copy)`)} />
                <Act danger label="Delete" onClick={() => {
                  const k = d.recordings.filter((r) => r.cleanupId === c.id).length;
                  if (confirm(`Delete the clean-up “${c.name}”${k ? ` and its ${k} recording${k === 1 ? '' : 's'}` : ''}?`)) void removeCleanup(d.id, c.id);
                }} />
              </Item>
              {recs(c.id)}
            </Fragment>
          ))}</ul> : <p className="lib-empty">None yet. Open the book and use the Clean-up panel to skip headers, footnotes and page numbers.</p>}
          <h3>Notes & summaries</h3>
          {d.companions.length ? <ul>{d.companions.map((m) => (
            <Item key={m.id} icon={m.kind === 'summary' ? 'toc' : 'page'} name={m.title} sub={`${KIND[m.kind]} · ${ago(m.updatedAt)}`}>
              {m.kind === 'file' && <Download get={() => api.companionFile(m.id)} name={m.title} />}
              <Act label="Rename" onClick={() => ask('Rename:', m.title, (n) => void renameCompanion(d.id, m.id, n))} />
              <Act danger label="Delete" onClick={() => { if (confirm(`Delete “${m.title}”?`)) void removeCompanion(d.id, m.id); }} />
            </Item>
          ))}</ul> : <p className="lib-empty">None yet. Notes, summaries and attached files you add while reading show up here.</p>}
          <div className="lib-foot">
            <small>Added {day(d.addedAt)}{d.lastOpened > d.addedAt ? ` · last opened ${day(d.lastOpened)}` : ''}</small>
            <button className="btn small ghost danger" onClick={() => { if (confirm(`Remove “${title}” from your library?\n\nIts file, clean-ups, recordings, notes and reading position will be deleted from the server.`)) void removeDocument(d.id); }}>
              <Icon name="trash" /><span>Remove from library</span>
            </button>
          </div>
        </div>
      )}
    </li>
  );
}

export function LibraryPage() {
  const { docs, cached, adding, legacy, me } = useLibrary();
  const online = useServer((s) => s.online);
  const { wpm, smart } = useSettings((s) => s.settings.reader);
  const voice = useSettings((s) => s.settings.voice.enabled);
  const [dragging, setDragging] = useState(false);
  const [query, setQuery] = useState('');
  const readMinutes = (words: number) => (words / wpm) * avgMultiplier(smart, voice);

  useEffect(() => { document.title = 'Library · Reader'; void refreshLibrary(); }, []);
  // back online: reload the list
  useEffect(() => { if (online && cached) void refreshLibrary(); }, [online, cached]);

  const entries = (docs ?? []).map((d) => ({ d, ...stateOf(d) }));
  const left = entries.filter((b) => b.state !== 'done').reduce((s, b) => s + readMinutes(b.d.words - b.index), 0);
  const q = query.trim().toLowerCase();
  const sorted = (docs ?? []).filter((d) => !q || `${d.title} ${d.author} ${d.name}`.toLowerCase().includes(q)).sort((a, b) => (a.title || a.name).localeCompare(b.title || b.name, undefined, { numeric: true, sensitivity: 'base' }));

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
          <button className="btn primary" disabled={!online || !!adding} onClick={() => void pickFile()}><Icon name="open" /><span>Add books</span></button>
          <button className="btn" onClick={() => navigate(readRoute(SAMPLE_ID))}>Try the sample</button>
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
      {legacy > 0 && online && !adding && (
        <div className="library-banner">This browser still has {legacy} book{legacy === 1 ? '' : 's'} from before the server library.
          <button className="btn small" onClick={() => void moveLegacyLibrary()}>Move {legacy === 1 ? 'it' : 'them'} to the server</button></div>
      )}
      {docs && docs.length === 0 && (
        <div className="empty-card">
          <div className="empty-word"><span>Re</span><b>a</b><span>d</span></div>
          <h2>One word at a time, always in the same spot.</h2>
          <p>Drop <strong>EPUB</strong>, <strong>PDF</strong> or <strong>TXT</strong> files here, or add them. {CLOUD && me && !me.storeFiles
            ? 'Your reading position, clean-ups, notes and recordings follow you to every device; the books themselves stay on yours.'
            : 'Your books are kept on your server, with their clean-ups and recordings, for every device.'}</p>
        </div>
      )}
      {!!docs?.length && (
        <div className="lib">
          <div className="lib-bar">
            <input type="search" className="lib-search" placeholder="Search titles and authors" aria-label="Search the library" value={query} onChange={(e) => setQuery(e.target.value)} />
            <span className="lib-cols" aria-hidden><span>Progress</span><span>Last read</span></span>
          </div>
          <ul className="lib-list">{sorted.map((d) => <BookRow key={d.id} d={d} />)}</ul>
          {!sorted.length && <p className="lib-empty">No books match “{query}”.</p>}
        </div>
      )}
      {dragging && <div className="drop"><div>Drop to add to the library</div></div>}
    </div>
  );
}
