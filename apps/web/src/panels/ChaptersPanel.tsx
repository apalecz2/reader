/* Chapters / outline: the table of contents, how long each takes to read, and the current one. */
import { useEffect, useMemo, useRef } from 'react';
import { avgMultiplier, fmtTime, type TocEntry } from '@reader/core';
import * as player from '../player/player';
import { useReader } from '../state/reader';
import { useSettings } from '../state/settings';

/** Words in each entry, its sub-entries included: up to the next entry at its level or above. */
export function chapterWords(toc: Pick<TocEntry, 'depth' | 'wordIndex'>[], total: number): number[] {
  return toc.map((e, i) => (toc.slice(i + 1).find((x) => x.depth <= e.depth && x.wordIndex > e.wordIndex)?.wordIndex ?? total) - e.wordIndex);
}

export function ChaptersPanel() {
  const book = useReader((s) => s.book);
  const tocSorted = useReader((s) => s.tocSorted);
  const chapterPos = useReader((s) => s.chapterPos);
  const listRef = useRef<HTMLElement>(null);
  const current = chapterPos >= 0 ? tocSorted[chapterPos]?.entry : null;
  const { wpm, smart } = useSettings((s) => s.settings.reader);
  const voice = useSettings((s) => s.settings.voice.enabled);
  const words = useMemo(() => (book ? chapterWords(book.toc, book.words.length) : []), [book]);
  const curStart = current ? current.wordIndex : 0;

  useEffect(() => {
    listRef.current?.querySelector('.toc-item.current')?.scrollIntoView({ block: 'nearest' });
  }, [chapterPos]);

  if (!book) return <div className="panel-empty">No book open.</div>;
  return (
    <nav className="toc-list" ref={listRef} aria-label="Table of contents">
      {book.toc.map((entry, i) => (
        <button key={i} title={entry.label}
          className={'toc-item d' + Math.min(3, entry.depth) + (entry === current ? ' current' : '') + (entry.wordIndex < curStart ? ' read' : '')}
          onClick={() => player.go(entry.wordIndex)}>
          <span className="lbl">{entry.label}</span>
          <span className="time" title={`Reading time at ${wpm} wpm`}>{fmtTime((words[i] / wpm) * avgMultiplier(smart, voice))}</span>
        </button>
      ))}
    </nav>
  );
}
