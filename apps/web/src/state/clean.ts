/* Clean-up: the loaded clean-up's marks (a SkipMap), the reading plan made from them, and runs.
 *
 * - A document can have several clean-ups on the server; the session says which one is
 *   loaded (or none). Its marks autosave there, with the revision they started from, so a
 *   change made on another device isn't overwritten.
 * - The free rules run in this browser, only when asked (adding a book doesn't run them).
 * - AI runs are jobs on the reader server, which calls claude-runner. Their marks go into a
 *   new clean-up or the loaded one (chosen at the start) as pending marks to review.
 * - Marks from the user's own AI chat (a pasted reply, packages/ai external.ts) go in the
 *   same way, as pending marks.
 * - Reading uses only accepted marks (the reading plan), when "apply" is on. */
import { Doc, estimateCost, importChatReply, rules, ServerTransport, type ChatImport, type CostEstimate } from '@reader/ai';
import { buildBlocks, buildPlan, SkipMap, type BlocksFile, type Book, type ReadingPlan, type SkipMapJSON } from '@reader/core';
import type { AIProfile, Cleanup, CleanupInfo, CleanupOrigin, JobEvent, SkipCleanInput, SkipCleanResult } from '@reader/shared';
import { create } from 'zustand';
import { api, API, apiFetch, ApiError, useServer, why } from '../library/api';
import { CLOUD, onUserChange } from '../auth/auth';
import { cache, type CachedCleanup } from '../library/db';
import { refreshDoc } from '../library/library';
import { chooseCleanup, isSample, useSession } from './session';
import { toast, toastError, useReader } from './reader';
import { getSettings, useSettings } from './settings';

/* ------------------------------------------------------------ store */
export interface RunState {
  running: boolean;
  label: string;
  done: number;
  total: number;
  msg: string;
  usage: { input_tokens: number; output_tokens: number; cost_usd: number; calls: number } | null;
  log: string[];
  error: string | null;
}

export type StatusFilter = 'pending' | 'accepted' | 'rejected' | 'all';
export type SaveState = 'saved' | 'saving' | 'unsaved' | 'readonly';

interface CleanState {
  /** The loaded clean-up (null = none). */
  cleanup: CleanupInfo | null;
  map: SkipMap | null;
  plan: ReadingPlan | null;
  /** Bumped on every skip-map change (components re-render on it). */
  rev: number;
  save: SaveState;
  run: RunState;
  /** AI profiles the server offers (with readiness). */
  profiles: AIProfile[];
  profilesStatus: string;
  selected: string | null;
  filter: { status: StatusFilter; category: string };
}

const IDLE: RunState = { running: false, label: '', done: 0, total: 0, msg: '', usage: null, log: [], error: null };

export const useClean = create<CleanState>(() => ({
  cleanup: null, map: null, plan: null, rev: 0, save: 'saved', run: IDLE, profiles: [], profilesStatus: '',
  selected: null, filter: { status: 'pending', category: '' },
}));

/** The reading plan for the current book (null = read everything as printed). */
export const getPlan = (): ReadingPlan | null => useClean.getState().plan;

/* ------------------------------------------------------------ profiles */
const server = () => new ServerTransport({ base: API, fetch: apiFetch });

export const profileById = (id: string) => useClean.getState().profiles.find((p) => p.id === id);

let profilesCtl: AbortController | null = null;
export async function refreshProfiles(): Promise<void> {
  profilesCtl?.abort();
  const ctl = (profilesCtl = new AbortController());
  const t = setTimeout(() => ctl.abort(), 6000);
  try {
    const list = await server().profiles(ctl.signal);
    if (ctl !== profilesCtl) return;
    const ready = list.filter((p) => p.ready).length;
    useClean.setState({ profiles: list, profilesStatus: ready ? '' : list[0]?.status || 'No AI is set up for clean-up.' });
  } catch {
    if (ctl !== profilesCtl) return;
    useClean.setState({ profiles: [], profilesStatus: 'The server can’t be reached, so AI clean-up is unavailable.' });
  } finally {
    clearTimeout(t);
  }
}

/* ------------------------------------------------------------ loading and saving */
let blocksCache: { book: Book; blocks: Promise<BlocksFile> } | null = null;

/** Blocks for the current book (built once, on demand). */
export function bookBlocks(): Promise<BlocksFile> | null {
  const { book, bookId } = useReader.getState();
  if (!book || !bookId) return null;
  if (blocksCache?.book !== book) blocksCache = { book, blocks: buildBlocks(book, bookId) };
  return blocksCache.blocks;
}

let saveTimer: ReturnType<typeof setTimeout> | undefined;
let unsubMap: (() => void) | null = null;
let loadSeq = 0;
/** Saving: one at a time, in order. */
let saving: Promise<void> = Promise.resolve();
/** Saves are failing because the server can't be reached (retrying; told the user once). */
let retrying = false;
const RETRY_MS = 10_000;

function recomputePlan() {
  const { map } = useClean.getState();
  const book = useReader.getState().book;
  const plan = map && book && getSettings().clean.apply ? buildPlan(book, map.spoken()) : null;
  useClean.setState({ plan: plan && (plan.skippedCount || plan.say.size) ? plan : null });
}

async function saveNow(map: SkipMap): Promise<void> {
  const st = useClean.getState();
  if (st.map !== map || !st.cleanup) return;
  const c = st.cleanup;
  useClean.setState({ save: 'saving' });
  const json = map.toJSON();
  try {
    const info = await api.saveCleanup(c.id, c.rev, json);
    await cache.putCleanup({ ...info, map: json });
    if (useClean.getState().map !== map) return;
    if (retrying) toast('Clean-up changes saved', 2000);
    retrying = false;
    // edits made while this save was in flight are still unsaved
    useClean.setState({ cleanup: info, save: useClean.getState().save === 'saving' ? 'saved' : 'unsaved' });
  } catch (e) {
    // kept on this device, so leaving the book or closing the page doesn't lose them
    if (e instanceof ApiError && e.offline) await cache.putCleanup({ ...c, map: json, unsent: true });
    if (useClean.getState().map !== map) return;
    if (e instanceof ApiError && e.status === 409) {
      await keepAsCopy(c, json);
      void reload();
      return;
    }
    if (e instanceof ApiError && e.offline) {
      if (!retrying) toast('Clean-up changes aren’t saved: the server can’t be reached. They’ll be saved when it’s back.', 5000);
      retrying = true;
      scheduleSave(map, RETRY_MS);
      return;
    }
    useClean.setState({ save: 'unsaved' });
    toastError(`Couldn’t save the clean-up: ${why(e)}`, 5000);
  }
}

/** Another device saved this clean-up first: keep this device's version as a new clean-up
 * (it may hold an AI run), so loading the latest loses nothing. False: it couldn't, and the
 * changes stay on this device as unsent. */
async function keepAsCopy(c: CleanupInfo, json: SkipMapJSON): Promise<boolean> {
  const name = `${c.name.slice(0, 180)} (this device)`;
  let copy: Cleanup | null = null;
  try {
    copy = await api.createCleanup(c.documentId, { name, origin: 'copy' });
    await api.saveCleanup(copy.id, copy.rev, json);
    await cache.removeCleanup(c.id);
    void refreshDoc(c.documentId);
    toastError(`This clean-up was changed on another device: loaded its latest version. Your changes are kept as “${name}”.`, 7000);
    return true;
  } catch (e) {
    await cache.putCleanup({ ...c, map: json, unsent: true });
    if (copy) void api.removeCleanup(copy.id).catch(() => {}); // empty
    toastError(`This clean-up was changed on another device, and your changes are only on this one for now: ${why(e)}`, 7000);
    return false;
  }
}

/** Send marks kept from an earlier visit. Returns the clean-up to show, or null: load the server's.
 * shortcut: they go when their clean-up is next opened; send them all on reconnect if people edit
 * one book offline and carry on from another device. */
async function sendUnsent(kept: CachedCleanup): Promise<CachedCleanup | null> {
  const json = kept.map as SkipMapJSON;
  try {
    const c = { ...(await api.saveCleanup(kept.id, kept.rev, json)), map: json };
    await cache.putCleanup(c);
    return c;
  } catch (e) {
    if (!(e instanceof ApiError && (e.status === 409 || e.status === 404))) return kept;
    // the save may have landed with only its answer lost: then there is nothing to keep apart
    const now = e.status === 409 ? await api.cleanup(kept.id).catch(() => null) : null;
    if (now && JSON.stringify(now.map) === JSON.stringify(json)) { await cache.putCleanup(now); return now; }
    return await keepAsCopy(kept, json) ? null : kept;
  }
}

function scheduleSave(map: SkipMap, ms = 600) {
  clearTimeout(saveTimer);
  useClean.setState({ save: 'unsaved' });
  saveTimer = setTimeout(() => { saving = saving.then(() => saveNow(map)); }, ms);
}

/** Save any waiting change now (before switching clean-ups). */
async function flushSave() {
  const { map, save } = useClean.getState();
  clearTimeout(saveTimer);
  if (map && save === 'unsaved') saving = saving.then(() => saveNow(map));
  await saving;
}

/** Load the session's clean-up for the open book. */
async function load(book: Book | null, docId: string | null, cleanupId: string | null) {
  const seq = ++loadSeq;
  await flushSave();
  if (seq !== loadSeq) return;
  unsubMap?.();
  unsubMap = null;
  retrying = false;
  cancelClean();
  useClean.setState({ cleanup: null, map: null, plan: null, rev: 0, save: 'saved', run: IDLE, selected: null });
  if (!book || !docId) return;
  if (!cleanupId) return;
  const kept = await cache.cleanup(cleanupId);
  if (seq !== loadSeq) return;
  let c: CachedCleanup | null = null;
  if (kept?.unsent) {
    // in line with the saves, so a second load waits for it instead of sending it again
    const sent = saving.then(() => sendUnsent(kept));
    saving = sent.then(() => {});
    c = await sent;
  }
  if (!c) {
    try {
      c = await api.cleanup(cleanupId);
      void cache.putCleanup(c);
    } catch (e) {
      c = (e instanceof ApiError && e.offline) ? await cache.cleanup(cleanupId) ?? null : null;
      if (!c) { toastError(`Couldn’t load the clean-up: ${why(e)}`, 5000); return; }
    }
  }
  if (seq !== loadSeq || useReader.getState().book !== book) return;
  const map = new SkipMap(book, docId);
  map.prefs = { categories: getSettings().clean.categories, instructions: getSettings().clean.instructions };
  if (c.map) {
    try {
      const r = map.load(c.map as SkipMapJSON);
      if (r.lost) toast(`${r.lost} clean-up mark${r.lost === 1 ? '' : 's'} no longer match the text`, 3500);
    } catch (e) { console.warn('could not load the clean-up', e); }
  }
  const offline = !useServer.getState().online;
  unsubMap = map.onChange(() => {
    useClean.setState({ rev: useClean.getState().rev + 1 });
    recomputePlan();
    if (useClean.getState().save !== 'readonly') scheduleSave(map);
  });
  const { map: _m, unsent, ...info } = c;
  useClean.setState({ cleanup: info, map, rev: 1, save: offline ? 'readonly' : unsent ? 'unsaved' : 'saved' });
  recomputePlan();
}

async function reload() {
  const { book, bookId } = useReader.getState();
  const cid = useClean.getState().cleanup?.id ?? null;
  unsubMap?.(); unsubMap = null;
  useClean.setState({ map: null });
  await load(book, bookId, cid);
}

/** A new clean-up for the open document, loaded. Returns its map once loaded. */
async function createAndLoad(name: string, origin: CleanupOrigin): Promise<SkipMap | null> {
  const docId = useSession.getState().docId;
  if (!docId || isSample()) { toast('Add a book to your library to keep clean-ups.', 3500); return null; }
  try {
    const c = await api.createCleanup(docId, { name, origin });
    await refreshDoc(docId);
    chooseCleanup(c.id);
    // the session change starts the load; wait for it
    for (let i = 0; i < 100; i++) {
      const s = useClean.getState();
      if (s.cleanup?.id === c.id && s.map) return s.map;
      await new Promise((r) => setTimeout(r, 50));
    }
    return null;
  } catch (e) {
    if (e instanceof ApiError && e.offline) toast('Making a clean-up needs the server, which can’t be reached.', 5000);
    else toastError(`Couldn’t make a clean-up: ${why(e)}`, 5000);
    return null;
  }
}

/* ------------------------------------------------------------ runs */
let runCtl: AbortController | null = null;

export function cancelClean() {
  runCtl?.abort();
  runCtl = null;
}

function knownMarks(map: SkipMap): SkipCleanInput['known'] {
  return map.list().filter((m) => m.status !== 'orphan').map((m) => ({ w0: m.w0, w1: m.w1, category: m.category, reason: m.reason, source: m.source }));
}

export async function costEstimate(profileId: string): Promise<CostEstimate | null> {
  const p = profileById(profileId);
  const blocks = bookBlocks();
  if (!p || !blocks) return null;
  const s = getSettings().clean;
  return estimateCost(Doc.fromJSON(await blocks), { categories: s.categories, instructions: s.instructions }, p);
}

const shortDate = () => new Date().toLocaleDateString(undefined, { day: 'numeric', month: 'short' });

/** Run the free rules (here) or the chosen AI profile (a server job), into a new clean-up or the loaded one. */
export async function runClean(o: { rulesOnly?: boolean; quiet?: boolean; into?: 'new' | 'current' } = {}): Promise<boolean> {
  const blocksP = bookBlocks();
  if (!blocksP) return false;
  if (useClean.getState().run.running) { toast('A clean-up is already running'); return false; }
  const s = getSettings().clean;
  const profile = o.rulesOnly || !s.profile ? null : profileById(s.profile);
  if (!o.rulesOnly && s.profile && !profile) { toast('That AI isn’t available right now', 3000); return false; }
  if (profile && profile.ready === false) { toast(`${profile.label} isn’t available right now`, 4000); return false; }
  const reviewer = !o.rulesOnly && s.reviewer ? profileById(s.reviewer) : undefined;
  const label = profile ? profile.label : 'Rules';
  const into = o.into ?? (useClean.getState().map ? 'current' : 'new');

  const map = into === 'current' && useClean.getState().map
    ? useClean.getState().map!
    : await createAndLoad(profile ? `${profile.label} · ${shortDate()}` : 'Rules', profile ? 'ai' : 'rules');
  if (!map) return false;
  if (useClean.getState().save === 'readonly') { toast('This clean-up is read-only while the server can’t be reached.', 4000); return false; }

  const ctl = (runCtl = new AbortController());
  const runId = 'run_' + Date.now().toString(36);
  const set = (patch: Partial<RunState>) => { if (runCtl === ctl) useClean.setState({ run: { ...useClean.getState().run, ...patch } }); };
  useClean.setState({ run: { ...IDLE, running: true, label, msg: 'Preparing the book…' } });
  map.prefs = { categories: s.categories, instructions: s.instructions };
  const prefs = { categories: s.categories, instructions: s.instructions };
  try {
    const blocks = await blocksP;
    let marks: SkipCleanResult['marks'];
    if (!profile) {
      const doc = Doc.fromJSON(blocks as never);
      marks = rules.run(doc, prefs).map((p) => p.toJSON(doc));
    } else {
      const input: SkipCleanInput = {
        doc: blocks as unknown as SkipCleanInput['doc'], prefs, profile: profile.id, reviewer: reviewer?.id, useRules: true, known: knownMarks(map),
      };
      const onEvent = (e: JobEvent) => {
        if (useClean.getState().map !== map) return;
        if (e.type === 'proposals' && Array.isArray(e.marks)) map.addProposals(e.marks as never, runId);
        else if (e.type === 'progress') { const done = Number(e.done) || 0, total = Number(e.total) || 0; set({ done, total, msg: total > 1 && done < total ? `Working on part ${done + 1} of ${total}…` : 'Working…' }); }
        else if (e.type === 'usage') set({ usage: e as unknown as RunState['usage'] });
        else if (e.type === 'log') set({ log: [...useClean.getState().run.log.slice(-40), String(e.msg)] });
        else if (e.type === 'state' && e.state === 'queued') set({ msg: 'Waiting for the server…' });
      };
      marks = (await server().runTask<SkipCleanResult>('skip-clean', input, { onEvent, signal: ctl.signal })).marks;
    }
    if (useClean.getState().map !== map) return false;
    map.finishRun(runId, marks as never);
    const c = map.counts();
    set({ running: false, msg: `Done: ${marks.length} marks${c.pending ? `, ${c.pending} to review` : ''}.` });
    if (!o.quiet) toast(`${label}: ${c.pending} mark${c.pending === 1 ? '' : 's'} to review`, 2500);
    return true;
  } catch (e) {
    if (ctl.signal.aborted) { set({ running: false, msg: 'Cancelled.' }); return false; }
    const msg = why(e, 'The AI couldn’t finish. Try again in a moment.');
    set({ running: false, error: msg, msg: '' });
    if (!o.quiet) toastError(`The clean-up didn’t finish: ${msg}`, 6000);
    return false;
  } finally {
    if (runCtl === ctl) runCtl = null;
  }
}

/* ------------------------------------------------------------ review actions */
export function visibleMarks() {
  const { map, filter } = useClean.getState();
  if (!map) return [];
  return map.list().filter((m) => m.status !== 'orphan' && (filter.status === 'all' || m.status === filter.status) &&
    (!filter.category || m.category === filter.category));
}

export function decide(ids: string[], status: 'accepted' | 'rejected' | 'pending') {
  const map = useClean.getState().map;
  if (!map || !ids.length) return 0;
  return map.setStatus(ids, status);
}

export function undoClean() {
  const u = useClean.getState().map?.undo();
  if (!u) toast('Nothing to undo', 1000);
}

export function selectMark(id: string | null) { useClean.setState({ selected: id }); }

/** Marks and blocks as files (the prototype's export formats, usable with the eval CLI). */
export async function exportFiles(kind: 'skipmap' | 'blocks') {
  const { map } = useClean.getState();
  const book = useReader.getState().book;
  if (!book || (kind === 'skipmap' && !map)) return;
  const data = kind === 'skipmap' ? map!.toJSON() : await bookBlocks();
  const blob = new Blob([JSON.stringify(data, null, 1)], { type: 'application/json' });
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob);
  a.download = `${(book.title || 'book').replace(/[^\w\- ]+/g, '').slice(0, 60) || 'book'}.${kind}.json`;
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 5000);
}

/** Load marks from a file into the loaded clean-up (or a new one). */
export async function importSkipMap(file: File) {
  const map = useClean.getState().map ?? await createAndLoad(file.name.replace(/\.(skipmap\.)?json$/i, '') || 'Imported', 'manual');
  if (!map) return;
  try {
    const r = map.load(JSON.parse(await file.text()));
    toast(`Opened ${r.total} marks${r.moved ? `, ${r.moved} moved to match the text` : ''}${r.lost ? `, ${r.lost} not found` : ''}`, 3000);
    scheduleSave(map, 0);
    useClean.setState({ rev: useClean.getState().rev + 1 });
    recomputePlan();
  } catch (e) {
    toastError(`Couldn’t open that file: ${why(e, 'It isn’t a clean-up saved from Reader.')}`, 4000);
  }
}

/* ------------------------------------------------------------ marks from the user's own AI chat */
let docCache: { blocks: BlocksFile; doc: Doc } | null = null;

async function bookDoc(): Promise<Doc | null> {
  const blocks = await bookBlocks();
  if (!blocks) return null;
  if (docCache?.blocks !== blocks) docCache = { blocks, doc: Doc.fromJSON(blocks as never) };
  return docCache.doc;
}

/** What a pasted chat reply would add (nothing changes). */
export async function previewChatReply(text: string): Promise<ChatImport | null> {
  const doc = await bookDoc();
  return doc ? importChatReply(doc, text) : null;
}

/** Add a chat reply's marks, as pending marks to review, into a new clean-up or the loaded one. */
export async function importChatMarks(text: string, o: { into: 'new' | 'current'; name?: string }): Promise<ChatImport | null> {
  const preview = await previewChatReply(text);
  if (!preview) return null;
  if (!preview.proposals.length) { toast('Nothing in that reply could be placed in this book.', 4000); return preview; }
  const map = o.into === 'current' && useClean.getState().map
    ? useClean.getState().map!
    : await createAndLoad(o.name?.trim() || `AI chat · ${shortDate()}`, 'ai');
  if (!map) return null;
  if (useClean.getState().save === 'readonly') { toast('This clean-up is read-only while the server can’t be reached.', 4000); return null; }
  const doc = await bookDoc();
  const added = map.addProposals(preview.proposals.map((p) => p.toJSON(doc ?? undefined)) as never, null);
  useClean.setState({ filter: { status: 'pending', category: '' } });
  toast(`Imported ${added} mark${added === 1 ? '' : 's'} to review${preview.unplaced.length ? ` · ${preview.unplaced.length} couldn’t be placed` : ''}`, 3500);
  return preview;
}

/* ------------------------------------------------------------ install */
let installed = false;
export function installClean() {
  if (installed) return;
  installed = true;
  let lastBook: Book | null = null, lastDoc: string | null = null, lastCleanup: string | null = null, lastDocInfo: unknown = null;
  const check = () => {
    const { book } = useReader.getState();
    const { docId, cleanupId, doc } = useSession.getState();
    if (book === lastBook && docId === lastDoc && cleanupId === lastCleanup && doc === lastDocInfo) return;
    const changed = book !== lastBook || docId !== lastDoc || cleanupId !== lastCleanup;
    const firstDoc = doc !== lastDocInfo && !lastDocInfo;
    lastBook = book; lastDoc = docId; lastCleanup = cleanupId; lastDocInfo = doc;
    // the blocks hold their book (words, zip, pages): don't keep the last one alive
    if (blocksCache && blocksCache.book !== book) { blocksCache = null; docCache = null; }
    if (changed || firstDoc) {
      if (!book || !docId || useReader.getState().bookId !== docId) { void load(null, null, null); return; }
      void load(book, docId, cleanupId);
    }
  };
  useReader.subscribe(check);
  useSession.subscribe(check);
  useSettings.subscribe((s, p) => { if (s.settings.clean.apply !== p.settings.clean.apply) recomputePlan(); });
  window.addEventListener('pagehide', () => {
    const { map, cleanup, save } = useClean.getState();
    if (!map || !cleanup || save !== 'unsaved') return;
    clearTimeout(saveTimer);
    const body = JSON.stringify(map.toJSON());
    // a keepalive request outlives the page but may carry only 64 KB; bigger saves are best effort
    if (new TextEncoder().encode(body).length < 60_000) api.saveCleanupBeacon(cleanup.id, cleanup.rev, body);
    else void flushSave();
  });
  // hidden (tab switched, phone locked) is the last moment a normal save surely runs: phones often never send pagehide
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'hidden' && useClean.getState().save === 'unsaved') void flushSave();
  });
  check();
  // the cloud build asks once signed in, and again for each account (what it may use can differ)
  if (CLOUD) onUserChange((id) => { if (id) void refreshProfiles(); });
  else void refreshProfiles();
}
