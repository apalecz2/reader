/* Book view: the original page for EPUB / text / HTML books.
 *
 * Ported from prototypes/focal_reader/js/bookview.js. Shows the book as published
 * (its own stylesheets, fonts, classes) inside an <iframe>, so book CSS can't leak
 * into the app. Book HTML is sanitized and a Content-Security-Policy in the frame
 * blocks scripts and network access; images and fonts come from the EPUB as blob: URLs.
 *
 * Sections render continuously (the one being read plus neighbours, more added on
 * scroll). Words are wrapped with the same walker used to build the reading stream,
 * so span indices line up with the reader. "Follow" mode keeps the current word in
 * view; scrolling or browsing turns it off until the reader asks to return.
 */
import { dirname, fragmentOf, prepareBody, processWords, resolvePath, sectionOf, sectionOfAnchor, type HtmlBook } from '@reader/core';

const CSP = "default-src 'none'; img-src blob: data:; font-src blob: data:; style-src 'unsafe-inline'; media-src blob: data:";

// Defaults the book's CSS can override (element selectors only = lowest specificity).
const BASE_CSS = `
  html { -webkit-text-size-adjust: 100%; overflow-wrap: break-word; }
  body { margin: 0; font-family: Georgia, "Iowan Old Style", "Times New Roman", serif; font-size: 18px; line-height: 1.55; }
  img, svg, video { max-width: 100%; height: auto; }
  table { border-collapse: collapse; max-width: 100%; }
  pre { white-space: pre-wrap; }
`;

// App chrome inside the frame; loaded after the book's CSS so it wins.
const UI_CSS = `
  :root { --hl: rgba(255, 196, 0, .42); --hover: rgba(0, 0, 0, .06); --rule: rgba(0, 0, 0, .13); --flash: rgba(255, 196, 0, .3); }
  html { background: #fff; color-scheme: light; scroll-padding: 12vh 0; scrollbar-gutter: stable; }
  #focal-book { max-width: 38em; margin: 0 auto !important; padding: 32px 36px 40vh !important; box-sizing: border-box; }
  .focal-sec { display: flow-root; }
  .focal-sec + .focal-sec { margin-top: 2.5em; padding-top: 2.5em; border-top: 1px solid var(--rule); }
  /* later parts of a long file split for rendering: one continuous page */
  .focal-sec.focal-cont { margin-top: 0; padding-top: 0; border-top: 0; }
  img, svg { max-width: 100% !important; }
  img { object-fit: contain; }
  a[href] { cursor: pointer; }
  .w { cursor: pointer; border-radius: 2px; }
  .w:hover { background: var(--hover) !important; }
  .w.cur { background: var(--hl) !important; box-shadow: 0 0 0 2px var(--hl); }
  /* clean-up marks (skip map): strike-through skips, wavy-underlined rewordings */
  .mk1 { text-decoration: line-through 1.5px rgba(205, 60, 40, .85); background: rgba(220, 80, 60, .10); }
  .mk2 { text-decoration: line-through 1px; opacity: .42; }
  .mk3 { background: rgba(128, 128, 128, .07); }
  .mk4 { text-decoration: underline wavy 1.5px rgba(215, 135, 0, .95); text-underline-offset: 3px; background: rgba(240, 170, 0, .10); }
  .mk5 { text-decoration: underline wavy 1px rgba(40, 150, 90, .85); text-underline-offset: 3px; }
  .msel { outline: 2px solid rgba(60, 120, 220, .75); outline-offset: 1px; }
  .focal-flash { animation: focal-flash 1.6s ease-out; }
  @keyframes focal-flash { 0%, 40% { background: var(--flash); box-shadow: 0 0 0 4px var(--flash); } 100% { background: transparent; box-shadow: none; } }

  html[data-look="sepia"] { background: #f5ecd9 !important; --hover: rgba(80, 50, 0, .08); --rule: rgba(80, 50, 0, .16); }
  html[data-look="sepia"] body { background: transparent !important; color: #3d3226 !important; }

  html[data-look="night"] { background: #1d1c1a !important; color-scheme: dark;
    --hl: rgba(240, 180, 40, .36); --hover: rgba(255, 255, 255, .08); --rule: rgba(255, 255, 255, .14); --flash: rgba(240, 180, 40, .25); }
  html[data-look="night"] body { background: transparent !important; color: #dcd6cc !important; }
  html[data-look="night"] body *:not(img):not(svg):not(image):not(video) {
    color: inherit !important; background-color: transparent !important; border-color: rgba(255, 255, 255, .22) !important; }
  html[data-look="night"] a[href] { text-decoration-color: rgba(255, 255, 255, .45) !important; }
`;

const URL_IN_CSS = /url\(\s*(['"]?)([^'")]*?)\1\s*\)/gi;
const MIME: Record<string, string> = {
  svg: 'image/svg+xml', png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', gif: 'image/gif',
  webp: 'image/webp', avif: 'image/avif', bmp: 'image/bmp',
  otf: 'font/otf', ttf: 'font/ttf', woff: 'font/woff', woff2: 'font/woff2',
};
const mimeFor = (path: string) => MIME[(path.split('.').pop() || '').toLowerCase()] || 'application/octet-stream';
const MAX_SECTIONS = 10; // rendered at once; far-away ones are dropped as you scroll

export interface BookViewApi {
  /** User clicked word i. */
  onWord(i: number): void;
  /** Follow mode changed. */
  onFollow(following: boolean): void;
  /** Word index near the top of the view changed. */
  onLocation(i: number): void;
  /** keydown inside the frame (forward to app shortcuts). */
  onKey(e: KeyboardEvent): void;
}

/** Clean-up marks to draw: per-word state (core WORD_*), the selected range, and hover text. */
export interface MarkOverlay {
  state: Uint8Array;
  selected: [number, number] | null;
  title(i: number): string | null;
}

export interface Look { theme: 'paper' | 'sepia' | 'night'; zoom: number }

/** A section in the frame, with the image assets it uses (released when it's dropped). */
interface RenderedSection { el: HTMLElement; spans: HTMLElement[][]; assets: string[] }

export class BookView {
  private book: HtmlBook | null = null;
  private frame: HTMLIFrameElement | null = null;
  private doc: Document | null = null;
  private root: HTMLElement | null = null;
  private ready: Promise<boolean> | null = null;
  private gen = 0;
  private secs = new Map<number, RenderedSection>();
  private assets = new Map<string, Promise<string | null>>();
  /** How many rendered sections use each image asset; stylesheet assets (fonts…) are pinned. */
  private assetUse = new Map<string, number>();
  private pinned = new Set<string>();
  private cur: HTMLElement[] = [];
  private follow = true;
  private index = 0;
  private look: Look = { theme: 'paper', zoom: 1 };
  private scrollQueued = false;
  private lastLocation = -1;
  private marks: MarkOverlay | null = null;

  constructor(private host: HTMLElement, private api: BookViewApi) {}

  get following() { return this.follow; }

  /* ------------------------------------------------ lifecycle */
  open(b: HtmlBook): Promise<boolean> {
    this.close();
    this.book = b;
    const g = ++this.gen;
    if (!this.follow) { this.follow = true; this.api.onFollow(true); }
    const frame = document.createElement('iframe');
    this.frame = frame;
    frame.className = 'book-frame';
    frame.title = 'Book page';
    // No sandbox attribute: the app handles clicks/keys inside the frame. Scripts are
    // already stripped by sanitize(), and the CSP blocks any that remain.
    frame.srcdoc = '<!doctype html><html><head><meta charset="utf-8">' +
      `<meta http-equiv="Content-Security-Policy" content="${CSP}">` +
      `<style>${BASE_CSS}</style><style id="focal-book-css"></style><style>${UI_CSS}</style>` +
      '</head><body><main id="focal-book"></main></body></html>';
    this.host.replaceChildren(frame);
    this.ready = new Promise((res) => frame.addEventListener('load', res, { once: true })).then(async () => {
      if (g !== this.gen) return false;
      this.doc = frame.contentDocument!;
      this.root = this.doc.getElementById('focal-book');
      if (b.lang) this.doc.documentElement.lang = b.lang;
      this.applyLook();
      this.wire();
      const css = await this.bookCss(g);
      if (g !== this.gen) return false;
      this.doc.getElementById('focal-book-css')!.textContent = css;
      // A frame moved in the DOM reloads as an empty page (browsers reload iframes when they're
      // re-inserted). Rebuild then, back at the current word, instead of showing a blank page.
      frame.addEventListener('load', () => {
        if (g !== this.gen || this.book !== b || frame.contentDocument === this.doc) return;
        const at = this.index;
        void this.open(b).then((ok) => ok && this.show(at, { jump: true }));
      });
      return true;
    }).catch((err) => { console.error(err); return false; });
    return this.ready;
  }

  close() {
    this.gen++;
    for (const p of this.assets.values()) p.then((u) => u && u.startsWith('blob:') && URL.revokeObjectURL(u));
    this.assets.clear();
    this.assetUse.clear();
    this.pinned.clear();
    this.secs.clear();
    this.cur = [];
    this.frame?.remove();
    this.frame = this.doc = this.root = this.ready = null;
    this.book = null;
    this.lastLocation = -1;
  }

  /* ------------------------------------------------ assets + CSS */
  private asset(path: string): Promise<string | null> {
    if (!this.assets.has(path)) {
      const f = this.book?.zip?.file(path);
      this.assets.set(path, f
        ? f.async('arraybuffer').then((buf) => URL.createObjectURL(new Blob([buf], { type: mimeFor(path) }))).catch(() => null)
        : Promise.resolve(null));
    }
    return this.assets.get(path)!;
  }

  /** The asset path a URL from book content refers to (null: inline, fragment or external). */
  private assetPath(baseDir: string, raw: string): string | null {
    if (!raw || /^data:/i.test(raw) || raw.startsWith('#')) return null;
    if (/^[a-z][a-z0-9+.-]*:/i.test(raw) || raw.startsWith('//')) return null;
    return resolvePath(baseDir, raw);
  }

  /** Resolve a URL from book content to something the frame may load. */
  private assetUrl(baseDir: string, raw: string | null, pin = false): Promise<string | null> {
    raw = (raw || '').trim();
    if (!raw) return Promise.resolve(null);
    if (/^data:/i.test(raw) || raw.startsWith('#')) return Promise.resolve(raw);
    const path = this.assetPath(baseDir, raw);
    if (!path) return Promise.resolve(null); // no network
    if (pin) this.pinned.add(path);
    const frag = raw.includes('#') ? raw.slice(raw.indexOf('#')) : '';
    return this.asset(path).then((u) => (u ? u + frag : null));
  }

  /** A section left the frame: free the images no other rendered section (or stylesheet) uses. */
  private releaseAssets(s: RenderedSection) {
    for (const path of s.assets) {
      const n = (this.assetUse.get(path) ?? 1) - 1;
      if (n > 0) { this.assetUse.set(path, n); continue; }
      this.assetUse.delete(path);
      if (this.pinned.has(path)) continue;
      const p = this.assets.get(path);
      this.assets.delete(path);
      p?.then((u) => u && u.startsWith('blob:') && URL.revokeObjectURL(u));
    }
  }

  private async rewriteCss(text: string, path: string): Promise<string> {
    const dir = dirname(path);
    text = text.replace(/@import[^;]*;/gi, '').replace(/@charset[^;]*;/gi, '');
    const found = new Map<string, Promise<string | null>>();
    text.replace(URL_IN_CSS, (m, _q, u) => { if (!found.has(u)) found.set(u, this.assetUrl(dir, u, true)); return m; });
    const resolved = new Map<string, string | null>();
    for (const [u, p] of found) resolved.set(u, await p);
    return text.replace(URL_IN_CSS, (_m, _q, u) => `url("${(resolved.get(u) || 'about:invalid').replace(/"/g, '%22')}")`);
  }

  /** All of the book's stylesheets, in first-use order (they apply to every section). */
  private async bookCss(g: number): Promise<string> {
    const book = this.book!;
    const out: string[] = [];
    const seenPath = new Set<string>(), seenInline = new Set<string>();
    for (const s of book.sections) {
      for (const p of s.cssPaths || []) {
        if (seenPath.has(p) || !book.zip) continue;
        seenPath.add(p);
        const f = book.zip.file(p);
        if (!f) continue;
        try { out.push(await this.rewriteCss(await f.async('string'), p)); } catch { /* unreadable sheet */ }
        if (g !== this.gen) return '';
      }
      if (s.inlineCss && !seenInline.has(s.inlineCss)) {
        seenInline.add(s.inlineCss);
        out.push(await this.rewriteCss(s.inlineCss, s.path || ''));
      }
    }
    return out.join('\n');
  }

  /** Point the section's images at blob URLs; returns the asset paths used. */
  private loadImages(el: HTMLElement, secPath: string): string[] {
    const dir = dirname(secPath);
    const g = this.gen;
    const used = new Set<string>();
    for (const node of Array.from(el.querySelectorAll('img, image, video[poster]'))) {
      const tag = node.localName;
      const attr = tag === 'img' ? 'src' : tag === 'video' ? 'poster' : (node.hasAttribute('href') ? 'href' : 'xlink:href');
      const raw = node.getAttribute(attr) || node.getAttributeNS('http://www.w3.org/1999/xlink', 'href');
      if (tag === 'img') { node.removeAttribute('srcset'); node.removeAttribute('src'); }
      else if (tag === 'video') node.removeAttribute('poster');
      if (!raw) continue;
      const path = this.assetPath(dir, raw.trim());
      if (path) used.add(path);
      this.assetUrl(dir, raw).then((url) => {
        if (!url || g !== this.gen) return;
        if (tag === 'image') node.setAttributeNS('http://www.w3.org/1999/xlink', 'xlink:href', url);
        else node.setAttribute(attr, url);
      });
    }
    for (const p of used) this.assetUse.set(p, (this.assetUse.get(p) ?? 0) + 1);
    return [...used];
  }

  /* ------------------------------------------------ clean-up marks */
  setMarks(m: MarkOverlay | null) {
    if (!m && !this.marks) return;
    this.marks = m;
    for (const [si, s] of this.secs) this.paintMarks(si, s);
  }

  private paintMarks(si: number, s: RenderedSection) {
    const start = this.book!.sections[si].start;
    const m = this.marks;
    s.spans.forEach((arr, k) => {
      const i = start + k;
      const st = m ? m.state[i] : 0;
      const sel = !!m?.selected && i >= m.selected[0] && i < m.selected[1];
      for (const sp of arr) {
        const had = sp.dataset.mk;
        if (!st && !sel && !had) continue;
        sp.classList.remove('mk1', 'mk2', 'mk3', 'mk4', 'mk5', 'msel');
        if (st) sp.classList.add('mk' + st);
        if (sel) sp.classList.add('msel');
        const title = st ? m!.title(i) : null;
        if (title) sp.title = title; else sp.removeAttribute('title');
        if (st || sel) sp.dataset.mk = '1'; else delete sp.dataset.mk;
      }
    });
  }

  /* ------------------------------------------------ rendering */
  private build(si: number): RenderedSection {
    const book = this.book!, doc = this.doc!;
    const sec = book.sections[si];
    const body = prepareBody(sec.html, true);
    const el = doc.createElement('section');
    el.className = sec.part ? 'focal-sec focal-cont' : 'focal-sec';
    el.dataset.si = String(si);
    const cls = body.getAttribute && body.getAttribute('class');
    if (cls) el.className += ' ' + cls; // so body-class rules (e.g. ".poem p") still match
    for (const child of Array.from(body.childNodes)) el.appendChild(doc.importNode(child, true));
    const res = processWords(el, true);
    if (res.words.length !== sec.count) console.warn('Section word count mismatch', si, res.words.length, sec.count);
    const assets = book.zip ? this.loadImages(el, sec.path) : [];
    const out = { el, spans: res.spans!, assets };
    this.paintMarks(si, out);
    return out;
  }

  private insert(si: number) {
    const book = this.book!;
    if (this.secs.has(si) || si < 0 || si >= book.sections.length) return;
    const s = this.build(si);
    let before: HTMLElement | null = null;
    for (const [k, v] of this.secs) if (k > si && (!before || k < +before.dataset.si!)) before = v.el;
    this.root!.insertBefore(s.el, before);
    this.secs.set(si, s);
  }

  /** Insert above the viewport without moving what's on screen. */
  private insertAbove(si: number) {
    const sc = this.doc!.scrollingElement!;
    const top0 = sc.scrollTop, h0 = sc.scrollHeight;
    this.insert(si);
    const delta = sc.scrollHeight - h0;
    if (delta && Math.abs(sc.scrollTop - top0) < 1) sc.scrollTop = top0 + delta;
  }

  private renderAround(si: number) {
    this.root!.replaceChildren();
    for (const s of this.secs.values()) this.releaseAssets(s);
    this.secs.clear();
    this.cur = [];
    this.insert(si);
    this.insert(si - 1);
    this.insert(si + 1);
  }

  private range(): [number, number] { const k = [...this.secs.keys()]; return [Math.min(...k), Math.max(...k)]; }

  /** Keep about a screen of content above and below the viewport. */
  private fill() {
    if (!this.doc || !this.secs.size) return;
    const sc = this.doc.scrollingElement!, vh = this.frame!.clientHeight || 600;
    for (let guard = 0; guard < 8; guard++) {
      const [first, last] = this.range();
      if (last < this.book!.sections.length - 1 && sc.scrollHeight - sc.scrollTop - vh < vh * 1.5) { this.insert(last + 1); continue; }
      if (first > 0 && sc.scrollTop < vh) { this.insertAbove(first - 1); continue; }
      break;
    }
    this.trim();
  }

  private trim() {
    if (this.secs.size <= MAX_SECTIONS) return;
    const here = this.visibleSection();
    const sc = this.doc!.scrollingElement!;
    while (this.secs.size > MAX_SECTIONS) {
      const [first, last] = this.range();
      const drop = here - first > last - here ? first : last;
      if (Math.abs(drop - here) < 3) break;
      const s = this.secs.get(drop)!;
      if (drop < here) {
        const top0 = sc.scrollTop, h = s.el.offsetHeight + parseFloat(getComputedStyle(s.el).marginTop || '0');
        s.el.remove();
        if (Math.abs(sc.scrollTop - top0) < 1) sc.scrollTop = Math.max(0, top0 - h);
      } else s.el.remove();
      this.releaseAssets(s);
      this.secs.delete(drop);
    }
  }

  /* ------------------------------------------------ position */
  private visibleSection(): number {
    const y = this.doc!.scrollingElement!.scrollTop + 60;
    let best = -1;
    for (const [si, s] of this.secs) if (s.el.offsetTop <= y && si > best) best = si;
    return best >= 0 ? best : this.range()[0];
  }

  /** Word index nearest the top of the view. */
  visibleIndex(): number {
    if (!this.doc || !this.secs.size) return this.index;
    const w = this.doc.documentElement.clientWidth;
    const vh = this.frame!.clientHeight || 600;
    for (const y of [0.12, 0.2, 0.3, 0.45].map((f) => f * vh)) {
      for (const x of [w / 2, w / 3, (2 * w) / 3]) {
        const hit = this.doc.elementFromPoint(x, y);
        const span = hit && hit.closest && hit.closest('.w') as HTMLElement | null;
        if (span) return this.book!.sections[+(span.closest('.focal-sec') as HTMLElement).dataset.si!].start + (+span.dataset.i!);
      }
    }
    return this.book!.sections[this.visibleSection()].start;
  }

  private scrollToEl(target: Element, where: 'top' | 'center', smooth: boolean) {
    const vh = this.frame!.clientHeight || 600;
    const r = target.getBoundingClientRect();
    const top = this.doc!.scrollingElement!.scrollTop + r.top - vh * (where === 'top' ? 0.1 : 0.35);
    this.doc!.scrollingElement!.scrollTo({ top: Math.max(0, top), behavior: smooth ? 'smooth' : 'auto' });
  }

  private ensureVisible(target: Element, smooth: boolean) {
    const vh = this.frame!.clientHeight || 600;
    const r = target.getBoundingClientRect();
    if (r.top < vh * 0.15 || r.bottom > vh * 0.82) this.scrollToEl(target, 'center', smooth);
  }

  private flash(el: Element) {
    if (!el.textContent!.trim() && el.parentElement) el = el.parentElement;
    el.classList.remove('focal-flash');
    void (el as HTMLElement).offsetWidth;
    el.classList.add('focal-flash');
    setTimeout(() => el.classList.remove('focal-flash'), 1700);
  }

  /* ------------------------------------------------ public: follow the reader */
  /** Highlight word i. opts.jump: scroll to it directly (no smooth scroll). */
  show(i: number, opts: { jump?: boolean; smooth?: boolean } = {}) {
    this.index = i;
    if (!this.book) return;
    if (!this.doc) { this.ready?.then((ok) => ok && this.show(this.index, { jump: true })); return; }
    const si = sectionOf(this.book, this.index);
    let fresh = false;
    if (!this.secs.has(si)) {
      if (!this.follow) { this.clearCur(); return; }
      this.renderAround(si);
      fresh = true;
    }
    this.clearCur();
    const sec = this.book.sections[si];
    this.cur = this.secs.get(si)!.spans[this.index - sec.start] || [];
    for (const s of this.cur) s.classList.add('cur');
    if (this.follow) {
      const target = this.cur[0] || this.secs.get(si)!.el;
      if (fresh || opts.jump) this.scrollToEl(target, 'center', false);
      else this.ensureVisible(target, !!opts.smooth);
    }
    this.queueScroll();
  }

  private clearCur() {
    for (const s of this.cur) s.classList.remove('cur');
    this.cur = [];
  }

  setFollow(on: boolean) {
    if (this.follow === on) return;
    this.follow = on;
    this.api.onFollow(on);
    if (on) this.show(this.index, { jump: true });
  }

  /* ------------------------------------------------ public: browse */
  /** Scroll the view (not the reader) to a place in the book. */
  browseTo(where: { index?: number; path?: string; frag?: string }) {
    const book = this.book;
    if (!book) return;
    if (!this.doc) { this.ready?.then((ok) => ok && this.browseTo(where)); return; }
    let si = -1;
    if (where.path != null) { // '' is a real path: a single HTML or text file
      si = sectionOfAnchor(book, where.path, where.frag);
      // no anchor to go by: the part of that file holding the index, if it is one
      if (si >= 0 && !where.frag && where.index != null) {
        const at = sectionOf(book, where.index);
        if (book.sections[at].path === where.path) si = at;
      }
    }
    if (si < 0 && where.index != null) si = sectionOf(book, where.index);
    if (si < 0) return;
    this.setFollow(false);
    if (!this.secs.has(si)) this.renderAround(si);
    const s = this.secs.get(si)!;
    let target: Element | null = null;
    if (where.frag) {
      const q = where.frag.replace(/["\\]/g, '\\$&');
      target = s.el.querySelector(`[id="${q}"], a[name="${q}"]`);
    }
    if (!target && where.index != null && where.index >= book.sections[si].start) {
      const arr = s.spans[where.index - book.sections[si].start];
      target = arr && arr[0];
    }
    if (!target) target = s.el;
    this.scrollToEl(target, 'top', false);
    if (target !== s.el) this.flash(target);
    this.queueScroll();
  }

  /* ------------------------------------------------ events */
  private queueScroll() {
    if (this.scrollQueued) return;
    this.scrollQueued = true;
    requestAnimationFrame(() => {
      this.scrollQueued = false;
      if (!this.doc) return;
      this.fill();
      // following: the view is at the current word, no need to hit-test for it on every word
      const at = this.follow ? this.index : this.visibleIndex();
      if (at !== this.lastLocation) { this.lastLocation = at; this.api.onLocation(at); }
    });
  }

  private userScrolled = () => { if (this.follow) this.setFollow(false); };

  private onClick = (e: MouseEvent) => {
    const t = e.target as Element;
    const book = this.book!;
    const a = t.closest && t.closest('a[href]');
    if (a) {
      e.preventDefault();
      const href = a.getAttribute('href') || '';
      if (/^(https?:|mailto:)/i.test(href)) { window.open(href, '_blank', 'noopener'); return; }
      const secEl = a.closest('.focal-sec') as HTMLElement | null;
      const from = secEl ? book.sections[+secEl.dataset.si!] : null;
      if (!from) return;
      const frag = fragmentOf(href);
      const path = href.startsWith('#') ? from.path : resolvePath(dirname(from.path), href);
      this.browseTo({ path, frag, index: book.resolveHref ? book.resolveHref(from.path, href) : undefined });
      return;
    }
    const w = t.closest && t.closest('.w') as HTMLElement | null;
    if (w) {
      const si = +(w.closest('.focal-sec') as HTMLElement).dataset.si!;
      this.index = book.sections[si].start + (+w.dataset.i!);
      this.follow = true;
      this.api.onFollow(true);
      this.api.onWord(this.index);
    }
  };

  private wire() {
    const doc = this.doc!;
    const win = doc.defaultView!;
    doc.addEventListener('click', this.onClick);
    doc.addEventListener('keydown', (e) => {
      if (/^(PageUp|PageDown)$/.test(e.key)) this.userScrolled();
      this.api.onKey(e);
    });
    doc.addEventListener('wheel', this.userScrolled, { passive: true });
    doc.addEventListener('touchmove', this.userScrolled, { passive: true });
    doc.addEventListener('pointerdown', (e) => {
      if (e.clientX >= doc.documentElement.clientWidth) this.userScrolled(); // scrollbar drag
    });
    win.addEventListener('scroll', () => this.queueScroll(), { passive: true });
    win.addEventListener('resize', () => { if (this.follow && this.cur[0]) this.ensureVisible(this.cur[0], false); this.queueScroll(); });
  }

  /* ------------------------------------------------ look */
  setLook(next: Partial<Look>) {
    const zoomed = next.zoom !== undefined && next.zoom !== this.look.zoom;
    this.look = { ...this.look, ...next };
    if (!this.doc) return;
    if (!zoomed) { this.applyLook(); return; } // colours don't reflow: leave the scroll alone
    const anchorIdx = this.follow ? null : this.visibleIndex();
    this.applyLook();
    if (this.follow && this.cur[0]) this.scrollToEl(this.cur[0], 'center', false);
    else if (anchorIdx != null && this.book) {
      const si = sectionOf(this.book, anchorIdx);
      const arr = this.secs.has(si) && this.secs.get(si)!.spans[anchorIdx - this.book.sections[si].start];
      if (arr && arr[0]) this.scrollToEl(arr[0], 'top', false);
    }
  }

  private applyLook() {
    this.doc!.documentElement.dataset.look = this.look.theme;
    (this.root!.style as any).zoom = this.look.zoom;
  }
}
