/* Playback controls: the timeline, transport, speed and pace readout, apart from the Focal Reader
 * and the Original page. Shown either as the bar pinned under the workspace (the default, no tab
 * header) or as the Controls panel, a page that splits under any other; never both at once. */
import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import type { IDockviewPanelProps } from 'dockview-react';
import { avgMultiplier, fmtTime, chapterStarts } from '@reader/core';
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
  const ticks = book ? book.toc.filter((e) => e.depth === 0 && e.wordIndex > 0) : [];
  void tocSorted;
  return (
    <div className="progress-wrap">
      <div className="ticks">
        {ticks.length <= 150 && ticks.map((e, i) => <i key={i} style={{ left: (e.wordIndex / Math.max(1, n - 1)) * 100 + '%' }} />)}
      </div>
      <input ref={ref} type="range" className="progress" min={0} max={Math.max(0, n - 1)} step={1} defaultValue={0}
        aria-label="Position in book" disabled={!book}
        onInput={(e) => player.go(+(e.target as HTMLInputElement).value)}
        onChange={(e) => e.target.blur()} />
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

function PaceReadout() {
  const enabled = useSettings((s) => s.settings.voice.enabled);
  const autoPace = useSettings((s) => s.settings.voice.autoPace);
  const wpm = useSettings((s) => s.settings.reader.wpm);
  const [pace, setPace] = useState<PaceInfo | null>(null);
  useEffect(() => player.onPace(setPace), []);
  const load = useVoiceStatus();
  if (!enabled) return null;
  let label = 'actual', num = '…', note = '', cls = '';
  let tip = `Set pace ${wpm} wpm. "Actual" is the voice's measured speed, averaged over the last ~40 s and counted in average-length words for this book. Voices pause at punctuation and between sentences, so they tend to trail the set pace.`;
  if (load.phase === 'loading') {
    label = 'voice'; note = load.progress != null ? `loading ${Math.round(load.progress * 100)}%` : 'loading'; cls = 'slow';
    tip = `${load.line}. ${load.detail}`;
  } else if (pace?.status) {
    label = 'voice'; note = pace.status === 'loading' ? 'loading' : 'buffering'; cls = 'slow';
  } else if (pace?.issue) {
    label = 'voice'; note = 'stalled'; cls = 'slow';
    tip += ` The voice stopped responding (${pace.issue}); retrying.`;
  } else if (pace && pace.actualWpm) {
    const p = Math.round(pace.actualWpm / 5) * 5;
    const diff = Math.round(((p - wpm) / wpm) * 100);
    num = String(p);
    if (pace.atCeiling) { note = 'voice max'; cls = 'slow'; } else if (Math.abs(diff) >= 3) note = `${diff > 0 ? '+' : '−'}${Math.abs(diff)}%`;
    if (!cls) cls = Math.abs(diff) < 5 ? 'ok' : diff < 0 ? 'slow' : 'fast';
  }
  if (pace?.detail) tip += ' ' + pace.detail;
  if (autoPace && pace) tip += pace.atCeiling ? ' This voice can’t go faster — try another voice or a lower set pace.' : ` Auto-match sets the voice's rate (now ×${pace.rate.toFixed(2)}).`;
  return (
    <span className={'pace ' + cls} title={tip}>
      <span className="pace-label">{label}</span><b className="pace-num">{num}</b><small className="pace-note">{note}</small>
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
function Controls({ innerRef }: { innerRef?: React.Ref<HTMLDivElement> }) {
  const book = useReader((s) => s.book);
  const playing = useReader((s) => s.playing);
  const wpm = useSettings((s) => s.settings.reader.wpm);
  const voiceOn = useSettings((s) => s.settings.voice.enabled);
  return (
    <div className={'controls' + (playing ? ' playing' : '')} ref={innerRef}>
      <Progress />
      <div className="control-row">
        <Stats />
        <div className="transport">
          <button className="icon-btn" title="Previous chapter ([)" aria-label="Previous chapter" onClick={player.prevChapter} disabled={!book}><Icon name="prevCh" /></button>
          <button className="icon-btn" title="Previous sentence (Shift+←)" aria-label="Previous sentence" onClick={player.prevSentence} disabled={!book}><Icon name="prevSent" /></button>
          <button className="icon-btn" title="Previous word (←)" aria-label="Previous word" onClick={player.prevWord} disabled={!book}><Icon name="prevWord" /></button>
          <button className="play" title="Play / pause (Space)" aria-label={playing ? 'Pause' : 'Play'} onClick={player.toggle} disabled={!book}>
            <Icon name={playing ? 'pause' : 'play'} />
          </button>
          <button className="icon-btn" title="Next word (→)" aria-label="Next word" onClick={player.nextWord} disabled={!book}><Icon name="nextWord" /></button>
          <button className="icon-btn" title="Next sentence (Shift+→)" aria-label="Next sentence" onClick={player.nextSentence} disabled={!book}><Icon name="nextSent" /></button>
          <button className="icon-btn" title="Next chapter (])" aria-label="Next chapter" onClick={player.nextChapter} disabled={!book}><Icon name="nextCh" /></button>
        </div>
        <div className="wpm">
          <button className={'icon-btn toggle' + (voiceOn ? ' on' : '')} title="Read aloud (V)" aria-label="Read aloud" aria-pressed={voiceOn}
            onClick={() => player.setVoiceEnabled(!voiceOn)}><Icon name="voice" /></button>
          <button className="icon-btn" title="Slower (↓)" aria-label="Slower" onClick={() => player.setWpm(wpm - 25)}><Icon name="minus" /></button>
          <input type="range" className="wpm-range" min={100} max={1200} step={25} value={wpm} aria-label="Words per minute"
            style={{ ['--fill' as any]: ((wpm - 100) / 1100) * 100 + '%' }}
            onChange={(e) => player.setWpm(+e.target.value)} onMouseUp={(e) => (e.target as HTMLElement).blur()} />
          <button className="icon-btn" title="Faster (↑)" aria-label="Faster" onClick={() => player.setWpm(wpm + 25)}><Icon name="plus" /></button>
          <label className="wpm-value">
            <input type="number" min={50} max={2000} step={25} value={wpm} onChange={(e) => player.setWpm(+e.target.value || wpm)} />
            <span>wpm</span>
          </label>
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
 *  Hidden with ⌘/Ctrl+J; or moved into the layout as the Controls panel. */
export function ControlsBar() {
  return (
    <section className="controls-bar" aria-label="Playback controls">
      <Controls />
      <div className="bar-actions">
        <button className="icon-btn small" title="Open as a panel under the current page" aria-label="Open controls as a panel" onClick={openControlsPanel}><Icon name="splitDown" /></button>
        <button className="icon-btn small" title="Hide controls (⌘/Ctrl+J)" aria-label="Hide controls" onClick={() => setControlsBar(false)}><Icon name="chevronDown" /></button>
      </div>
    </section>
  );
}
