/* Clean-up: the current book's skip map, the reading plan made from it, and AI runs.
 *
 * - A book's skip map lives in IndexedDB by book id and autosaves; marks re-anchor if
 *   the parser changes.
 * - The free rules pass runs the first time a book is opened.
 * - "AI clean" runs the skip-clean task with the chosen profile: in this browser with
 *   the user's own key (direct), or as a job on the reader server (server profiles,
 *   including claude -p). Proposals stream in as pending marks to review.
 * - Reading uses only accepted marks (the reading plan), when "apply" is on. */
import {
  DIRECT_PROFILES, DirectTransport, Doc, estimateCost, ServerTransport, type AITransport, type CostEstimate,
} from '@reader/ai';
import { buildBlocks, buildPlan, SkipMap, type BlocksFile, type Book, type ReadingPlan } from '@reader/core';
import type { AIProfile, JobEvent, SkipCleanInput, SkipCleanResult } from '@reader/shared';
import { create } from 'zustand';
import { library } from '../library/db';
import { toast, useReader } from './reader';
import { getSettings, useSettings } from './settings';

/* ------------------------------------------------------------ secrets (BYOK keys, server token) */
const SECRETS_KEY = 'reader:ai-secrets';
export interface Secrets { keys: Record<string, string>; serverToken: string }

export function getSecrets(): Secrets {
  try {
    const s = JSON.parse(localStorage.getItem(SECRETS_KEY) || '{}');
    return { keys: s.keys && typeof s.keys === 'object' ? s.keys : {}, serverToken: typeof s.serverToken === 'string' ? s.serverToken : '' };
  } catch { return { keys: {}, serverToken: '' }; }
}

export function setSecrets(patch: Partial<Secrets>) {
  const next = { ...getSecrets(), ...patch };
  try { localStorage.setItem(SECRETS_KEY, JSON.stringify(next)); } catch { /* storage unavailable */ }
  useClean.setState({ secretsRev: useClean.getState().secretsRev + 1 });
  void refreshServerProfiles();
}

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

interface CleanState {
  bookId: string | null;
  map: SkipMap | null;
  plan: ReadingPlan | null;
  /** Bumped on every skip-map change (components re-render on it). */
  rev: number;
  run: RunState;
  serverProfiles: AIProfile[];
  serverStatus: string;
  secretsRev: number;
  selected: string | null;
  filter: { status: StatusFilter; category: string };
}

const IDLE: RunState = { running: false, label: '', done: 0, total: 0, msg: '', usage: null, log: [], error: null };

export const useClean = create<CleanState>(() => ({
  bookId: null, map: null, plan: null, rev: 0, run: IDLE, serverProfiles: [], serverStatus: '', secretsRev: 0,
  selected: null, filter: { status: 'pending', category: '' },
}));

/** The reading plan for the current book (null = read everything as printed). */
export const getPlan = (): ReadingPlan | null => useClean.getState().plan;

/* ------------------------------------------------------------ profiles */
export function directProfiles(): AIProfile[] {
  const { keys } = getSecrets();
  return DIRECT_PROFILES.map((p) => ({
    ...p, ready: !p.keyRef || !!keys[p.keyRef], status: !p.keyRef || keys[p.keyRef] ? 'ready' : `add your ${p.keyRef} key in Settings → AI`,
  }));
}

export function allProfiles(): AIProfile[] { return [...directProfiles(), ...useClean.getState().serverProfiles]; }
export const profileById = (id: string) => allProfiles().find((p) => p.id === id);

function server(): ServerTransport {
  return new ServerTransport({ base: getSettings().clean.serverUrl, token: getSecrets().serverToken || undefined });
}

let profilesCtl: AbortController | null = null;
export async function refreshServerProfiles(): Promise<void> {
  profilesCtl?.abort();
  const ctl = (profilesCtl = new AbortController());
  const url = getSettings().clean.serverUrl;
  if (!url) { useClean.setState({ serverProfiles: [], serverStatus: 'No server set.' }); return; }
  try {
    const t = setTimeout(() => ctl.abort(), 4000);
    const list = await server().profiles(ctl.signal);
    clearTimeout(t);
    if (ctl !== profilesCtl) return;
    useClean.setState({ serverProfiles: list, serverStatus: `Connected: ${list.filter((p) => p.ready).length} of ${list.length} server profiles ready.` });
  } catch (e) {
    if (ctl !== profilesCtl) return;
    const msg = (e as { status?: number }).status === 401 ? 'The server needs its owner token.' : 'No reader server reachable.';
    useClean.setState({ serverProfiles: [], serverStatus: msg });
  }
}

/* ------------------------------------------------------------ book lifecycle */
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

function recomputePlan() {
  const { map } = useClean.getState();
  const book = useReader.getState().book;
  const apply = getSettings().clean.apply;
  const plan = map && book && apply ? buildPlan(book, map.spoken()) : null;
  useClean.setState({ plan: plan && (plan.skippedCount || plan.say.size) ? plan : null });
}

async function loadForBook(book: Book | null, bookId: string | null) {
  unsubMap?.();
  unsubMap = null;
  clearTimeout(saveTimer);
  cancelClean();
  useClean.setState({ bookId, map: null, plan: null, rev: 0, run: IDLE, selected: null });
  if (!book || !bookId) return;
  const map = new SkipMap(book, bookId);
  map.prefs = { categories: getSettings().clean.categories, instructions: getSettings().clean.instructions };
  let stored = null;
  try { stored = await library.getSkipMap(bookId); } catch (e) { console.warn('skip map unavailable', e); }
  if (useReader.getState().book !== book) return;
  if (stored) {
    try {
      const r = map.load(stored);
      if (r.lost) toast(`${r.lost} clean-up mark${r.lost === 1 ? '' : 's'} no longer match the text`, 3500);
    } catch (e) { console.warn('could not load skip map', e); }
  }
  unsubMap = map.onChange(() => {
    useClean.setState({ rev: useClean.getState().rev + 1 });
    recomputePlan();
    clearTimeout(saveTimer);
    saveTimer = setTimeout(() => { void library.putSkipMap(bookId, map.toJSON()).catch((e) => console.warn('could not save skip map', e)); }, 400);
  });
  useClean.setState({ map, rev: 1 });
  recomputePlan();
  // the free rules pass, once per book
  if (!stored && getSettings().clean.autoRules && bookId !== 'sample') void runClean({ rulesOnly: true, quiet: true });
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

export async function runClean(o: { rulesOnly?: boolean; quiet?: boolean } = {}): Promise<boolean> {
  const { map } = useClean.getState();
  const blocksP = bookBlocks();
  if (!map || !blocksP) return false;
  if (useClean.getState().run.running) { toast('A clean-up run is already going'); return false; }
  const s = getSettings().clean;
  const profile = o.rulesOnly || !s.profile ? null : profileById(s.profile);
  if (!o.rulesOnly && s.profile && !profile) { toast('That AI profile is not available (Settings → AI)', 3000); return false; }
  if (profile && profile.ready === false) { toast(`${profile.label}: ${profile.status}`, 3500); return false; }
  const reviewer = !o.rulesOnly && s.reviewer ? profileById(s.reviewer) : undefined;
  const ctl = (runCtl = new AbortController());
  const label = profile ? profile.label : 'Rules';
  const runId = 'run_' + Date.now().toString(36);
  const bookId = useClean.getState().bookId;
  const set = (patch: Partial<RunState>) => { if (runCtl === ctl) useClean.setState({ run: { ...useClean.getState().run, ...patch } }); };
  useClean.setState({ run: { ...IDLE, running: true, label, msg: 'Preparing the book…' } });
  map.prefs = { categories: s.categories, instructions: s.instructions };
  try {
    const blocks = await blocksP;
    const input: SkipCleanInput = {
      doc: blocks as unknown as SkipCleanInput['doc'], prefs: { categories: s.categories, instructions: s.instructions },
      profile: profile?.id, reviewer: reviewer?.id, useRules: true, known: knownMarks(map),
    };
    const viaServer = profile?.transport === 'server' || reviewer?.transport === 'server';
    if (viaServer && profile && reviewer && profile.transport !== reviewer.transport) {
      throw new Error('The AI profile and the reviewer must both run in this browser, or both on the server.');
    }
    const transport: AITransport = viaServer ? server()
      : new DirectTransport({ keys: getSecrets().keys, browser: true, profile: (id) => directProfiles().find((p) => p.id === id) });
    const onEvent = (e: JobEvent) => {
      if (useClean.getState().bookId !== bookId) return;
      if (e.type === 'proposals' && Array.isArray(e.marks)) map.addProposals(e.marks as never, runId);
      else if (e.type === 'progress') set({ done: Number(e.done) || 0, total: Number(e.total) || 0, msg: String(e.msg ?? '') });
      else if (e.type === 'usage') set({ usage: e as unknown as RunState['usage'] });
      else if (e.type === 'log') set({ log: [...useClean.getState().run.log.slice(-40), String(e.msg)], msg: String(e.msg) });
      else if (e.type === 'state' && e.state === 'queued') set({ msg: 'Waiting for the server…' });
    };
    const res = await transport.runTask<SkipCleanResult>('skip-clean', input, { onEvent, signal: ctl.signal });
    if (useClean.getState().bookId !== bookId) return false;
    map.finishRun(runId, res.marks as never);
    const c = map.counts();
    set({ running: false, msg: `Done: ${res.marks.length} marks${c.pending ? `, ${c.pending} to review` : ''}.` });
    if (!o.quiet) toast(`${label}: ${c.pending} mark${c.pending === 1 ? '' : 's'} to review`, 2500);
    return true;
  } catch (e) {
    if (ctl.signal.aborted) { set({ running: false, msg: 'Cancelled.' }); return false; }
    console.error(e);
    const msg = (e as Error).message || String(e);
    set({ running: false, error: msg, msg: '' });
    if (!o.quiet) toast(`Clean-up failed: ${msg}`, 6000);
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

/** Skip map and blocks as files (the prototype's export formats, usable with the eval CLI). */
export async function exportFiles(kind: 'skipmap' | 'blocks') {
  const { map } = useClean.getState();
  const book = useReader.getState().book;
  if (!map || !book) return;
  const data = kind === 'skipmap' ? map.toJSON() : await bookBlocks();
  const blob = new Blob([JSON.stringify(data, null, 1)], { type: 'application/json' });
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob);
  a.download = `${(book.title || 'book').replace(/[^\w\- ]+/g, '').slice(0, 60) || 'book'}.${kind}.json`;
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 5000);
}

export async function importSkipMap(file: File) {
  const map = useClean.getState().map;
  if (!map) return;
  try {
    const r = map.load(JSON.parse(await file.text()));
    toast(`Loaded ${r.total} marks${r.moved ? `, ${r.moved} re-anchored` : ''}${r.lost ? `, ${r.lost} not found` : ''}`, 3000);
  } catch (e) {
    toast('Could not load: ' + (e as Error).message, 4000);
  }
}

/* ------------------------------------------------------------ install */
let installed = false;
export function installClean() {
  if (installed) return;
  installed = true;
  useReader.subscribe((s, p) => { if (s.book !== p.book || s.bookId !== p.bookId) void loadForBook(s.book, s.bookId); });
  useSettings.subscribe((s, p) => {
    if (s.settings.clean.apply !== p.settings.clean.apply) recomputePlan();
    if (s.settings.clean.serverUrl !== p.settings.clean.serverUrl) void refreshServerProfiles();
  });
  const { book, bookId } = useReader.getState();
  if (book) void loadForBook(book, bookId);
  void refreshServerProfiles();
}
