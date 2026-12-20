/* The reading session: the one document the workspace holds, and which of its clean-ups and
 * recordings are loaded. Neither is required. A recording belongs to one clean-up (or to
 * none), so choosing a recording chooses its clean-up, and changing the clean-up drops a
 * recording that isn't its own.
 *
 * The choice lives in the URL (/read/<doc>?c=…&r=…) and is remembered on the server as the
 * document's default for next time. The clean-up and saved-speech modules follow this store. */
import type { DocumentInfo, RecordingInfo } from '@reader/shared';
import { create } from 'zustand';
import { navigate, readRoute, useRoute, type Route } from '../app/route';
import { useAuth } from '../auth/auth';
import { api } from '../library/api';
import { docById, refreshLibrary, updateDoc, useLibrary } from '../library/library';
import { closeDocument, openDocument, SAMPLE_ID } from '../library/open';
import { useReader } from './reader';

export interface SessionState {
  docId: string | null;
  /** The open document as the library lists it (null for the sample, or before it loads). */
  doc: DocumentInfo | null;
  cleanupId: string | null;
  recordingId: string | null;
}

export const useSession = create<SessionState>(() => ({ docId: null, doc: null, cleanupId: null, recordingId: null }));

export const isSample = () => useSession.getState().docId === SAMPLE_ID;

/** The loaded recording's details. */
export const currentRecording = (): RecordingInfo | undefined => {
  const { doc, recordingId } = useSession.getState();
  return recordingId ? doc?.recordings.find((r) => r.id === recordingId) : undefined;
};

/** Make a choice consistent with the document: unknown ids drop, a recording sets its clean-up. */
function resolve(doc: DocumentInfo | null, cleanupId: string | null | undefined, recordingId: string | null | undefined) {
  if (!doc) return { cleanupId: null, recordingId: null };
  let c = cleanupId === undefined ? doc.lastCleanupId : cleanupId;
  let r = recordingId === undefined ? (cleanupId === undefined ? doc.lastRecordingId : null) : recordingId;
  if (c && !doc.cleanups.some((x) => x.id === c)) c = null;
  const rec = r ? doc.recordings.find((x) => x.id === r) : undefined;
  if (!rec) r = null;
  else if (recordingId !== undefined) c = rec.cleanupId;  // chose a recording: its clean-up comes with it
  else if (rec.cleanupId !== c) r = null;                 // the clean-up moved on: not this recording
  return { cleanupId: c, recordingId: r };
}

function remember(docId: string, cleanupId: string | null, recordingId: string | null) {
  const d = docById(docId);
  if (!d || docId === SAMPLE_ID || (d.lastCleanupId === cleanupId && d.lastRecordingId === recordingId)) return;
  void api.patchDocument(docId, { lastCleanupId: cleanupId, lastRecordingId: recordingId, lastOpened: Date.now() })
    .then(updateDoc).catch(() => { /* offline: remembered next time */ });
}

function apply(docId: string, cleanupId: string | null | undefined, recordingId: string | null | undefined) {
  const doc = docById(docId) ?? null;
  const pick = resolve(doc, cleanupId, recordingId);
  useSession.setState({ docId, doc, ...pick });
  const r = useRoute.getState().route;
  if (r.page === 'read' && r.docId === docId && (r.cleanupId !== pick.cleanupId || r.recordingId !== pick.recordingId)) {
    navigate(readRoute(docId, pick.cleanupId, pick.recordingId), true);
  }
  remember(docId, pick.cleanupId, pick.recordingId);
}

/** Load a clean-up (null = none). Keeps the recording only if it is that clean-up's. */
export function chooseCleanup(cleanupId: string | null) {
  const { docId, recordingId } = useSession.getState();
  if (!docId) return;
  const rec = currentRecording();
  apply(docId, cleanupId, rec && rec.cleanupId === cleanupId ? recordingId : null);
}

/** Load a recording (null = none); its clean-up comes with it. */
export function chooseRecording(recordingId: string | null) {
  const { docId, cleanupId } = useSession.getState();
  if (!docId) return;
  if (!recordingId) apply(docId, cleanupId, null);
  else apply(docId, undefined, recordingId);
}

/** The document changed on the server (a clean-up or recording added): keep the choice valid. */
function docChanged() {
  const { docId, cleanupId, recordingId, doc } = useSession.getState();
  if (!docId || docId === SAMPLE_ID) return;
  const next = docById(docId) ?? null;
  if (next === doc) return;
  const pick = resolve(next, cleanupId, recordingId);
  useSession.setState({ doc: next, ...pick });
}

let opening: Promise<void> = Promise.resolve();

/** Follow the route: open its document and apply its choices; leave the document on the library page. */
async function follow(route: Route) {
  if (route.page !== 'read') {
    if (useSession.getState().docId) closeDocument();
    useSession.setState({ docId: null, doc: null, cleanupId: null, recordingId: null });
    return;
  }
  const { docId } = route;
  if (docId === SAMPLE_ID) {
    useSession.setState({ docId, doc: null, cleanupId: null, recordingId: null });
    await openDocument(docId);
    return;
  }
  if (!useLibrary.getState().docs) await refreshLibrary();
  if (useReader.getState().bookId !== docId || !useReader.getState().book) {
    // a different document: clear the choice first so nothing loads against the old book
    useSession.setState({ docId: null, doc: null, cleanupId: null, recordingId: null });
    if (!(await openDocument(docId))) { navigate({ page: 'library' }, true); return; }
  }
  apply(docId, route.cleanupId, route.recordingId);
}

let installed = false;
export function installSession() {
  if (installed) return;
  installed = true;
  // the cloud build: nothing to open until signed in (the session is restored after start), then the
  // route is followed for whoever signed in; self-hosted ('off') never waits
  const ready = () => { const a = useAuth.getState().status; return a === 'off' || a === 'signedIn'; };
  const run = (r: Route) => { if (ready()) opening = opening.then(() => follow(r)).catch((e) => console.error(e)); };
  useRoute.subscribe((s, p) => { if (s.route !== p.route) run(s.route); });
  useAuth.subscribe((s, p) => { if (s.userId !== p.userId) run(useRoute.getState().route); });
  useLibrary.subscribe((s, p) => { if (s.docs !== p.docs) docChanged(); });
  run(useRoute.getState().route);
}
