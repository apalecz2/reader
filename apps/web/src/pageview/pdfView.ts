/* PDF page view: renders the page being read with pdf.js and highlights the current
 * word from its boxes. Ported from the PDF parts of prototypes/focal_reader/js/app.js. */
import { wordRects, type PdfBook } from '@reader/core';
import type { MarkOverlay } from './bookView';

export interface PdfViewApi {
  onWord(i: number): void;
  onFollow(following: boolean): void;
  onPage(pageIndex: number, pageCount: number): void;
}

export class PdfView {
  private book: PdfBook | null = null;
  private pageIdx = -1;
  private renderedPage = -1;
  private token = 0;
  private renderTask: { cancel(): void; promise: Promise<void> } | null = null;
  private vp: any = null;
  private pageEl: HTMLElement | null = null;
  private hls: HTMLElement[] = [];
  private index = 0;
  private follow = true;
  private smooth = false;
  private resizeTimer: ReturnType<typeof setTimeout> | undefined;
  private ro: ResizeObserver;
  private marks: MarkOverlay | null = null;
  private markEls: HTMLElement[] = [];
  /** The page shown (pdf.js keeps a page's parsed content and images until cleanup()). */
  private shownPage: { cleanup(): void } | null = null;
  private canvas: HTMLCanvasElement | null = null;

  constructor(private host: HTMLElement, private api: PdfViewApi) {
    host.addEventListener('click', this.onClick);
    this.ro = new ResizeObserver(() => {
      clearTimeout(this.resizeTimer);
      this.resizeTimer = setTimeout(() => { if (this.pageIdx >= 0) this.render(this.pageIdx); }, 150);
    });
    this.ro.observe(host);
  }

  get following() { return this.follow; }

  open(book: PdfBook) {
    this.close();
    this.book = book;
  }

  close() {
    this.token++;
    try { this.renderTask?.cancel(); } catch { /* finished */ }
    this.book = null;
    this.pageIdx = this.renderedPage = -1;
    this.vp = this.pageEl = null;
    this.hls = [];
    this.releaseShown();
    this.host.replaceChildren();
  }

  /** Free the page shown: pdf.js's per-page resources and the canvas bitmap (now, not at GC). */
  private releaseShown() {
    try { this.shownPage?.cleanup(); } catch { /* document destroyed */ }
    this.shownPage = null;
    if (this.canvas) { this.canvas.width = this.canvas.height = 0; this.canvas = null; }
  }

  destroy() {
    this.close();
    this.ro.disconnect();
    this.host.removeEventListener('click', this.onClick);
  }

  /** Show word i (follows the reader unless the user is browsing other pages). */
  show(i: number, opts: { jump?: boolean; smooth?: boolean } = {}) {
    this.index = i;
    this.smooth = !!opts.smooth;
    if (!this.book || !this.follow) return;
    const pi = this.book.pageOfWord(i);
    if (opts.jump || pi !== this.pageIdx) this.render(pi);
    else this.highlight();
  }

  setFollow(on: boolean) {
    if (this.follow === on) return;
    this.follow = on;
    this.api.onFollow(on);
    if (on && this.book) this.render(this.book.pageOfWord(this.index));
  }

  /** Show a page without moving the reader. */
  browsePage(pi: number) {
    if (!this.book) return;
    this.setFollow(false);
    this.render(Math.max(0, Math.min(this.book.pages.length - 1, pi)));
  }

  currentPage() { return this.pageIdx; }

  /** Draw clean-up marks on the page shown (skips struck through, rewordings underlined). */
  setMarks(m: MarkOverlay | null) {
    this.marks = m;
    this.paintMarks();
  }

  private paintMarks() {
    for (const el of this.markEls) el.remove();
    this.markEls = [];
    const book = this.book, m = this.marks;
    if (!book || !m || !this.vp || !this.pageEl || this.renderedPage < 0) return;
    const pg = book.pages[this.renderedPage];
    for (let i = pg.start; i < pg.start + pg.count; i++) {
      const st = m.state[i];
      const sel = !!m.selected && i >= m.selected[0] && i < m.selected[1];
      if (!st && !sel) continue;
      const r = wordRects(book, i);
      const title = st ? m.title(i) : null;
      for (let j = 0; j + 3 < r.length; j += 4) {
        const v = this.vp.convertToViewportRectangle([r[j], r[j + 1], r[j + 2], r[j + 3]]);
        const d = document.createElement('div');
        d.className = `pdf-mk${st ? ' mk' + st : ''}${sel ? ' msel' : ''}`;
        d.style.left = Math.min(v[0], v[2]) - 1 + 'px';
        d.style.top = Math.min(v[1], v[3]) + 'px';
        d.style.width = Math.abs(v[2] - v[0]) + 2 + 'px';
        d.style.height = Math.abs(v[3] - v[1]) + 'px';
        if (title) d.title = title;
        this.pageEl.appendChild(d);
        this.markEls.push(d);
      }
    }
  }

  visibleIndex() {
    const pg = this.book?.pages[this.pageIdx];
    return pg ? pg.start : this.index;
  }

  private async render(pi: number) {
    const book = this.book;
    if (!book) return;
    this.pageIdx = pi;
    const token = ++this.token;
    this.api.onPage(pi, book.pages.length);
    let page: any;
    try { page = await book.pdf.getPage(pi + 1); } catch (e) { console.error(e); return; }
    if (token !== this.token) return;
    const avail = Math.max(200, this.host.clientWidth - 32);
    const base = page.getViewport({ scale: 1 });
    const vp = page.getViewport({ scale: avail / base.width });
    const dpr = Math.min(2, window.devicePixelRatio || 1); // 3× costs 2.25× the memory of 2× for little gain
    const canvas = document.createElement('canvas');
    canvas.width = Math.floor(vp.width * dpr);
    canvas.height = Math.floor(vp.height * dpr);
    try { this.renderTask?.cancel(); } catch { /* finished */ }
    const drop = () => { canvas.width = canvas.height = 0; if (page !== this.shownPage) try { page.cleanup(); } catch { /* destroyed */ } };
    const task = page.render({
      canvasContext: canvas.getContext('2d'),
      canvas,
      viewport: vp,
      transform: dpr !== 1 ? [dpr, 0, 0, dpr, 0, 0] : undefined,
    });
    this.renderTask = task;
    try { await task.promise; } catch { drop(); return; } // cancelled
    if (token !== this.token) { drop(); return; }
    if (page !== this.shownPage) this.releaseShown(); else if (this.canvas) this.canvas.width = this.canvas.height = 0;
    this.shownPage = page;
    this.canvas = canvas;
    const wrap = document.createElement('div');
    wrap.className = 'pdf-page';
    wrap.style.width = vp.width + 'px';
    wrap.style.height = vp.height + 'px';
    wrap.appendChild(canvas);
    this.host.replaceChildren(wrap);
    this.host.scrollTop = 0;
    this.vp = vp;
    this.pageEl = wrap;
    this.hls = [];
    this.markEls = [];
    this.renderedPage = pi;
    this.paintMarks();
    this.highlight();
  }

  private highlight() {
    const book = this.book;
    if (!book || !this.vp || this.renderedPage !== book.pageOfWord(this.index)) return;
    const r = wordRects(book, this.index);
    let k = 0;
    for (let j = 0; j + 3 < r.length; j += 4, k++) {
      const v = this.vp.convertToViewportRectangle([r[j], r[j + 1], r[j + 2], r[j + 3]]);
      const x = Math.min(v[0], v[2]), y = Math.min(v[1], v[3]);
      const w = Math.abs(v[2] - v[0]), h = Math.abs(v[3] - v[1]);
      let d = this.hls[k];
      if (!d) { d = document.createElement('div'); d.className = 'pdf-hl'; this.pageEl!.appendChild(d); this.hls.push(d); }
      d.style.display = '';
      d.style.left = x - 2 + 'px';
      d.style.top = y - 1 + 'px';
      d.style.width = w + 4 + 'px';
      d.style.height = h + 2 + 'px';
    }
    for (; k < this.hls.length; k++) this.hls[k].style.display = 'none';
    if (this.hls[0] && r.length) this.ensureVisible(this.hls[0], this.smooth);
  }

  private ensureVisible(target: HTMLElement, smooth: boolean) {
    const br = this.host.getBoundingClientRect();
    const er = target.getBoundingClientRect();
    const margin = br.height * 0.18;
    if (er.top < br.top + margin || er.bottom > br.bottom - margin) {
      this.host.scrollTo({ top: this.host.scrollTop + (er.top - br.top) - br.height * 0.35, behavior: smooth ? 'smooth' : 'auto' });
    }
  }

  private onClick = (e: MouseEvent) => {
    const book = this.book;
    if (!book || !this.vp || !this.pageEl || !this.pageEl.contains(e.target as Node)) return;
    const box = this.pageEl.getBoundingClientRect();
    const [px, py] = this.vp.convertToPdfPoint(e.clientX - box.left, e.clientY - box.top);
    const pg = book.pages[this.renderedPage];
    let best = -1, bestD = Infinity;
    const { rects, rectStart } = book;
    for (let i = pg.start; i < pg.start + pg.count; i++) {
      for (let j = rectStart[i]; j + 3 < rectStart[i + 1]; j += 4) {
        const dx = Math.max(rects[j] - px, 0, px - rects[j + 2]);
        const dy = Math.max(rects[j + 1] - py, 0, py - rects[j + 3]);
        const d = dx + dy * 3;
        if (d < bestD) { bestD = d; best = i; }
      }
    }
    if (best >= 0) {
      this.follow = true;
      this.api.onFollow(true);
      this.api.onWord(best);
    }
  };
}
