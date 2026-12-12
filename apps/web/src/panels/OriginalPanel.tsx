/* Original document: the real page of the book with the current word highlighted.
 * EPUB/text/HTML render in a sandboxed frame (BookView); PDFs render with pdf.js
 * (PdfView). Browsing here moves the view, not the reader, until you click a word. */
import { useEffect, useRef, useState } from 'react';
import { chapterPosFor } from '@reader/core';
import { handleKey } from '../commands/commands';
import { CATEGORIES } from '@reader/ai';
import { WORD_PENDING_SAY, WORD_PENDING_SKIP, WORD_REJECTED, WORD_SAY, WORD_SKIP } from '@reader/core';
import { BookView, type Look, type MarkOverlay } from '../pageview/bookView';
import { PdfView } from '../pageview/pdfView';
import * as player from '../player/player';
import { selectMark, useClean } from '../state/clean';
import { toast, useReader } from '../state/reader';
import { hud } from '../state/notify';
import { useSettings } from '../state/settings';
import { isDark } from '../app/themes';
import type { ReaderSettings } from '@reader/shared';
import { Icon } from './icons';
import { Select } from '../app/Select';

const STATE_LABEL: Record<number, string> = {
  [WORD_PENDING_SKIP]: 'Skip (to review)', [WORD_SKIP]: 'Skipped', [WORD_REJECTED]: 'Kept (rejected)',
  [WORD_PENDING_SAY]: 'Reword (to review)', [WORD_SAY]: 'Reworded',
};

/** The clean-up marks as an overlay for the page views (null when there are none). */
function markOverlay(): MarkOverlay | null {
  const { map, selected } = useClean.getState();
  if (!map || !map.size) return null;
  const { state, at } = map.wordInfo();
  const list = map.list();
  const sel = selected ? list.find((m) => m.id === selected) : undefined;
  return {
    state,
    selected: sel ? [sel.w0, sel.w1] : null,
    title(i) {
      const m = at[i] >= 0 ? list[at[i]] : null;
      if (!m) return null;
      const head = `${STATE_LABEL[state[i]] ?? ''}: ${CATEGORIES[m.category]?.[0] ?? m.category}`;
      return m.say != null ? `${head}\nSpoken as: “${m.say}”` : `${head}${m.reason ? ' — ' + m.reason : ''}`;
    },
  };
}

/** Clicking a word also selects the clean-up mark covering it. */
function pickWord(i: number) {
  const m = useClean.getState().map?.covering(i);
  if (m) selectMark(m.id);
  player.go(i);
}

const LOOK_NAMES = { auto: 'Match app theme', paper: 'Paper', sepia: 'Sepia', night: 'Night' } as const;

function resolveLook(look: keyof typeof LOOK_NAMES, r: ReaderSettings, zoom: number): Look {
  if (look !== 'auto') return { theme: look, zoom };
  return { theme: r.theme === 'sepia' ? 'sepia' : isDark(r) ? 'night' : 'paper', zoom };
}

export function OriginalPanel() {
  const bodyRef = useRef<HTMLDivElement>(null);
  const viewRef = useRef<{ html: BookView; pdf: PdfView } | null>(null);
  const book = useReader((s) => s.book);
  const tocSorted = useReader((s) => s.tocSorted);
  const page = useSettings((s) => s.settings.page);
  const reader = useSettings((s) => s.settings.reader);
  const theme = reader.theme;
  const setSettings = useSettings((s) => s.set);
  const [following, setFollowing] = useState(true);
  const [browsePos, setBrowsePos] = useState(-1);
  const [pdfPage, setPdfPage] = useState<[number, number] | null>(null);

  // create the two views once
  useEffect(() => {
    const host = bodyRef.current!;
    const htmlHost = document.createElement('div');
    htmlHost.className = 'frame-host';
    const pdfHost = document.createElement('div');
    pdfHost.className = 'pdf-host';
    host.append(htmlHost, pdfHost);
    const html = new BookView(htmlHost, {
      onWord: pickWord,
      onFollow: setFollowing,
      onLocation: (i) => setBrowsePos(chapterPosFor(useReader.getState().tocSorted, i)),
      onKey: (e) => handleKey(e),
    });
    const pdf = new PdfView(pdfHost, {
      onWord: pickWord,
      onFollow: setFollowing,
      onLocation: (i, pi, n) => {
        setPdfPage([pi, n]);
        setBrowsePos(chapterPosFor(useReader.getState().tocSorted, i));
      },
    });
    viewRef.current = { html, pdf };
    return () => { html.close(); pdf.destroy(); host.replaceChildren(); viewRef.current = null; };
  }, []);

  // open the current book in the right view, then follow the reader
  useEffect(() => {
    const v = viewRef.current!;
    v.html.close();
    v.pdf.close();
    setPdfPage(null);
    setFollowing(true);
    if (!book) return;
    const host = bodyRef.current!;
    host.classList.toggle('is-pdf', book.kind === 'pdf');
    if (book.kind === 'pdf') void v.pdf.open(book, useSettings.getState().settings.page.pdfMode); else v.html.open(book);
    const show = (opts: { jump?: boolean; smooth?: boolean }) => {
      const { index } = useReader.getState();
      if (book.kind === 'pdf') v.pdf.show(index, opts); else v.html.show(index, opts);
    };
    show({ jump: true });
    return useReader.subscribe((s, p) => {
      if (s.book !== book) return;
      if (s.jumpSeq !== p.jumpSeq) {
        // reader navigation brings the page view back to the current word
        if (book.kind === 'pdf') v.pdf.setFollow(true); else v.html.setFollow(true);
        show({ jump: true });
      } else if (s.index !== p.index) show({ smooth: s.playing });
    });
  }, [book]);

  // clean-up marks: repaint when the map, the selection or the book changes
  useEffect(() => {
    const paint = () => {
      const v = viewRef.current;
      if (!v) return;
      const o = markOverlay();
      if (useReader.getState().book?.kind === 'pdf') v.pdf.setMarks(o); else v.html.setMarks(o);
    };
    paint();
    return useClean.subscribe((s, p) => { if (s.rev !== p.rev || s.selected !== p.selected || s.map !== p.map) paint(); });
  }, [book]);

  useEffect(() => { viewRef.current?.pdf.setMode(page.pdfMode); }, [page.pdfMode]);

  useEffect(() => {
    viewRef.current?.html.setLook(resolveLook(page.look, reader, page.zoom));
    if (page.look !== 'auto' || theme !== 'system') return;
    const mq = matchMedia('(prefers-color-scheme: dark)');
    const fn = () => viewRef.current?.html.setLook(resolveLook(page.look, reader, page.zoom));
    mq.addEventListener('change', fn);
    return () => mq.removeEventListener('change', fn);
  }, [page.look, page.zoom, theme, reader.customThemes, book]);

  const followCurrent = () => {
    const v = viewRef.current;
    if (!v || !book) return;
    if (book.kind === 'pdf') v.pdf.setFollow(true);
    else if (v.html.following) v.html.show(useReader.getState().index, { jump: true });
    else v.html.setFollow(true);
  };

  const browseChapter = (pos: number) => {
    const t = tocSorted[pos];
    const v = viewRef.current;
    if (!t || !v || !book) return;
    if (book.kind === 'pdf') v.pdf.browseTo(t.entry.wordIndex, t.entry.page);
    else v.html.browseTo({ index: t.entry.wordIndex, path: t.entry.path, frag: t.entry.frag });
    setBrowsePos(pos);
  };

  const browseStep = (dir: number) => {
    const v = viewRef.current;
    if (!v || !book || !tocSorted.length) return;
    const base = book.kind === 'pdf' ? v.pdf.visibleIndex() : v.html.visibleIndex();
    let pos = -1;
    if (dir > 0) pos = tocSorted.findIndex((x) => x.entry.wordIndex > base);
    else for (let j = tocSorted.length - 1; j >= 0; j--) if (tocSorted[j].entry.wordIndex < base) { pos = j; break; }
    if (pos < 0) { toast(dir > 0 ? 'Last chapter' : 'First chapter', 1200); return; }
    browseChapter(pos);
  };

  const zoom = (delta: number) => {
    const z = Math.round(Math.min(2, Math.max(0.7, page.zoom + delta)) * 10) / 10;
    setSettings('page', { zoom: z });
    hud(`Page text ${Math.round(z * 100)}%`);
  };

  const cycleLook = () => {
    const order = ['auto', 'paper', 'sepia', 'night'] as const;
    const next = order[(order.indexOf(page.look) + 1) % order.length];
    setSettings('page', { look: next });
    hud('Page colour: ' + LOOK_NAMES[next], 1200);
  };

  const isPdf = book?.kind === 'pdf';
  const scrollMode = page.pdfMode === 'scroll';
  return (
    <div className="original">
      <div className="panel-head">
        <div className="panel-nav">
          {tocSorted.length > 0 && <div className="head-group" role="group" aria-label="Chapters">
            <button className="icon-btn small" title="Previous chapter (the reader stays where it is)" aria-label="Show previous chapter" onClick={() => browseStep(-1)}><Icon name="prevCh" /></button>
            <Select value={browsePos >= 0 ? String(browsePos) : ''} aria-label="Show chapter"
              title="Show a chapter here (the reader stays where it is)"
              onChange={(e) => { browseChapter(+e.target.value); e.target.blur(); }}>
              {browsePos < 0 && <option value="">—</option>}
              {tocSorted.map(({ entry }, pos) => <option key={pos} value={pos}>{' '.repeat(Math.min(entry.depth || 0, 4)) + entry.label}</option>)}
            </Select>
            <button className="icon-btn small" title="Next chapter (the reader stays where it is)" aria-label="Show next chapter" onClick={() => browseStep(1)}><Icon name="nextCh" /></button>
          </div>}
          {isPdf && pdfPage && <div className="head-group" role="group" aria-label="Pages">
            <button className="icon-btn small" title="Previous page (Page Up)" aria-label="Previous page" disabled={pdfPage[0] <= 0} onClick={() => viewRef.current?.pdf.stepPage(-1)}><Icon name="prevWord" /></button>
            <span className="panel-title" aria-live="polite">Page {pdfPage[0] + 1} of {pdfPage[1]}</span>
            <button className="icon-btn small" title="Next page (Page Down)" aria-label="Next page" disabled={pdfPage[0] >= pdfPage[1] - 1} onClick={() => viewRef.current?.pdf.stepPage(1)}><Icon name="nextWord" /></button>
          </div>}
        </div>
        <div className="panel-actions">
          {isPdf
            ? <button className={'icon-btn small' + (scrollMode ? ' active' : '')} aria-pressed={scrollMode} aria-label="Scroll through all pages"
                title={scrollMode ? 'Showing all pages in one scroll · click for one page at a time' : 'Showing one page at a time · click to scroll through all pages'}
                onClick={() => setSettings('page', { pdfMode: scrollMode ? 'page' : 'scroll' })}><Icon name="pages" /></button>
            : <>
              <button className="icon-btn small text-btn" title="Smaller page text" aria-label="Smaller page text" onClick={() => zoom(-0.1)}>A<sup>−</sup></button>
              <button className="icon-btn small text-btn" title="Larger page text" aria-label="Larger page text" onClick={() => zoom(0.1)}>A<sup>+</sup></button>
              <button className="icon-btn small" title={`Page colour: ${LOOK_NAMES[page.look]}`} aria-label={`Page colour: ${LOOK_NAMES[page.look]}`} onClick={cycleLook}><Icon name="look" /></button>
            </>}
        </div>
      </div>
      <div className="panel-body" ref={bodyRef} />
      {!book && <div className="panel-empty">Open a book to see its pages here.</div>}
      {book && !following && (
        <button className="back-pill" onClick={followCurrent}><Icon name="target" />Back to current word</button>
      )}
    </div>
  );
}
