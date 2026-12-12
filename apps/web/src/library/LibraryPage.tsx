/* The library page: every document on the reader server, grouped by reading state. Each card
 * picks the clean-up and recording to load (by default the ones used last) and opens the
 * document in the workspace; "Manage" renames, copies and deletes them. */
import { useEffect, useState } from 'react';
import { avgMultiplier, fmtTime } from '@reader/core';
import { kokoroVoiceLabel } from '@reader/voice';
import type { DocumentInfo, RecordingInfo } from '@reader/shared';
import { navigate, readRoute } from '../app/route';
import { Icon } from '../panels/icons';
import { useSettings } from '../state/settings';
import { useServer } from './api';
import { positions } from './db';
import {
  copyCleanup, moveLegacyLibrary, refreshLibrary, removeCleanup, removeDocument, removeRecording, renameCleanup, useLibrary,
} from './library';
import { SAMPLE_ID } from './open';
import { addFiles, pickFile } from './pick';
import { Select } from '../app/Select';
import { Notifications } from '../app/Notifications';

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
const recLabel = (r: RecordingInfo) =>
  `${kokoroVoiceLabel(r.voice)} ×${r.ks.toFixed(2)}${r.segments ? ` · ${Math.min(100, Math.round((r.stored / r.segments) * 100))}%` : ''}`;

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

/** What a document's clean-ups and recordings are, with rename / copy / delete. */
function Manage({ d }: { d: DocumentInfo }) {
  return (
    <div className="book-manage">
      <div className="book-manage-h">Clean-ups</div>
      {!d.cleanups.length && <div className="book-manage-row muted">None yet: open the book and run the rules or AI (Clean-up panel).</div>}
      {d.cleanups.map((c) => (
        <div key={c.id} className="book-manage-row">
          <span>{c.name}<small>{c.marks} marks · {c.origin === 'ai' ? 'AI' : c.origin} · {ago(c.updatedAt)}</small></span>
          <button className="btn small" onClick={() => { const n = prompt('Rename this clean-up:', c.name); if (n?.trim()) void renameCleanup(d.id, c.id, n.trim()); }}>Rename</button>
          <button className="btn small" onClick={() => void copyCleanup(d.id, c.id, `${c.name} (copy)`)}>Copy</button>
          <button className="btn small" onClick={() => {
            const recs = d.recordings.filter((r) => r.cleanupId === c.id).length;
            if (confirm(`Delete the clean-up “${c.name}”${recs ? ` and its ${recs} recording${recs === 1 ? '' : 's'}` : ''}?`)) void removeCleanup(d.id, c.id);
          }}>Delete</button>
        </div>
      ))}
      <div className="book-manage-h">Recordings</div>
      {!d.recordings.length && <div className="book-manage-row muted">None yet: open the book and record it (Recording panel).</div>}
      {d.recordings.map((r) => (
        <div key={r.id} className="book-manage-row">
          <span>{recLabel(r)}<small>{r.cleanupId ? d.cleanups.find((c) => c.id === r.cleanupId)?.name ?? '?' : 'no clean-up'} · {fmtMB(r.bytes)}</small></span>
          <button className="btn small" onClick={() => { if (confirm(`Delete this recording (${fmtMB(r.bytes)})?`)) void removeRecording(d.id, r.id); }}>Delete</button>
        </div>
      ))}
    </div>
  );
}

function Card({ d }: { d: DocumentInfo }) {
  const { wpm, smart } = useSettings((s) => s.settings.reader);
  const voice = useSettings((s) => s.settings.voice.enabled);
  const readMinutes = (words: number) => (words / wpm) * avgMultiplier(smart, voice);
  const [cleanupId, setCleanup] = useState<string | null>(d.lastCleanupId);
  const [recordingId, setRecording] = useState<string | null>(d.lastRecordingId);
  const [manage, setManage] = useState(false);
  useEffect(() => { setCleanup(d.lastCleanupId); setRecording(d.lastRecordingId); }, [d.lastCleanupId, d.lastRecordingId]);
  const c = d.cleanups.some((x) => x.id === cleanupId) ? cleanupId : null;
  const recs = d.recordings.filter((r) => r.cleanupId === c);
  const r = recs.some((x) => x.id === recordingId) ? recordingId : null;
  const b = stateOf(d);
  const n = Math.max(1, d.words);
  const pct = Math.min(100, (b.index / Math.max(1, n - 1)) * 100);
  const ch = b.state === 'reading' ? d.toc.filter((t) => t.w <= b.index).pop() : undefined;
  const open = () => navigate(readRoute(d.id, c, r));

  return (
    <article className={'book-card ' + b.state}>
      <button className="book-open" onClick={open} title={b.state === 'done' ? 'Read again' : b.state === 'reading' ? 'Continue reading' : 'Start reading'}>
        <Cover d={d} />
        <div className="book-info">
          <div className="book-name">{d.title || d.name}</div>
          {d.author && <div className="book-author">{d.author}</div>}
          {ch && <div className="book-chapter">{ch.l}</div>}
          <div className="book-meta">
            {b.state !== 'new' && <div className="book-bar"><i style={{ width: pct.toFixed(1) + '%' }} /></div>}
            {b.state === 'reading' && <><span><b>{fmtTime(readMinutes(n - b.index))} left</b> · {Math.floor(pct)}%</span><span>Read {ago(b.at)}</span></>}
            {b.state === 'new' && <><span><b>{fmtTime(readMinutes(n))}</b> to read</span><span>{d.words.toLocaleString()} words</span></>}
            {b.state === 'done' && <><span><b>Finished</b> {ago(b.at)}</span><span>{d.words.toLocaleString()} words</span></>}
          </div>
        </div>
      </button>
      <div className="book-load">
        <label title="Which clean-up to read with">
          <span>Clean-up</span>
          <Select value={c ?? ''} onChange={(e) => { setCleanup(e.target.value || null); setRecording(null); }}>
            <option value="">None (as printed)</option>
            {d.cleanups.map((x) => <option key={x.id} value={x.id}>{x.name}</option>)}
          </Select>
        </label>
        <label title="Which recording to listen from">
          <span>Recording</span>
          <Select value={r ?? ''} disabled={!recs.length} onChange={(e) => setRecording(e.target.value || null)}>
            <option value="">{recs.length ? 'None (live voice)' : 'None for this clean-up'}</option>
            {recs.map((x) => <option key={x.id} value={x.id}>{recLabel(x)}</option>)}
          </Select>
        </label>
        <button className={'icon-btn small' + (manage ? ' active' : '')} title="Manage clean-ups and recordings" aria-label="Manage" aria-pressed={manage} onClick={() => setManage(!manage)}><Icon name="more" /></button>
      </div>
      {manage && <Manage d={d} />}
      <button className="icon-btn small book-remove" title="Remove from library" aria-label={`Remove ${d.title} from library`}
        onClick={() => { if (confirm(`Remove “${d.title}” from your library?\n\nIts file, clean-ups, recordings and reading position will be deleted from the server.`)) void removeDocument(d.id); }}>
        <Icon name="trash" />
      </button>
    </article>
  );
}

export function LibraryPage() {
  const { docs, cached, adding, legacy } = useLibrary();
  const online = useServer((s) => s.online);
  const { wpm, smart } = useSettings((s) => s.settings.reader);
  const voice = useSettings((s) => s.settings.voice.enabled);
  const [dragging, setDragging] = useState(false);
  const readMinutes = (words: number) => (words / wpm) * avgMultiplier(smart, voice);

  useEffect(() => { document.title = 'Library · Reader'; void refreshLibrary(); }, []);
  // back online: reload the list
  useEffect(() => { if (online && cached) void refreshLibrary(); }, [online, cached]);

  const entries = (docs ?? []).map((d) => ({ d, ...stateOf(d) }));
  const groups: [string, string, typeof entries][] = [
    ['Continue reading', `${fmtTime(entries.filter((b) => b.state === 'reading').reduce((s, b) => s + readMinutes(b.d.words - b.index), 0))} left in total`,
      entries.filter((b) => b.state === 'reading').sort((a, b) => b.at - a.at)],
    ['Not started', `${fmtTime(entries.filter((b) => b.state === 'new').reduce((s, b) => s + readMinutes(b.d.words), 0))} of reading`,
      entries.filter((b) => b.state === 'new').sort((a, b) => b.d.addedAt - a.d.addedAt)],
    ['Finished', `${entries.filter((b) => b.state === 'done').length} books`,
      entries.filter((b) => b.state === 'done').sort((a, b) => b.at - a.at)],
  ];

  return (
    <div className={'library library-page' + (dragging ? ' dragging' : '')}
      onDragOver={(e) => { if ([...e.dataTransfer.types].includes('Files')) { e.preventDefault(); setDragging(true); } }}
      onDragLeave={(e) => { if (e.currentTarget === e.target) setDragging(false); }}
      onDrop={(e) => { e.preventDefault(); setDragging(false); void addFiles([...e.dataTransfer.files]); }}>
      <div className="library-head">
        <div>
          <div className="brand"><span>Re</span><b>a</b><span>d</span></div>
          <h1>Library</h1>
          {entries.length > 0 && <p className="home-sub">{entries.length} {entries.length === 1 ? 'book' : 'books'} · estimates at {wpm} wpm{smart && !voice ? ' with smart pauses' : ''}</p>}
        </div>
        <div className="home-actions">
          <button className="btn primary" disabled={!online || !!adding} onClick={() => void pickFile()}><Icon name="open" /><span>Add books</span></button>
          <button className="btn" onClick={() => navigate(readRoute(SAMPLE_ID))}>Try the sample</button>
          <Notifications />
        </div>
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
          <p>Drop <strong>EPUB</strong>, <strong>PDF</strong> or <strong>TXT</strong> files here, or add them. Your books are kept on your server, with their clean-ups and recordings, for every device.</p>
        </div>
      )}
      {groups.filter(([, , list]) => list.length).map(([title, summary, list]) => (
        <section className="shelf" key={title}>
          <h2>{title}<small>{summary}</small></h2>
          <div className="shelf-grid">{list.map((b) => <Card key={b.d.id} d={b.d} />)}</div>
        </section>
      ))}
      {dragging && <div className="drop"><div>Drop to add to the library</div></div>}
    </div>
  );
}
