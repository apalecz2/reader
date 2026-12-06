/* Chapters / outline: the table of contents with the current chapter and progress. */
import { useEffect, useRef } from 'react';
import * as player from '../player/player';
import { useReader } from '../state/reader';

export function ChaptersPanel() {
  const book = useReader((s) => s.book);
  const tocSorted = useReader((s) => s.tocSorted);
  const chapterPos = useReader((s) => s.chapterPos);
  const listRef = useRef<HTMLElement>(null);
  const current = chapterPos >= 0 ? tocSorted[chapterPos]?.entry : null;
  const curStart = current ? current.wordIndex : 0;

  useEffect(() => {
    listRef.current?.querySelector('.toc-item.current')?.scrollIntoView({ block: 'nearest' });
  }, [chapterPos]);

  if (!book) return <div className="panel-empty">No book open.</div>;
  const n = book.words.length || 1;
  return (
    <nav className="toc-list" ref={listRef} aria-label="Table of contents">
      {book.toc.map((entry, i) => (
        <button key={i} title={entry.label}
          className={'toc-item d' + Math.min(3, entry.depth) + (entry === current ? ' current' : '') + (entry.wordIndex < curStart ? ' read' : '')}
          onClick={() => player.go(entry.wordIndex)}>
          <span className="lbl">{entry.label}</span>
          <span className="pct">{Math.round((entry.wordIndex / n) * 100)}%</span>
        </button>
      ))}
    </nav>
  );
}
