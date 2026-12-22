/* Clean-up review: run the rules or an AI profile (on the reader server) over the book, into
 * the loaded clean-up or a new one, then go through the proposed skips and rewordings like a diff. The Original panel shows the same marks on
 * the page. Keys (when this panel has focus): j/k step, a accept, r reject, A/R the
 * whole category, u undo, e edit the spoken form, Escape deselect. */
import { useEffect, useMemo, useRef, useState, type KeyboardEvent } from 'react';
import { CATEGORIES, CHAT_SOURCE, chatLabel, CLEAN_PRESETS, presetOf, REPLACE, type CleanPresetId, type CostEstimate } from '@reader/ai';
import { ui } from '../app/appCommands';
import { Details, useDetails } from '../app/settingsUi';
import type { Mark } from '@reader/core';
import * as player from '../player/player';
import {
  cancelClean, costEstimate, decide, exportFiles, importSkipMap, refreshProfiles, runClean, selectMark, undoClean,
  useClean, visibleMarks, type StatusFilter,
} from '../state/clean';
import { useReader } from '../state/reader';
import { isSample, useSession } from '../state/session';
import { useSettings } from '../state/settings';
import { Icon } from './icons';
import { Select } from '../app/Select';

const catLabel = chatLabel;
const PICKABLE = Object.keys(CATEGORIES).filter((c) => c !== 'reword');

function fmtCost(c: CostEstimate | null): string {
  if (!c) return '';
  return 'Counts toward your Claude plan’s usage limits.';
}

function MarkRow({ m, text, selected }: { m: Mark; text: string; selected: boolean }) {
  const map = useClean((s) => s.map);
  const ref = useRef<HTMLDivElement>(null);
  const [say, setSay] = useState(m.say ?? '');
  useEffect(() => setSay(m.say ?? ''), [m.say]);
  useEffect(() => { if (selected) ref.current?.scrollIntoView({ block: 'nearest' }); }, [selected]);
  const details = useDetails();
  const rewording = m.say != null;
  const commitSay = () => { if (map && say.trim() && say !== m.say) map.setSay(m.id, say.trim()); };
  return (
    <div ref={ref} className={`mark-row ${m.status}${selected ? ' sel' : ''}`} data-id={m.id}
      onClick={() => { selectMark(m.id); player.go(m.w0); }}>
      <div className="mark-top">
        <span className={'mark-cat' + (rewording ? ' say' : '')}>{catLabel(m.category)}</span>
        <span className="mark-src">{m.source === 'rule' ? 'auto' : m.source === 'user' ? 'you' : m.source === CHAT_SOURCE ? 'your AI' : 'AI'}</span>
        {m.review && <span className={'mark-review ' + m.review.verdict} title={`${m.review.by}: ${m.review.note}`}>{m.review.verdict === 'agree' ? 'reviewed ✓' : 'disputed'}</span>}
        <span className="mark-acts">
          <button className={'icon-btn small' + (m.status === 'accepted' ? ' active' : '')} title="Accept (a)"
            onClick={(e) => { e.stopPropagation(); decide([m.id], m.status === 'accepted' ? 'pending' : 'accepted'); }} aria-label="Accept"><Icon name="check" /></button>
          <button className={'icon-btn small' + (m.status === 'rejected' ? ' active' : '')} title="Reject (r)"
            onClick={(e) => { e.stopPropagation(); decide([m.id], m.status === 'rejected' ? 'pending' : 'rejected'); }} aria-label="Reject"><Icon name="close" /></button>
        </span>
      </div>
      <div className={'mark-text' + (rewording ? '' : ' skip')}>{text}</div>
      {rewording && (
        <label className="mark-say" onClick={(e) => e.stopPropagation()}>
          <span>Spoken as</span>
          <input type="text" value={say} spellCheck={false} onChange={(e) => setSay(e.target.value)} onBlur={commitSay}
            onKeyDown={(e) => { if (e.key === 'Enter') { commitSay(); (e.target as HTMLInputElement).blur(); } if (e.key === 'Escape') { setSay(m.say ?? ''); (e.target as HTMLInputElement).blur(); } }} />
        </label>
      )}
      {m.reason && (selected || details) && <div className="mark-reason">{m.reason}</div>}
    </div>
  );
}

export function ReviewPanel() {
  const book = useReader((s) => s.book);
  const map = useClean((s) => s.map);
  const rev = useClean((s) => s.rev);
  const run = useClean((s) => s.run);
  const selected = useClean((s) => s.selected);
  const filter = useClean((s) => s.filter);
  const profiles = useClean((s) => s.profiles);
  const profilesStatus = useClean((s) => s.profilesStatus);
  const cleanup = useClean((s) => s.cleanup);
  const save = useClean((s) => s.save);
  const docId = useSession((s) => s.docId);
  const [into, setInto] = useState<'new' | 'current'>('new');
  const clean = useSettings((s) => s.settings.clean);
  const set = useSettings((s) => s.set);
  const [showOpts, setShowOpts] = useState(false);
  // the setup folds away once there are marks to review; opening or folding it by hand lasts until the next run
  const [setup, setSetup] = useState<boolean | null>(null);
  useEffect(() => { if (run.running) setSetup(null); }, [run.running]);
  const details = useDetails();
  const advanced = useSettings((s) => s.settings.reader.advanced);
  const [cost, setCost] = useState<CostEstimate | null>(null);
  const fileRef = useRef<HTMLInputElement>(null);
  const rootRef = useRef<HTMLDivElement>(null);

  const marks = useMemo(() => visibleMarks(), [map, rev, filter]); // eslint-disable-line react-hooks/exhaustive-deps
  const counts = useMemo(() => map?.counts() ?? null, [map, rev]);
  const cats = useMemo(() => {
    const out = new Map<string, number>();
    for (const m of map?.list() ?? []) if (m.status !== 'orphan') out.set(m.category, (out.get(m.category) ?? 0) + 1);
    return [...out].sort((a, b) => b[1] - a[1]);
  }, [map, rev]);

  useEffect(() => {
    let live = true;
    setCost(null);
    if (clean.profile && book) void costEstimate(clean.profile).then((c) => { if (live) setCost(c); });
    return () => { live = false; };
  }, [clean.profile, clean.categories, clean.instructions, book, profiles]);

  const textOf = (m: Mark) => {
    const w = book?.words ?? [];
    const s = w.slice(m.w0, Math.min(m.w1, m.w0 + 40)).join(' ');
    return m.w1 - m.w0 > 40 ? s + ' …' : s;
  };

  const step = (d: number) => {
    if (!marks.length) return;
    const i = marks.findIndex((m) => m.id === selected);
    const next = marks[Math.max(0, Math.min(marks.length - 1, i < 0 ? (d > 0 ? 0 : marks.length - 1) : i + d))];
    selectMark(next.id);
    player.go(next.w0);
  };

  /** Decide the selected mark (or the whole category), then move to the next one. */
  const act = (status: 'accepted' | 'rejected', wholeCategory = false) => {
    const cur = marks.find((m) => m.id === selected);
    if (!cur) return;
    const ids = wholeCategory ? marks.filter((m) => m.category === cur.category).map((m) => m.id) : [cur.id];
    const i = marks.indexOf(cur);
    const after = marks.slice(i + 1).find((m) => !ids.includes(m.id)) ?? marks.slice(0, i).reverse().find((m) => !ids.includes(m.id));
    decide(ids, status);
    if (filter.status !== 'all' && filter.status !== status) selectMark(after?.id ?? null);
    else step(1);
  };

  const onKey = (e: KeyboardEvent) => {
    const t = e.target as HTMLElement;
    if (t.matches('input, textarea, select') || e.metaKey || e.ctrlKey || e.altKey) return;
    const k = e.key;
    let handled = true;
    if (k === 'j' || k === 'ArrowDown') step(1);
    else if (k === 'k' || k === 'ArrowUp') step(-1);
    else if (k === 'a') act('accepted');
    else if (k === 'r') act('rejected');
    else if (k === 'A') act('accepted', true);
    else if (k === 'R') act('rejected', true);
    else if (k === 'u') undoClean();
    else if (k === 'e') (rootRef.current?.querySelector('.mark-row.sel .mark-say input') as HTMLInputElement | null)?.focus();
    else if (k === 'Escape') selectMark(null);
    else handled = false;
    if (handled) { e.preventDefault(); e.stopPropagation(); }
  };

  const setFilter = (patch: Partial<typeof filter>) => useClean.setState({ filter: { ...filter, ...patch } });
  const ids = marks.filter((m) => m.status !== 'accepted').map((m) => m.id);

  if (!book) return <div className="panel-empty">Open a book to review its clean-up.</div>;
  if (isSample() || !docId) return <div className="panel-empty">Clean-ups are kept with books in your library. Add a book to make one.</div>;
  const profile = profiles.find((p) => p.id === clean.profile);
  const preset = presetOf(clean);
  const usePreset = (id: CleanPresetId) =>
    set('clean', { categories: [...CLEAN_PRESETS[id].categories], instructions: CLEAN_PRESETS[id].instructions });
  const target = map ? into : 'new';
  const pct = run.total ? Math.round((run.done / run.total) * 100) : null;

  const marked = !!counts && counts.total > counts.orphan;
  const setupOpen = run.running || (setup ?? (!marked || !!run.error));

  const saveState = save === 'saving' ? 'Saving…' : save === 'unsaved' ? 'Not saved yet' : save === 'readonly' ? 'Read-only: your library can’t be reached' : 'Saved';

  return (
    <div className="review" ref={rootRef} tabIndex={-1} onKeyDown={onKey}>
      <section className="review-run">
        <h3 className="sec-title">
          <button className="adv-toggle" aria-expanded={setupOpen} disabled={run.running} onClick={() => setSetup(!setupOpen)}><Icon name="chevronDown" />Clean up this book</button>
        </h3>
        <div className="review-note">
          {cleanup
            ? <>Using <b>{cleanup.name}</b> · {saveState}</>
            : 'Nothing cleaned up yet: the book reads as printed.'}
        </div>

        {setupOpen && <>
        <div className="review-field">
          <div className="review-field-head">
            <span className="field-label">What to clean</span>
            <button className="btn link" aria-expanded={showOpts} onClick={() => setShowOpts(!showOpts)}>{showOpts ? 'Hide choices' : 'Choose…'}</button>
          </div>
          <div className="review-filter" role="radiogroup" aria-label="What to clean">
            {(Object.keys(CLEAN_PRESETS) as CleanPresetId[]).map((id) => (
              <button key={id} role="radio" aria-checked={preset === id} className={'chip' + (preset === id ? ' on' : '')}
                title={CLEAN_PRESETS[id].note} onClick={() => usePreset(id)}>{CLEAN_PRESETS[id].label}</button>
            ))}
            {!preset && <button role="radio" aria-checked className="chip on" title="Your own choice of what to clean" onClick={() => setShowOpts(true)}>Custom</button>}
          </div>
          <Details><div className="review-note">{preset ? CLEAN_PRESETS[preset].note : 'Your own choice of what to skip and reword.'}</div></Details>
          {showOpts && (
            <div className="review-opts">
              <div className="cat-grid">
                {PICKABLE.map((c) => (
                  <label key={c} title={CATEGORIES[c][1]}>
                    <input type="checkbox" checked={clean.categories.includes(c)}
                      onChange={(e) => set('clean', { categories: e.target.checked ? [...clean.categories, c] : clean.categories.filter((x) => x !== c) })} />
                    {catLabel(c)}{REPLACE.has(c) ? ' (reword)' : ''}
                  </label>
                ))}
              </div>
              <label className="field"><span>Your own instructions</span>
                <textarea key={clean.instructions} rows={3} placeholder="e.g. “skip the Greek quotations”" defaultValue={clean.instructions}
                  onBlur={(e) => { if (e.target.value !== clean.instructions) set('clean', { instructions: e.target.value }); }} />
              </label>
              <label className="field inline" title="A second AI checks the first one’s marks"><span>Second opinion</span>
                <Select value={clean.reviewer} onChange={(e) => set('clean', { reviewer: e.target.value })}>
                  <option value="">None</option>
                  {profiles.map((p) => <option key={p.id} value={p.id}>{p.label}</option>)}
                </Select>
              </label>
            </div>
          )}
        </div>

        <div className="review-line">
          <label className="field inline"><span>Using</span>
            <Select value={clean.profile} aria-label="AI to use" onChange={(e) => set('clean', { profile: e.target.value })}>
              <option value="">Built-in rules (no AI)</option>
              {profiles.map((p) => <option key={p.id} value={p.id}>{p.label}{p.ready === false ? ' — not available' : ''}</option>)}
            </Select>
          </label>
        </div>
        {map && (
          <div className="review-line">
            <label className="field inline"><span>Save to</span>
              <Select value={target} aria-label="Where the marks go" title="Where the marks go" onChange={(e) => setInto(e.target.value as 'new' | 'current')}>
                <option value="new">A new clean-up</option>
                <option value="current">“{cleanup?.name}”</option>
              </Select>
            </label>
          </div>
        )}
        <div className="review-line">
          {run.running
            ? <button className="btn wide" onClick={cancelClean}>Cancel</button>
            : <button className="btn primary wide" disabled={!!profile && profile.ready === false} onClick={() => void runClean({ rulesOnly: !clean.profile, into: target })}>{clean.profile ? 'Clean up with AI' : 'Clean up'}</button>}
        </div>

        {(profilesStatus || (profile && profile.ready === false)) && (
          <div className="review-note warn">
            AI clean-up isn’t available right now. <button className="btn link" onClick={() => void refreshProfiles()}>Check again</button>
          </div>
        )}
        {profile && profile.ready !== false && !run.running && <Details><div className="review-note">{profile.note ? profile.note + ' ' : ''}{fmtCost(cost)}</div></Details>}
        {run.running && (
          <div className="review-note">
            {run.msg || 'Working…'}
            {pct != null && <div className="bar"><i style={{ width: pct + '%' }} /></div>}
          </div>
        )}
        </>}
        {!run.running && run.msg && <div className="review-note">{run.msg}{details && run.usage?.cost_usd ? ` Cost about $${run.usage.cost_usd.toFixed(2)}.` : ''}</div>}
        {run.error && <div className="review-note warn">The clean-up didn’t finish: {run.error}</div>}
        {setupOpen && <div className="review-note"><button className="btn link" onClick={() => ui.openChatClean()}>Use your own AI chat instead…</button></div>}
      </section>

      {marked && <section className="review-head">
        <h3 className="sec-title">Review</h3>
        <div className="review-filter" role="radiogroup" aria-label="Show">
          {(['pending', 'accepted', 'rejected', 'all'] as StatusFilter[]).map((s) => (
            <button key={s} role="radio" aria-checked={filter.status === s} className={'chip' + (filter.status === s ? ' on' : '')} onClick={() => setFilter({ status: s })}>
              {s === 'pending' ? 'To review' : s === 'all' ? 'All' : s[0].toUpperCase() + s.slice(1)}{counts && s !== 'all' ? ` ${counts[s]}` : counts ? ` ${counts.total - counts.orphan}` : ''}
            </button>
          ))}
        </div>
        <Select value={filter.category} aria-label="Kind" onChange={(e) => setFilter({ category: e.target.value })}>
          <option value="">All kinds</option>
          {cats.map(([c, n]) => <option key={c} value={c}>{catLabel(c)} ({n})</option>)}
        </Select>
        <div className="review-bulk">
          <button className={'btn wide' + (setupOpen ? '' : ' primary')} disabled={!ids.length} onClick={() => decide(ids, 'accepted')}>Accept all{ids.length ? ` ${ids.length}` : ''}{filter.category ? ' of this kind' : ''}</button>
          <button className="btn small" disabled={!marks.length} onClick={() => decide(marks.filter((m) => m.status !== 'rejected').map((m) => m.id), 'rejected')}>Reject shown</button>
          <button className="btn small" disabled={!map?.canUndo()} onClick={undoClean} title="Undo (u)">Undo</button>
        </div>
      </section>}

      <div className="mark-list">
        {marks.map((m) => <MarkRow key={m.id} m={m} text={textOf(m)} selected={m.id === selected} />)}
        {!marks.length && map && <div className="panel-empty">{marked ? 'Nothing here.' : 'Nothing marked yet. Press Clean up above.'}</div>}
      </div>

      <div className="review-foot">
        <label className="apply-toggle" title={clean.apply ? 'Reading skips accepted marks and speaks rewordings' : 'Reading everything as printed'}>
          <input type="checkbox" checked={clean.apply} onChange={(e) => set('clean', { apply: e.target.checked })} />
          Use accepted changes while reading
        </label>
        <div className="review-files">
          <button className="btn link" disabled={!map} title="Save this clean-up as a file" onClick={() => void exportFiles('skipmap')}>Save to file</button>
          <button className="btn link" title="Open a clean-up from a file" onClick={() => fileRef.current?.click()}>Open file…</button>
          {advanced && <button className="btn link" onClick={() => void exportFiles('blocks')} title="The book’s text split into blocks, for testing clean-ups outside the app">Export text blocks</button>}
        </div>
        <input ref={fileRef} type="file" accept=".json,application/json" hidden
          onChange={(e) => { const f = e.target.files?.[0]; if (f) void importSkipMap(f); e.target.value = ''; }} />
      </div>
    </div>
  );
}
