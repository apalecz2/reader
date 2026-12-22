/* What's being read is the book, its clean-up and its recording together, so the top bar shows them as a
 * chain after the title: a solid link to each part in use, a dashed one where there's none. */
import type { RecordingInfo } from '@reader/shared';
import { kokoroVoiceLabel } from '@reader/voice';
import { Icon } from '../panels/icons';
import { useClean } from '../state/clean';
import { chooseCleanup, chooseRecording, isSample, useSession } from '../state/session';
import { useSettings } from '../state/settings';
import { Select } from './Select';
import { showPanel } from './workspace';

/** A library book is open (the sample can't keep clean-ups or recordings). */
export const useHasSession = () => useSession((s) => !!s.docId && !!s.doc && !isSample());

const Link = ({ on }: { on: boolean }) => <i className={'chain-link' + (on ? ' on' : '')} aria-hidden="true" />;

const recLabel = (r: RecordingInfo) =>
  `${kokoroVoiceLabel(r.voice)} ×${r.ks.toFixed(2)}${r.segments ? ` · ${Math.min(100, Math.round((r.stored / r.segments) * 100))}%` : ''}`;

export function SessionPickers() {
  const doc = useSession((s) => s.doc);
  const cleanupId = useSession((s) => s.cleanupId);
  const recordingId = useSession((s) => s.recordingId);
  const save = useClean((s) => s.save);
  const applied = useSettings((s) => s.settings.clean.apply);
  if (!useHasSession() || !doc) return null;
  const recs = (c: string | null) => doc.recordings.filter((r) => r.cleanupId === c)
    .map((r) => <option key={r.id} value={r.id}>{recLabel(r)}</option>);
  // the other clean-ups' recordings are listed too: choosing one brings its clean-up with it
  const others = [{ id: null, name: '' }, ...doc.cleanups].filter((c) => c.id !== cleanupId);
  const cleanTitle = !cleanupId ? 'No clean-up in use: the book is read as printed'
    : applied ? 'The clean-up this book is read with' : 'This clean-up’s changes are turned off: the book is read as printed';
  return (
    <div className="session-pickers" role="group" aria-label="Read with">
      {/* a recording made without a clean-up still hangs off the book */}
      <Link on={cleanupId ? applied : !!recordingId} />
      {doc.cleanups.length ? (
        <Select icon="clean" className={cleanupId ? '' : 'unset'} title={cleanTitle} aria-label="Clean-up" value={cleanupId ?? ''} onChange={(e) => {
          if (e.target.value === '+') showPanel('review');
          else chooseCleanup(e.target.value || null);
        }}>
          <option value="">No clean-up</option>
          {doc.cleanups.map((c) => <option key={c.id} value={c.id}>{c.name}{c.id === cleanupId && save === 'unsaved' ? ' •' : ''}</option>)}
          <option value="+">New clean-up…</option>
        </Select>
      ) : (
        <button className="btn unset" title="Make a clean-up of this book and read with it" onClick={() => showPanel('review')}><Icon name="clean" /><span>Add clean-up</span></button>
      )}
      <Link on={!!recordingId} />
      {doc.recordings.length ? (
        <Select icon="record" className={recordingId ? '' : 'unset'} title={recordingId ? 'The recording this book is listened from' : 'No recording in use'} aria-label="Recording" value={recordingId ?? ''} onChange={(e) => {
          // the view offers a new recording only while none is loaded
          if (e.target.value === '+') { chooseRecording(null); showPanel('speech'); }
          else chooseRecording(e.target.value || null);
        }}>
          <option value="">No recording</option>
          {recs(cleanupId)}
          {others.map((c) => <optgroup key={c.id ?? ''} label={c.id ? `With “${c.name}”` : 'Without a clean-up'}>{recs(c.id)}</optgroup>)}
          <option value="+">New recording…</option>
        </Select>
      ) : (
        <button className="btn unset" title="Record this book in a natural voice and listen from it" onClick={() => showPanel('speech')}><Icon name="record" /><span>Add recording</span></button>
      )}
    </div>
  );
}
