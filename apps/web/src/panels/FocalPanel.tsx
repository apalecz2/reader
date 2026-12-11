/* Focal reader: one word at a time, aligned on its focus letter. The transport, speed and
 * progress controls are their own panel (ControlsPanel), docked below. The word is written straight to the DOM from a store
 * subscription (no React render per word), so high speeds stay smooth. */
import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { chunkAt } from '@reader/core';
import * as player from '../player/player';
import { renderFocal } from '../reader/fixation';
import { useClean } from '../state/clean';
import { useReader } from '../state/reader';
import { useSettings } from '../state/settings';
import { ScrollView } from './ScrollView';
import { LoadBar, useVoiceStatus } from '../voice/voiceStatus';
import { OptionsPopover } from '../app/settingsUi';
import { FocalOptions } from './readerOptions';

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

export function FocalPanel() {
  const book = useReader((s) => s.book);
  const playing = useReader((s) => s.playing);
  const chapterPos = useReader((s) => s.chapterPos);
  const tocSorted = useReader((s) => s.tocSorted);
  const fixation = useSettings((s) => s.settings.reader.fixation);
  const view = useSettings((s) => s.settings.reader.view);
  const chapter = chapterPos >= 0 ? tocSorted[chapterPos]?.entry.label : book?.author;

  return (
    <div className={'focal' + (playing ? ' playing' : '') + (fixation === 'pivot' ? '' : ' no-pivot') + (view === 'scroll' ? ' scroll-mode' : '')}>
      <div className="focal-head">
        <div className="focal-titles">
          <div className="book-title">{book ? book.title || 'Untitled' : 'No book open'}</div>
          <div className="chapter-title">{book ? chapter || '' : 'Open a book from the Library'}</div>
        </div>
        <OptionsPopover id="focal" title="Focal Reader options"><FocalOptions /></OptionsPopover>
      </div>
      <div className="stage">
        {book ? (view === 'scroll' ? <ScrollView /> : <WordDisplay />) : <div className="empty-word"><span>Re</span><b>a</b><span>d</span></div>}
        {book && <div className="hint">Press <kbd>Space</kbd> to play</div>}
        <VoiceLoading />
        <Toast />
      </div>
    </div>
  );
}
