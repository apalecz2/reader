/* Focal reader: one word at a time, aligned on its focus letter, with transport,
 * speed and progress controls. The word is written straight to the DOM from a store
 * subscription (no React render per word), so high speeds stay smooth. */
import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { avgMultiplier, chunkAt, fmtTime, chapterStarts } from '@reader/core';
import type { PaceInfo } from '@reader/voice';
import * as player from '../player/player';
import { renderFocal } from '../reader/fixation';
import { useClean } from '../state/clean';
import { useReader } from '../state/reader';
import { useSettings } from '../state/settings';
import { Icon } from './icons';
import { ScrollView } from './ScrollView';
import { LoadBar, useVoiceStatus } from '../voice/voiceStatus';

/** While the natural voice loads, say so over the reader (pressing Play waits for it). */
function VoiceLoading() {
  const v = useVoiceStatus();
  if (!v.enabled || v.phase !== 'loading') return null;
  return (
    <div className="voice-loading" role="status" aria-live="polite">
      <div className="vl-line"><b>Loading the natural voice</b><span>{v.progress != null ? `${Math.round(v.progress * 100)}%` : ''}</span></div>
      <LoadBar value={v.progress} />
      <div className="vl-step">{v.line}</div>
      <div className="vl-detail">{v.detail}</div>
    </div>
  );
}

function WordDisplay() {
  const wordRef = useRef<HTMLDivElement>(null);
  const { size, fixation, chunkSize, chunkPhrase } = useSettings((s) => s.settings.reader);

  useLayoutEffect(() => {
    const el = wordRef.current!;
    const [l, p, r] = Array.from(el.children) as HTMLSpanElement[];
    let shown = '';
    const render = (force = false) => {
      const st = player.stream();
      const index = useReader.getState().index;
      // the chunk holding the current word (one word when chunks are off)
      const [a, b] = st ? chunkAt(st, index, player.chunkOptions()) : [0, 0];
      const words = st ? st.words.slice(a, b) : [];
      const key = `${a}:${b}`;
      if (key === shown && !force) return; // the voice moved within the chunk
      shown = key;
      renderFocal(l, p, r, words, fixation);
      // shrink long words or chunks so they fit around the fixed focus point
      el.style.fontSize = '';
      const over = Math.max(l.scrollWidth / (l.clientWidth || 1), r.scrollWidth / (r.clientWidth || 1));
      if (over > 1.001) el.style.fontSize = (useSettings.getState().settings.reader.size / over) * 0.96 + 'px';
    };
    render(true);
    const unsub = useReader.subscribe((s, prev) => { if (s.index !== prev.index || s.book !== prev.book) render(s.book !== prev.book); });
    const unsubPlan = useClean.subscribe((s, prev) => { if (s.plan !== prev.plan) render(true); });
    const ro = new ResizeObserver(() => render(true));
    ro.observe(el);
    return () => { unsub(); unsubPlan(); ro.disconnect(); };
  }, [size, fixation, chunkSize, chunkPhrase]);

  return (
    <div className="rsvp" onClick={player.toggle}>
      <div className="guide top"><i /></div>
      <div className="word" ref={wordRef} style={{ ['--word-size' as any]: size + 'px' }}><span className="l" /><span className="p" /><span className="r" /></div>
      <div className="guide bottom"><i /></div>
    </div>
  );
}

function Toast() {
  const toast = useReader((s) => s.toast);
  const [show, setShow] = useState(false);
  useEffect(() => {
    if (!toast) return;
    const left = toast.at + toast.ms - Date.now(); // a panel mounting later doesn't replay old messages
    if (left <= 0) return;
    setShow(true);
    const t = setTimeout(() => setShow(false), left);
    return () => clearTimeout(t);
  }, [toast]);
  return <div className={'toast' + (show ? ' show' : '')}>{toast?.text}</div>;
}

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

export function FocalPanel() {
  const book = useReader((s) => s.book);
  const playing = useReader((s) => s.playing);
  const chapterPos = useReader((s) => s.chapterPos);
  const tocSorted = useReader((s) => s.tocSorted);
  const wpm = useSettings((s) => s.settings.reader.wpm);
  const fixation = useSettings((s) => s.settings.reader.fixation);
  const view = useSettings((s) => s.settings.reader.view);
  const voiceOn = useSettings((s) => s.settings.voice.enabled);
  const chapter = chapterPos >= 0 ? tocSorted[chapterPos]?.entry.label : book?.author;

  return (
    <div className={'focal' + (playing ? ' playing' : '') + (fixation === 'pivot' ? '' : ' no-pivot') + (view === 'scroll' ? ' scroll-mode' : '')}>
      <div className="focal-head">
        <div className="book-title">{book ? book.title || 'Untitled' : 'No book open'}</div>
        <div className="chapter-title">{book ? chapter || '' : 'Open a book from the Library'}</div>
      </div>
      <div className="stage">
        {book ? (view === 'scroll' ? <ScrollView /> : <WordDisplay />) : <div className="empty-word"><span>Re</span><b>a</b><span>d</span></div>}
        {book && <div className="hint">Press <kbd>Space</kbd> to play</div>}
        <VoiceLoading />
        <Toast />
      </div>
      <div className="controls">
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
            <button className={'icon-btn small toggle' + (voiceOn ? ' on' : '')} title="Read aloud (V)" aria-label="Read aloud" aria-pressed={voiceOn}
              onClick={() => player.setVoiceEnabled(!voiceOn)}><Icon name="voice" /></button>
            <button className="icon-btn small" title="Slower (↓)" aria-label="Slower" onClick={() => player.setWpm(wpm - 25)}><Icon name="minus" /></button>
            <input type="range" className="wpm-range" min={100} max={1200} step={25} value={wpm} aria-label="Words per minute"
              style={{ ['--fill' as any]: ((wpm - 100) / 1100) * 100 + '%' }}
              onChange={(e) => player.setWpm(+e.target.value)} onMouseUp={(e) => (e.target as HTMLElement).blur()} />
            <button className="icon-btn small" title="Faster (↑)" aria-label="Faster" onClick={() => player.setWpm(wpm + 25)}><Icon name="plus" /></button>
            <label className="wpm-value">
              <input type="number" min={50} max={2000} step={25} value={wpm} onChange={(e) => player.setWpm(+e.target.value || wpm)} />
              <span>wpm</span>
            </label>
            <PaceReadout />
          </div>
        </div>
      </div>
    </div>
  );
}
