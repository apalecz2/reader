/* Playback controls: the timeline, transport, speed and pace readout, apart from the Focal Reader
 * and the Original page. Shown either as the bar pinned under the workspace (the default, no tab
 * header) or as the Controls panel, a page that splits under any other; never both at once. */
import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import type { IDockviewPanelProps } from 'dockview-react';
import { avgMultiplier, chapterPosFor, chapterStarts, fmtTime } from '@reader/core';
import type { PaceInfo } from '@reader/voice';
import * as player from '../player/player';
import { useReader } from '../state/reader';
import { useSettings } from '../state/settings';
import { Icon } from './icons';
import { openControlsPanel, setControlsBar } from '../app/workspace';
import { useVoiceStatus } from '../voice/voiceStatus';
import { OptionsPopover } from '../app/settingsUi';
import { PacingOptions } from './readerOptions';

function Progress() {
  const book = useReader((s) => s.book);
  const tocSorted = useReader((s) => s.tocSorted);
  const ref = useRef<HTMLInputElement>(null);
  const n = book ? book.words.length : 1;
  useEffect(() => {
    const el = ref.current!;
    const set = () => {
      const { index } = useReader.getState();
      el.value = String(index);
      el.style.setProperty('--fill', (n > 1 ? (index / (n - 1)) * 100 : 0) + '%');
    };
    set();
    return useReader.subscribe((s, p) => { if (s.index !== p.index) set(); });
  }, [n]);
  // the chapter under the pointer, while over the timeline or dragging it
  const [tip, setTip] = useState<{ left: number; bottom: number; text: string } | null>(null);
  const point = (e: React.PointerEvent<HTMLInputElement>) => {
    if (!book) return;
    const r = e.currentTarget.getBoundingClientRect();
    const at = Math.max(0, Math.min(1, (e.clientX - r.left - 8) / Math.max(1, r.width - 16))); // the thumb's centre stops 8px from each end
    const label = tocSorted[chapterPosFor(tocSorted, Math.round(at * (n - 1)))]?.entry.label;
    setTip({ left: Math.max(90, Math.min(window.innerWidth - 90, e.clientX)), bottom: window.innerHeight - r.top + 4, text: `${label ? label + ' · ' : ''}${Math.round(at * 100)}%` });
  };
  const ticks = book ? book.toc.filter((e) => e.depth === 0 && e.wordIndex > 0) : [];
  return (
    <div className="progress-wrap">
      <div className="ticks">
        {ticks.length <= 150 && ticks.map((e, i) => <i key={i} style={{ left: (e.wordIndex / Math.max(1, n - 1)) * 100 + '%' }} />)}
      </div>
      <input ref={ref} type="range" className="progress" min={0} max={Math.max(0, n - 1)} step={1} defaultValue={0}
        aria-label="Position in book" disabled={!book}
        onInput={(e) => player.go(+(e.target as HTMLInputElement).value)}
        onChange={(e) => e.target.blur()}
        onPointerMove={point} onPointerDown={point} onPointerLeave={() => setTip(null)} onPointerUp={(e) => { if (e.pointerType !== 'mouse') setTip(null); }} onPointerCancel={() => setTip(null)} />
      {tip && createPortal(<div className="progress-tip" aria-hidden style={{ left: tip.left, bottom: tip.bottom }}>{tip.text}</div>, document.body)}
    </div>
  );
}

function Stats() {
  const book = useReader((s) => s.book);
  const index = useReader((s) => Math.floor(s.index / 25)); // re-render every 25 words is plenty
  const tocSorted = useReader((s) => s.tocSorted);
  const { wpm, smart } = useSettings((s) => s.settings.reader);
  const voice = useSettings((s) => s.settings.voice.enabled);
  if (!book) return <div className="stats">&nbsp;</div>;
  const i = useReader.getState().index;
  void index;
  const n = book.words.length;
  const pct = n > 1 ? (i / (n - 1)) * 100 : 0;
  const mult = avgMultiplier(smart, voice);
  const left = ((n - i) / wpm) * mult;
  const starts = chapterStarts(tocSorted);
  const next = starts.find((s) => s > i);
  const chap = starts.length > 1 ? ` · ${fmtTime((((next ?? n) - i) / wpm) * mult)} left in chapter` : '';
  return <div className="stats" title={`Word ${(i + 1).toLocaleString()} of ${n.toLocaleString()}`}>{`${pct.toFixed(pct < 10 ? 1 : 0)}% · ${fmtTime(left)} left${chap}`}</div>;
}

/** Shown only when the voice can't hold the set pace: otherwise the set pace is what plays
 *  (the measured pace is in the Voice panel's Speed section). */
function PaceReadout() {
  const enabled = useSettings((s) => s.settings.voice.enabled);
  const [pace, setPace] = useState<PaceInfo | null>(null);
  useEffect(() => player.onPace(setPace), []);
  const load = useVoiceStatus();
  if (!enabled) return null;
  let note = '', tip = pace?.detail ?? '';
  if (load.phase === 'loading') {
    note = load.progress != null ? `loading ${Math.round(load.progress * 100)}%` : 'loading';
    tip = `${load.line}. ${load.detail}`;
  } else if (pace?.status) {
    note = pace.status === 'loading' ? 'loading' : 'buffering';
  } else if (pace?.issue) {
    note = 'stalled';
    tip = `The voice stopped responding, so it’s trying again. ${tip}`;
  } else if (pace?.atCeiling) {
    note = 'voice max';
    tip = `This voice can’t go as fast as the set pace — try another voice or a lower pace. ${tip}`;
  }
  // the slot stays while the voice is on, so a note coming and going never moves the controls
  return (
    <span className={'pace slow' + (note ? '' : ' idle')} title={note ? tip : undefined} aria-hidden={!note}>
      <span className="pace-label">voice</span><small className="pace-note">{note}</small>
    </span>
  );
}

/** The group's height that shows the controls without scrolling: the tab bar plus the content. */
function useFitHeight(props: IDockviewPanelProps | undefined, ref: React.RefObject<HTMLDivElement | null>) {
  useLayoutEffect(() => {
    const el = ref.current;
    const api = props?.api;
    if (!el || !api) return;
    const fit = () => {
      const group = api.group;
      // only a bar of its own: never resize a group it shares as a tab, or a floating one
      if (!group || group.panels.length !== 1 || group.api.location.type !== 'grid') return;
      const want = Math.ceil(el.scrollHeight + (group.height - api.height));
      if (Math.abs(group.height - want) >= 2) group.api.setSize({ height: want });
    };
    const ro = new ResizeObserver(() => requestAnimationFrame(fit));
    ro.observe(el);
    const d1 = api.onDidGroupChange(() => requestAnimationFrame(fit));
    const d2 = api.onDidLocationChange(() => requestAnimationFrame(fit));
    return () => { ro.disconnect(); d1.dispose(); d2.dispose(); };
  }, [props?.api, ref]);
}

/** The controls themselves, shared by the bar and the panel. */
function Controls({ innerRef, actions }: { innerRef?: React.Ref<HTMLDivElement>; actions?: React.ReactNode }) {
  const book = useReader((s) => s.book);
  const playing = useReader((s) => s.playing);
  const wpm = useSettings((s) => s.settings.reader.wpm);
  const voiceOn = useSettings((s) => s.settings.voice.enabled);
  return (
    <div className={'controls' + (playing ? ' playing' : '')} ref={innerRef}>
      <div className="progress-line"><Progress />{actions}</div>
      <div className="control-row">
        <Stats />
        <div className="transport">
          <button className="icon-btn step-chapter" title="Previous chapter ([)" aria-label="Previous chapter" onClick={player.prevChapter} disabled={!book}><Icon name="prevCh" /></button>
          <button className="icon-btn" title="Previous sentence (Shift+←)" aria-label="Previous sentence" onClick={player.prevSentence} disabled={!book}><Icon name="prevSent" /></button>
          <button className="play" title="Play / pause (Space)" aria-label={playing ? 'Pause' : 'Play'} onClick={player.toggle} disabled={!book}>
            <Icon name={playing ? 'pause' : 'play'} />
          </button>
          <button className="icon-btn" title="Next sentence (Shift+→)" aria-label="Next sentence" onClick={player.nextSentence} disabled={!book}><Icon name="nextSent" /></button>
          <button className="icon-btn step-chapter" title="Next chapter (])" aria-label="Next chapter" onClick={player.nextChapter} disabled={!book}><Icon name="nextCh" /></button>
        </div>
        <div className="wpm">
          <button className={'icon-btn toggle' + (voiceOn ? ' on' : '')} title="Read aloud (V)" aria-label="Read aloud" aria-pressed={voiceOn}
            onClick={() => player.setVoiceEnabled(!voiceOn)}><Icon name="voice" /></button>
          <button className="icon-btn" title="Slower (↓)" aria-label="Slower" onClick={() => player.setWpm(wpm - 25)}><Icon name="minus" /></button>
          <label className="wpm-value">
            <input type="number" min={50} max={2000} step={25} value={wpm} aria-label="Words per minute" onChange={(e) => player.setWpm(+e.target.value || wpm)} />
            <span>wpm</span>
          </label>
          <button className="icon-btn" title="Faster (↑)" aria-label="Faster" onClick={() => player.setWpm(wpm + 25)}><Icon name="plus" /></button>
          <PaceReadout />
          <OptionsPopover id="pacing" title="Pacing options" place="above"><PacingOptions /></OptionsPopover>
        </div>
      </div>
    </div>
  );
}

/** The Controls panel: a page like any other (opened as a split under the active page). */
export function ControlsPanel(props?: IDockviewPanelProps) {
  const ref = useRef<HTMLDivElement>(null);
  useFitHeight(props, ref);
  return <div className="controls-panel"><Controls innerRef={ref} /></div>;
}

/** The controls bar: pinned under the workspace like VS Code's panel area, with no tab header.
 *  Hidden with ⌘/Ctrl+J; or moved into the layout as the Controls panel. It rises and sinks (its
 *  height; the layout above follows), so it stays mounted while it shuts (`open` false). */
export function ControlsBar({ open }: { open: boolean }) {
  return (
    <section className={'controls-bar' + (open ? ' open' : '')} inert={!open} aria-label="Playback controls">
      <div className="controls-bar-inner">
        <Controls actions={
          <div className="bar-actions">
            <button className="icon-btn small" title="Open as a panel under the current page" aria-label="Open controls as a panel" onClick={openControlsPanel}><Icon name="splitDown" /></button>
            <button className="icon-btn small" title="Hide controls (⌘/Ctrl+J)" aria-label="Hide controls" onClick={() => setControlsBar(false)}><Icon name="chevronDown" /></button>
          </div>} />
      </div>
    </section>
  );
}
