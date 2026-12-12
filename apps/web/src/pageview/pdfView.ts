/* PDF page view: the book's pages drawn with pdf.js, the current word highlighted from its boxes.
 * Two modes: 'scroll' (every page in one column; only pages near the view hold a canvas) and
 * 'page' (one page at a time). Browsing (scrolling, stepping pages or chapters) moves the view,
 * not the reader, until a word is clicked or follow is turned back on. */
import { wordRects, type PdfBook } from '@reader/core';
import type { MarkOverlay } from './bookView';

export type PdfMode = 'scroll' | 'page';

export interface PdfViewApi {
  onWord(i: number): void;
  onFollow(following: boolean): void;
  /** Where the view is: the first word in view (the current word while following), and the page at the top. */
  onLocation(wordIndex: number, pageIndex: number, pageCount: number): void;
}

interface Slot {
  el: HTMLElement;
  vp1: any;            // the page's viewport at scale 1 (rotation, crop box)
  vp: any;             // at the scale laid out
  page: any | null;    // the pdf.js page while drawn (it keeps parsed content and images until cleanup())
  canvas: HTMLCanvasElement | null;
  drawnScale: number;  // 0: not drawn
  task: { cancel(): void; promise: Promise<void> } | null;
  token: number;
  drawing: boolean;
  marks: HTMLElement[];
}

const KEEP = 2;        // pages drawn beyond each side of the view (at most ~6 canvases)
const TOP_MARGIN = 24; // a browsed-to word sits this far below the top

export class PdfView {
  private book: PdfBook | null = null;
  private slots: Slot[] = [];
  private openToken = 0;
  private mode: PdfMode = 'scroll';
  private cur = 0;               // the page shown in page mode
  private anchor = -1;           // the word last browsed to (page mode's "first word in view")
  private index = 0;
  private follow = true;
  private smooth = false;
  private hls: HTMLElement[] = [];
  private marks: MarkOverlay | null = null;
  private resizeTimer: ReturnType<typeof setTimeout> | undefined;
  private queued = false;
  private lastLoc = '';
  private ro: ResizeObserver;

  constructor(private host: HTMLElement, private api: PdfViewApi) {
    host.tabIndex = 0;
    host.addEventListener('click', this.onClick);
    host.addEventListener('scroll', this.queueUpdate, { passive: true });
    host.addEventListener('wheel', this.userScrolled, { passive: true });
    host.addEventListener('touchmove', this.userScrolled, { passive: true });
    host.addEventListener('pointerdown', (e) => { if (e.offsetX >= host.clientWidth) this.userScrolled(); }); // scrollbar drag
    host.addEventListener('keydown', this.onKey);
    this.ro = new ResizeObserver(() => {
      clearTimeout(this.resizeTimer);
      this.resizeTimer = setTimeout(() => this.layout(), 150);
    });
    this.ro.observe(host);
  }

  get following() { return this.follow; }
  get pageCount() { return this.book?.pages.length ?? 0; }

  async open(book: PdfBook, mode: PdfMode) {
    this.close();
    this.book = book;
    this.mode = mode;
    const token = this.openToken;
    let vps: any[];
    try {
      vps = await Promise.all(book.pages.map(async (_p, i) => {
        const page = await book.pdf.getPage(i + 1);
        const vp = page.getViewport({ scale: 1 });
        try { page.cleanup(); } catch { /* destroyed */ }
        return vp;
      }));
    } catch (e) { console.error(e); return; }
    if (token !== this.openToken) return;
    this.slots = vps.map((vp1, i) => {
      const el = document.createElement('div');
      el.className = 'pdf-page';
      el.dataset.pi = String(i);
      return { el, vp1, vp: vp1, page: null, canvas: null, drawnScale: 0, task: null, token: 0, drawing: false, marks: [] };
    });
    this.host.replaceChildren(...this.slots.map((s) => s.el));
    this.host.classList.toggle('single', mode === 'page');
    this.layout();
    this.cur = book.pageOfWord(this.index);
    this.applyMode();
    this.show(this.index, { jump: true });
  }

  close() {
    this.openToken++;
    for (let i = 0; i < this.slots.length; i++) this.release(i);
    this.slots = [];
    this.book = null;
    this.hls = [];
    this.anchor = -1;
    this.lastLoc = '';
    this.host.replaceChildren();
  }

  destroy() {
    this.close();
    this.ro.disconnect();
    this.host.removeEventListener('click', this.onClick);
    this.host.removeEventListener('scroll', this.queueUpdate);
  }

  setMode(mode: PdfMode) {
    if (mode === this.mode) return;
    const top = this.currentPage();
    this.mode = mode;
    this.host.classList.toggle('single', mode === 'page');
    if (!this.slots.length) return;
    this.cur = top;
    this.applyMode();
    if (this.follow) this.show(this.index, { jump: true });
    else this.scrollToPage(top);
  }

  /** Show word i (follows the reader unless the user is browsing). */
  show(i: number, opts: { jump?: boolean; smooth?: boolean } = {}) {
    this.index = i;
    this.smooth = !!opts.smooth;
    const book = this.book;
    if (!book || !this.follow || !this.slots.length) return;
    const pi = book.pageOfWord(i);
    if (this.mode === 'page' && pi !== this.cur) { this.cur = pi; this.applyMode(); }
    this.highlight(!!opts.jump);
    this.queueUpdate();
  }

  setFollow(on: boolean) {
    if (this.follow === on) return;
    this.follow = on;
    this.api.onFollow(on);
    if (on) this.show(this.index, { jump: true });
  }

  /** Show word i (and its page) without moving the reader. `page` when known (a chapter's outline entry). */
  browseTo(i: number, page?: number) {
    const book = this.book;
    if (!book || !this.slots.length) return;
    this.setFollow(false);
    const pi = page ?? book.pageOfWord(i);
    const pg = book.pages[pi];
    const onPage = !!pg && i >= pg.start && i < pg.start + pg.count;
    this.anchor = onPage ? i : -1;
    if (this.mode === 'page') { this.cur = pi; this.applyMode(); }
    const slot = this.slots[pi];
    const r = onPage ? this.viewRect(slot, i) : null;
    this.host.scrollTop = this.mode === 'page'
      ? (r ? Math.max(0, r[1] - TOP_MARGIN) : 0)
      : slot.el.offsetTop - 8 + (r ? Math.max(0, r[1] - TOP_MARGIN) : 0);
    this.queueUpdate();
  }

  /** Show page pi without moving the reader. */
  browsePage(pi: number) {
    if (!this.book || !this.slots.length) return;
    this.setFollow(false);
    this.anchor = -1;
    this.scrollToPage(Math.max(0, Math.min(this.slots.length - 1, pi)));
  }

  stepPage(dir: number) { this.browsePage(this.currentPage() + dir); }

  /** The page at the top of the view (page mode: the page shown). */
  currentPage(): number {
    if (this.mode === 'page' || !this.slots.length) return this.cur;
    return this.topPage();
  }

  /** The first word in view. */
  visibleIndex(): number {
    const book = this.book;
    if (!book || !this.slots.length) return this.index;
    const pi = this.currentPage();
    const pg = book.pages[pi];
    if (this.mode === 'page') return this.anchor >= pg.start && this.anchor < pg.start + pg.count ? this.anchor : pg.start;
    // the line browseTo puts a word on (less a little), so a chapter shown is the chapter found
    const y = this.host.scrollTop - this.slots[pi].el.offsetTop + 8 + TOP_MARGIN - 4;
    for (let i = pg.start; i < pg.start + pg.count; i++) {
      const r = this.viewRect(this.slots[pi], i);
      if (r && r[1] >= y) return i;
    }
    return pi + 1 < book.pages.length ? book.pages[pi + 1].start : pg.start;
  }

  /** Draw clean-up marks (skips struck through, rewordings underlined) on the pages drawn. */
  setMarks(m: MarkOverlay | null) {
    this.marks = m;
    this.slots.forEach((s, i) => { if (s.drawnScale) this.paintMarks(i); });
  }

  /* ------------------------------------------------ layout and drawing */
  private layout() {
    if (!this.slots.length) return;
    const top = this.currentPage();
    const into = this.host.scrollTop - this.slots[top].el.offsetTop;
    const frac = into / (this.slots[top].el.offsetHeight || 1);
    const avail = Math.max(200, this.host.clientWidth - 32);
    for (const s of this.slots) {
      s.vp = s.vp1.clone({ scale: avail / s.vp1.width });
      s.el.style.width = s.vp.width + 'px';
      s.el.style.height = s.vp.height + 'px';
    }
    // keep the same place in view at the new size
    if (this.mode === 'scroll' && !this.follow) this.host.scrollTop = this.slots[top].el.offsetTop + frac * this.slots[top].el.offsetHeight;
    this.slots.forEach((_s, i) => this.paintMarks(i));
    this.highlight(true);
    this.queueUpdate();
  }

  private applyMode() {
    this.slots.forEach((s, i) => { s.el.hidden = this.mode === 'page' && i !== this.cur; });
    if (this.mode === 'page') this.host.scrollTop = 0;
    this.queueUpdate();
  }

  private scrollToPage(pi: number) {
    if (this.mode === 'page') { this.cur = pi; this.applyMode(); }
    else this.host.scrollTop = this.slots[pi].el.offsetTop - 8;
    this.queueUpdate();
  }

  private topPage(): number {
    const y = this.host.scrollTop;
    let lo = 0, hi = this.slots.length - 1;
    while (lo < hi) { // the last page whose top is at or above the middle of the gap above the view
      const mid = (lo + hi + 1) >> 1;
      if (this.slots[mid].el.offsetTop - 8 <= y) lo = mid; else hi = mid - 1;
    }
    // a page scrolled almost out of view isn't the top one
    const s = this.slots[lo];
    if (lo + 1 < this.slots.length && s.el.offsetTop + s.el.offsetHeight - y < 24) lo++;
    return lo;
  }

  private queueUpdate = () => {
    if (this.queued) return;
    this.queued = true;
    requestAnimationFrame(() => {
      this.queued = false;
      if (!this.book || !this.slots.length) return;
      // draw the pages in view and their neighbours; free the rest
      let a: number, b: number;
      if (this.mode === 'page') a = b = this.cur;
      else {
        a = this.topPage();
        const bottom = this.host.scrollTop + this.host.clientHeight;
        b = a;
        while (b + 1 < this.slots.length && this.slots[b + 1].el.offsetTop < bottom) b++;
      }
      const lo = this.mode === 'page' ? a : a - KEEP, hi = this.mode === 'page' ? b : b + KEEP;
      for (let i = 0; i < this.slots.length; i++) {
        if (i >= lo && i <= hi) void this.draw(i); else if (this.slots[i].drawnScale || this.slots[i].drawing) this.release(i);
      }
      // following: the reader's word and its page; browsing: what's at the top of the view
      const pi = this.follow ? this.book.pageOfWord(this.index) : this.currentPage();
      const at = this.follow ? this.index : this.visibleIndex();
      const key = `${at}:${pi}`;
      if (key !== this.lastLoc) { this.lastLoc = key; this.api.onLocation(at, pi, this.slots.length); }
    });
  };

  private async draw(i: number) {
    const book = this.book, s = this.slots[i];
    if (!book || s.drawing || s.drawnScale === s.vp.scale) return;
    s.drawing = true;
    const token = ++s.token;
    try {
      const page = s.page ?? await book.pdf.getPage(i + 1);
      if (token !== s.token) return;
      s.page = page;
      const vp = s.vp;
      const dpr = Math.min(2, window.devicePixelRatio || 1); // 3× costs 2.25× the memory of 2× for little gain
      const canvas = document.createElement('canvas');
      canvas.width = Math.floor(vp.width * dpr);
      canvas.height = Math.floor(vp.height * dpr);
      const task = page.render({
        canvasContext: canvas.getContext('2d'), canvas, viewport: vp,
        transform: dpr !== 1 ? [dpr, 0, 0, dpr, 0, 0] : undefined,
      });
      s.task = task;
      try { await task.promise; } catch { canvas.width = canvas.height = 0; return; } // cancelled
      if (token !== s.token) { canvas.width = canvas.height = 0; return; }
      if (s.canvas) { s.canvas.width = s.canvas.height = 0; s.canvas.remove(); }
      s.canvas = canvas;
      s.drawnScale = vp.scale;
      s.el.prepend(canvas);
      if (vp !== s.vp) this.queueUpdate(); // resized while drawing: draw again at the new size
    } catch (e) {
      console.error(e);
    } finally {
      if (token === s.token) { s.drawing = false; s.task = null; }
    }
  }

  /** Free a page: its canvas bitmap (now, not at GC) and pdf.js's per-page resources. */
  private release(i: number) {
    const s = this.slots[i];
    s.token++;
    try { s.task?.cancel(); } catch { /* finished */ }
    s.task = null;
    s.drawing = false;
    if (s.canvas) { s.canvas.width = s.canvas.height = 0; s.canvas.remove(); s.canvas = null; }
    try { s.page?.cleanup(); } catch { /* document destroyed */ }
    s.page = null;
    s.drawnScale = 0;
  }

  /** Word i's first box on its page, in the page's laid-out pixels: [x, y, w, h]. */
  private viewRect(s: Slot, i: number): [number, number, number, number] | null {
    const r = wordRects(this.book!, i);
    if (r.length < 4) return null;
    const v = s.vp.convertToViewportRectangle([r[0], r[1], r[2], r[3]]);
    return [Math.min(v[0], v[2]), Math.min(v[1], v[3]), Math.abs(v[2] - v[0]), Math.abs(v[3] - v[1])];
  }

  private paintMarks(pi: number) {
    const s = this.slots[pi];
    if (!s) return;
    for (const el of s.marks) el.remove();
    s.marks = [];
    const book = this.book, m = this.marks;
    if (!book || !m) return;
    const pg = book.pages[pi];
    for (let i = pg.start; i < pg.start + pg.count; i++) {
      const st = m.state[i];
      const sel = !!m.selected && i >= m.selected[0] && i < m.selected[1];
      if (!st && !sel) continue;
      const r = wordRects(book, i);
      const title = st ? m.title(i) : null;
      for (let j = 0; j + 3 < r.length; j += 4) {
        const v = s.vp.convertToViewportRectangle([r[j], r[j + 1], r[j + 2], r[j + 3]]);
        const d = document.createElement('div');
        d.className = `pdf-mk${st ? ' mk' + st : ''}${sel ? ' msel' : ''}`;
        d.style.left = Math.min(v[0], v[2]) - 1 + 'px';
        d.style.top = Math.min(v[1], v[3]) + 'px';
        d.style.width = Math.abs(v[2] - v[0]) + 2 + 'px';
        d.style.height = Math.abs(v[3] - v[1]) + 'px';
        if (title) d.title = title;
        s.el.appendChild(d);
        s.marks.push(d);
      }
    }
  }

  private highlight(jump: boolean) {
    const book = this.book;
    if (!book || !this.slots.length) return;
    const s = this.slots[book.pageOfWord(this.index)];
    const r = wordRects(book, this.index);
    let k = 0;
    for (let j = 0; j + 3 < r.length; j += 4, k++) {
      const v = s.vp.convertToViewportRectangle([r[j], r[j + 1], r[j + 2], r[j + 3]]);
      let d = this.hls[k];
      if (!d) { d = document.createElement('div'); d.className = 'pdf-hl'; this.hls.push(d); }
      if (d.parentElement !== s.el) s.el.appendChild(d);
      d.style.display = '';
      d.style.left = Math.min(v[0], v[2]) - 2 + 'px';
      d.style.top = Math.min(v[1], v[3]) - 1 + 'px';
      d.style.width = Math.abs(v[2] - v[0]) + 4 + 'px';
      d.style.height = Math.abs(v[3] - v[1]) + 2 + 'px';
    }
    for (; k < this.hls.length; k++) this.hls[k].style.display = 'none';
    if (this.follow && this.hls[0] && r.length) this.ensureVisible(this.hls[0], this.smooth && !jump);
  }

  private ensureVisible(target: HTMLElement, smooth: boolean) {
    const br = this.host.getBoundingClientRect();
    const er = target.getBoundingClientRect();
    const margin = br.height * 0.18;
    if (er.top < br.top + margin || er.bottom > br.bottom - margin) {
      this.host.scrollTo({ top: this.host.scrollTop + (er.top - br.top) - br.height * 0.35, behavior: smooth ? 'smooth' : 'auto' });
    }
  }

  /* ------------------------------------------------ events */
  private userScrolled = () => { if (this.follow) this.setFollow(false); };

  private onKey = (e: KeyboardEvent) => {
    if (e.metaKey || e.ctrlKey || e.altKey) return;
    if (e.key !== 'PageDown' && e.key !== 'PageUp') return;
    e.stopPropagation(); // the page's keys, not the reader's
    if (this.mode === 'page') { e.preventDefault(); this.stepPage(e.key === 'PageDown' ? 1 : -1); }
    else this.userScrolled(); // the browser scrolls the column
  };

  private onClick = (e: MouseEvent) => {
    const book = this.book;
    const el = (e.target as Element).closest?.('.pdf-page') as HTMLElement | null;
    if (!book || !el) return;
    const pi = +el.dataset.pi!;
    const s = this.slots[pi];
    if (!s) return;
    const box = el.getBoundingClientRect();
    const [px, py] = s.vp.convertToPdfPoint(e.clientX - box.left, e.clientY - box.top);
    const pg = book.pages[pi];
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
