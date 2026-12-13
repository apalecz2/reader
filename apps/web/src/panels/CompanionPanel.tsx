/* A companion of the open book, as a tab: a note (edited here, saved as you type), a summary (read,
 * or made again) or an attached file (read-only). Its panel id is `c:<companion id>`. */
import { FLAG_PARA_END, loadFile } from '@reader/core';
import type { Companion, CompanionInfo } from '@reader/shared';
import type { IDockviewPanelProps } from 'dockview-react';
import { useEffect, useRef, useState } from 'react';
import { api, ApiError } from '../library/api';
import { removeCompanion, renameCompanion } from '../library/library';
import { regenerate, useSummaries } from '../state/companions';
import { toast, toastError } from '../state/reader';
import { useSession } from '../state/session';
import { Icon } from './icons';

const KIND_LABEL: Record<CompanionInfo['kind'], string> = { summary: 'Summary', note: 'Note', file: 'Attached file' };

export function CompanionPanel({ api: panel }: IDockviewPanelProps) {
  const id = panel.id.slice(2);
  const docId = useSession((s) => s.docId);
  const [c, setC] = useState<Companion | null>(null);
  const [error, setError] = useState('');
  const [title, setTitle] = useState('');

  useEffect(() => {
    let live = true;
    api.companion(id).then((m) => { if (live) { setC(m); setTitle(m.title); } })
      .catch((e) => { if (live) setError(e instanceof ApiError && e.offline ? 'The server can’t be reached.' : (e as Error).message); });
    return () => { live = false; };
  }, [id]);

  if (error) return <div className="panel-empty">Couldn’t open this: {error}</div>;
  if (!c || !docId) return <div className="panel-empty">Opening…</div>;

  const rename = () => {
    const t = title.trim();
    if (!t) { setTitle(c.title); return; }
    if (t !== c.title) { setC({ ...c, title: t }); void renameCompanion(docId, c.id, t); }
  };
  const remove = () => {
    if (confirm(`Delete “${c.title}”?`)) void removeCompanion(docId, c.id);
  };

  return (
    <>
      <div className="panel-head">
        <div className="panel-nav">
          <span className="companion-kind">{KIND_LABEL[c.kind]}</span>
          <input className="companion-title" type="text" value={title} aria-label="Title" maxLength={200}
            onChange={(e) => setTitle(e.target.value)} onBlur={rename} onKeyDown={(e) => { if (e.key === 'Enter') e.currentTarget.blur(); }} />
        </div>
        <div className="panel-actions">
          {c.kind === 'summary' && <Regenerate c={c} onDone={(body, info) => setC({ ...c, ...info, body })} />}
          <button className="icon-btn small" title="Delete" aria-label="Delete" onClick={remove}><Icon name="trash" /></button>
        </div>
      </div>
      <div className="companion-body">
        {c.kind === 'note' && <NoteEditor c={c} />}
        {c.kind === 'summary' && <div className="companion-text">{c.body}</div>}
        {c.kind === 'file' && <AttachedFile c={c} />}
      </div>
    </>
  );
}

function Regenerate({ c, onDone }: { c: Companion; onDone(body: string, info: CompanionInfo): void }) {
  const running = useSummaries((s) => !!s.running[c.id]);
  return (
    <button className="btn small" disabled={running || !c.scope} title="Summarise the same words again"
      onClick={async () => { const r = await regenerate(c, c.rev); if (r) onDone(r.body, r.info); }}>
      {running ? 'Summarising…' : 'Regenerate'}
    </button>
  );
}

/** A note: saved a moment after typing stops, and when the tab closes or the page goes. Another
 *  device's newer save isn't overwritten without asking. */
function NoteEditor({ c }: { c: Companion }) {
  const [text, setText] = useState(c.body);
  const [conflict, setConflictState] = useState<Companion | null>(null);
  // read by saves started earlier (timers, the page closing): a ref, not the render's value
  const blocked = useRef(false);
  const setConflict = (v: Companion | null) => { blocked.current = !!v; setConflictState(v); };
  const [state, setState] = useState<'saved' | 'unsaved' | 'saving' | 'error'>('saved');
  const rev = useRef(c.rev);
  const pending = useRef<string | null>(null);
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);

  const save = async () => {
    clearTimeout(timer.current);
    const body = pending.current;
    if (body == null || blocked.current) return;
    pending.current = null;
    setState('saving');
    try {
      rev.current = (await api.saveCompanion(c.id, rev.current, body)).rev;
      setState(pending.current == null ? 'saved' : 'unsaved');
    } catch (e) {
      pending.current ??= body;
      if (e instanceof ApiError && e.status === 409) { setConflict(await api.companion(c.id).catch(() => null)); setState('unsaved'); return; }
      setState('error');
      if (e instanceof ApiError && e.offline) toast('The note will save when the server is back.', 4000);
      else toastError(`Couldn’t save the note: ${(e as Error).message}`, 4000);
      timer.current = setTimeout(save, 5000);
    }
  };

  // last chance: the tab closes or the page goes
  useEffect(() => {
    const flush = () => {
      if (pending.current == null || blocked.current) return;
      void fetch(`/api/v1/companions/${encodeURIComponent(c.id)}`, {
        method: 'PUT', keepalive: true, headers: { 'Content-Type': 'application/json', 'If-Match': String(rev.current) },
        body: JSON.stringify({ body: pending.current }),
      }).catch(() => {});
    };
    window.addEventListener('pagehide', flush);
    return () => { window.removeEventListener('pagehide', flush); clearTimeout(timer.current); flush(); };
  }, [c.id]);

  const edit = (v: string) => {
    setText(v);
    pending.current = v;
    setState('unsaved');
    clearTimeout(timer.current);
    timer.current = setTimeout(save, 700);
  };

  return (
    <>
      {conflict && (
        <div className="review-note warn companion-conflict">
          This note was changed somewhere else.{' '}
          <button className="btn link" onClick={() => { rev.current = conflict.rev; setConflict(null); setTimeout(save); }}>Keep mine</button>{' '}
          <button className="btn link" onClick={() => { rev.current = conflict.rev; pending.current = null; setText(conflict.body); setConflict(null); setState('saved'); }}>Load theirs</button>
        </div>
      )}
      <textarea className="companion-note" value={text} placeholder="Write your notes on this book…" aria-label="Note" onChange={(e) => edit(e.target.value)} onBlur={() => void save()} />
      <div className="companion-status" aria-live="polite">{state === 'saved' ? 'Saved' : state === 'saving' ? 'Saving…' : state === 'error' ? 'Not saved yet' : ''}</div>
    </>
  );
}

const EXT: Record<string, string> = { epub: 'epub', html: 'html', text: 'txt', pdf: 'pdf' };

/** An attached file, read-only. */
function AttachedFile({ c }: { c: Companion }) {
  const [url, setUrl] = useState<string | null>(null);
  const [paras, setParas] = useState<string[] | null>(null);
  const [error, setError] = useState('');

  useEffect(() => {
    let live = true, made: string | null = null;
    (async () => {
      const blob = await api.companionFile(c.id);
      if (c.fileKind === 'pdf') {
        // the browser's own PDF viewer
        made = URL.createObjectURL(new Blob([blob], { type: 'application/pdf' }));
        if (live) setUrl(made); else URL.revokeObjectURL(made);
        return;
      }
      // shortcut: text only, not the page view (BookView is tied to the reader's book); render it if formatting matters
      const book = await loadFile(new File([blob], `file.${EXT[c.fileKind ?? 'text']}`));
      const out: string[] = [];
      let cur: string[] = [];
      book.words.forEach((w, i) => { cur.push(w); if (book.flags[i] & FLAG_PARA_END) { out.push(cur.join(' ')); cur = []; } });
      if (cur.length) out.push(cur.join(' '));
      if (live) setParas(out);
    })().catch((e) => { if (live) setError((e as Error).message || String(e)); });
    return () => { live = false; if (made) URL.revokeObjectURL(made); };
  }, [c.id, c.fileKind]);

  if (error) return <div className="panel-empty">Couldn’t open the file: {error}</div>;
  if (url) return <iframe className="companion-pdf" src={url} title={c.title} />;
  if (!paras) return <div className="panel-empty">Opening…</div>;
  return <div className="companion-text">{paras.map((p, i) => <p key={i}>{p}</p>)}</div>;
}
