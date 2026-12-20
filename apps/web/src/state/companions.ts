/* A book's companions (summaries, notes, attached files): making them and opening them as tabs.
 * Summaries are AI jobs on the reader server (the `summarize` task), over the current chapter or the
 * whole book; their text is saved as a companion when the job is done. */
import { Doc, ServerTransport } from '@reader/ai';
import type { CompanionInfo, SummarizeInput, SummarizeResult, WordRange } from '@reader/shared';
import type { DockviewGroupPanel } from 'dockview-react';
import { create } from 'zustand';
import { api, API, apiFetch, why } from '../library/api';
import { attachFile, createCompanion } from '../library/library';
import { ACCEPT } from '../library/pick';
import { companionPanelId, showPanel } from '../app/workspace';
import { bookBlocks, profileById, refreshProfiles, useClean } from './clean';
import { toast, toastError, useReader } from './reader';
import { dismiss, notify } from './notify';
import { isSample, useSession } from './session';
import { getSettings } from './settings';

/** Summaries being made: companion id (when regenerating) or a scope key → label. */
export const useSummaries = create<{ running: Record<string, string> }>(() => ({ running: {} }));
const setRunning = (key: string, label: string | null) => {
  const running = { ...useSummaries.getState().running };
  if (label) running[key] = label; else delete running[key];
  useSummaries.setState({ running });
};

/** The open book's id, if companions can be added to it (not the sample). */
function bookId(): string | null {
  const { docId, doc } = useSession.getState();
  if (!docId || !doc || isSample()) { toast('Companions need a book from the library.', 3000); return null; }
  return docId;
}

export function openCompanion(id: string, into?: DockviewGroupPanel) {
  showPanel(companionPanelId(id), false, into);
}

const shortDate = () => new Date().toLocaleDateString(undefined, { day: 'numeric', month: 'short' });

export async function newNote(into?: DockviewGroupPanel) {
  const id = bookId();
  if (!id) return;
  const m = await createCompanion(id, { kind: 'note', title: `Note · ${shortDate()}` });
  if (m) openCompanion(m.id, into);
}

export function attach(into?: DockviewGroupPanel) {
  const id = bookId();
  if (!id) return;
  const input = document.createElement('input');
  input.type = 'file';
  input.accept = ACCEPT;
  input.onchange = async () => {
    const f = input.files?.[0];
    if (!f) return;
    const m = await attachFile(id, f);
    if (m) openCompanion(m.id, into);
  };
  input.click();
}

/** The current chapter's words, or the whole book's. */
function scopeOf(which: 'chapter' | 'book'): { range: WordRange; label: string } | null {
  const { book, tocSorted, chapterPos } = useReader.getState();
  if (!book) return null;
  const n = book.words.length;
  if (which === 'book' || chapterPos < 0) return { range: { w0: 0, w1: n }, label: book.title || 'The book' };
  const cur = tocSorted[chapterPos].entry;
  const next = tocSorted.slice(chapterPos + 1).find((t) => t.entry.wordIndex > cur.wordIndex);
  return { range: { w0: cur.wordIndex, w1: next ? next.entry.wordIndex : n }, label: cur.label };
}

/** The text of a stretch of the book, a paragraph per block. */
async function textOf(range: WordRange): Promise<string | null> {
  const blocks = bookBlocks();
  if (!blocks) return null;
  const doc = Doc.fromJSON((await blocks) as never);
  return doc.blocksBetween(range.w0, range.w1)
    .map((b) => b.words.slice(Math.max(0, range.w0 - b.w0), Math.max(0, range.w1 - b.w0)).join(' '))
    .filter(Boolean).join('\n\n');
}

/** The AI profile to use: the one chosen for clean-ups, else the first the server can run. */
async function profile() {
  if (!useClean.getState().profiles.length) await refreshProfiles();
  const chosen = getSettings().clean.profile;
  const p = (chosen && profileById(chosen)) || useClean.getState().profiles.find((x) => x.ready !== false);
  if (!p) { toast('Summaries need AI, which isn’t set up.', 4000); return null; }
  if (p.ready === false) { console.warn(`${p.label}: ${p.status}`); toast(`${p.label} isn’t available right now.`, 4000); return null; }
  return p;
}

async function runSummary(key: string, label: string, title: string, range: WordRange): Promise<string | null> {
  const p = await profile();
  if (!p) return null;
  if (useSummaries.getState().running[key]) { toast('That summary is already being made.', 2500); return null; }
  const text = await textOf(range);
  if (!text) { toast('There’s no text there to summarise.', 3000); return null; }
  setRunning(key, label);
  notify({ id: `summary:${key}`, text: `Summarising ${label}`, progress: null, ms: 0 });
  try {
    const input: SummarizeInput = { title, text, profile: p.id };
    const r = await new ServerTransport({ base: API, fetch: apiFetch }).runTask<SummarizeResult>('summarize', input, {});
    return r.text;
  } catch (e) {
    toastError(`Couldn’t make the summary: ${why(e, 'The AI couldn’t finish. Try again in a moment.')}`, 6000);
    return null;
  } finally {
    setRunning(key, null);
    dismiss(`summary:${key}`);
  }
}

/** Summarise the current chapter or the whole book into a new companion, and open it. */
export async function summarize(which: 'chapter' | 'book', into?: DockviewGroupPanel) {
  const id = bookId();
  const scope = scopeOf(which);
  if (!id || !scope) return;
  const bookTitle = useReader.getState().book?.title ?? '';
  const body = await runSummary(`${which}:${scope.range.w0}`, `“${scope.label}”`, bookTitle, scope.range);
  if (body == null) return;
  const m = await createCompanion(id, { kind: 'summary', title: `Summary: ${scope.label}`.slice(0, 200), body, scope: scope.range });
  if (m) { openCompanion(m.id, into); toast(`Summary of ${scope.label} ready`, 2500); }
}

/** Make a summary again over the same words; returns the new text and info (null if it failed). */
export async function regenerate(c: CompanionInfo, rev: number) {
  if (!c.scope) return null;
  const body = await runSummary(c.id, `“${c.title}”`, useReader.getState().book?.title ?? '', c.scope);
  if (body == null) return null;
  try {
    return { body, info: await api.saveCompanion(c.id, rev, body) };
  } catch (e) {
    toastError(`Couldn’t save the new summary: ${why(e)}`, 5000);
    return null;
  }
}
