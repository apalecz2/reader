/* Book view: the page panel for EPUB / text books.
 *
 * Copied from focal_reader/js/bookview.js. Changes for skip_marker (search "skip_marker"):
 *   api.onBuild(si, spans) after a section renders, sections() to reach rendered spans,
 *   frameDoc() for selections, and the .sk-* mark styles in UI_CSS.
 *
 * Shows the book as published: its own stylesheets, fonts, classes and inline
 * styles, inside an <iframe> so book CSS can't leak into the app (and app CSS
 * can't restyle the book). Book HTML is sanitized (no scripts or handlers) and
 * a Content-Security-Policy in the frame blocks scripts and any network access;
 * images and fonts come from the EPUB as blob: URLs.
 *
 * Sections (spine files) are rendered continuously: the one being read plus
 * its neighbours, with more added as you scroll, so short pieces such as poems
 * or epigraphs between chapters read in place.
 *
 * Words are wrapped with the same walker used to build the reading stream
 * (Words.processWords), so span indices line up with the reader. Text the
 * reader skips (footnote markers etc.) is still shown, just not wrapped.
 *
 * "Follow" mode keeps the current word in view. Scrolling, or browsing with
 * links / chapter controls, turns it off until the reader asks to return.
 */
(function (global) {
  'use strict';

  const { prepareBody, processWords } = global.Words;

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
    html { background: #fff; color-scheme: light; scroll-padding: 12vh 0; }
    #focal-book { max-width: 38em; margin: 0 auto !important; padding: 32px 36px 40vh !important; box-sizing: border-box; }
    .focal-sec { display: flow-root; }
    .focal-sec + .focal-sec { margin-top: 2.5em; padding-top: 2.5em; border-top: 1px solid var(--rule); }
    img, svg { max-width: 100% !important; }
    img { object-fit: contain; }
    a[href] { cursor: pointer; }
    .w { cursor: pointer; border-radius: 2px; }
    .w:hover { background: var(--hover) !important; }
    .w.cur { background: var(--hl) !important; box-shadow: 0 0 0 2px var(--hl); }
    /* skip_marker: proposed (pending), accepted and selected marks */
    .w.sk-p { background: rgba(225, 50, 50, .16); text-decoration: line-through rgba(200, 30, 30, .55); box-shadow: 0 1px 0 rgba(200, 30, 30, .5); }
    .w.sk-a { opacity: .38; text-decoration: line-through; }
    .w.sk-x { box-shadow: 0 1px 0 rgba(30, 140, 60, .45); }
    .w.sk-sel { background: rgba(225, 50, 50, .32) !important; box-shadow: 0 2px 0 rgba(200, 30, 30, .9); opacity: 1; }
    .w.sk-sel.sk-a { background: rgba(0, 0, 0, .1) !important; box-shadow: 0 2px 0 rgba(80, 80, 80, .8); }
    .w.sk-sel.sk-x { background: rgba(30, 140, 60, .14) !important; box-shadow: 0 2px 0 rgba(30, 140, 60, .9); }
    .w.sk-rp { background: rgba(130, 60, 210, .14); text-decoration: underline wavy rgba(120, 50, 200, .7); text-underline-offset: 3px; }
    .w.sk-ra { text-decoration: underline dotted rgba(120, 50, 200, .65); text-underline-offset: 3px; }
    .w.sk-sel.sk-rp, .w.sk-sel.sk-ra { background: rgba(130, 60, 210, .26) !important; box-shadow: 0 2px 0 rgba(120, 50, 200, .9); }
    .w.sk-range { background: rgba(40, 110, 230, .22) !important; }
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
  const MIME = {
    svg: 'image/svg+xml', png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', gif: 'image/gif',
    webp: 'image/webp', avif: 'image/avif', bmp: 'image/bmp',
    otf: 'font/otf', ttf: 'font/ttf', woff: 'font/woff', woff2: 'font/woff2',
  };
  const mimeFor = (path) => MIME[(path.split('.').pop() || '').toLowerCase()] || 'application/octet-stream';
  const MAX_SECTIONS = 10; // rendered at once; far-away ones are dropped as you scroll

  /**
   * @param {HTMLElement} host  element the frame fills
   * @param {object} api
   *   sectionOf(i)        → section index containing word i
   *   onWord(i)           user clicked word i
   *   onFollow(bool)      follow mode changed
   *   onLocation(i)       word index near the top of the view changed
   *   onKey(e)            keydown inside the frame (forward to app shortcuts)
   */
  function create(host, api) {
    let book = null, frame = null, doc = null, root = null, ready = null;
    let gen = 0;                 // bumps on open/close; stale async work checks it
    const secs = new Map();      // si → { el, spans }
    const assets = new Map();    // zip path → Promise<blob URL | null>
    let cur = [];
    let follow = true;
    let index = 0;
    let look = { theme: 'paper', zoom: 1 };
    let scrollQueued = false, lastLocation = -1;

    /* ------------------------------------------------ lifecycle */
    function open(b) {
      close();
      book = b;
      const g = ++gen;
      if (!follow) { follow = true; api.onFollow(true); }
      frame = document.createElement('iframe');
      frame.className = 'book-frame';
      frame.title = 'Book page';
      // No sandbox attribute: the app needs to handle clicks/keys inside the frame.
      // Scripts are already stripped by sanitize(), and the CSP blocks any that remain.
      frame.srcdoc = '<!doctype html><html><head><meta charset="utf-8">' +
        `<meta http-equiv="Content-Security-Policy" content="${CSP}">` +
        `<style>${BASE_CSS}</style><style id="focal-book-css"></style><style>${UI_CSS}</style>` +
        '</head><body><main id="focal-book"></main></body></html>';
      host.replaceChildren(frame);
      ready = new Promise((res) => frame.addEventListener('load', res, { once: true })).then(async () => {
        if (g !== gen) return false;
        doc = frame.contentDocument;
        root = doc.getElementById('focal-book');
        if (book.lang) doc.documentElement.lang = book.lang;
        applyLook();
        wire();
        const css = await bookCss(g);
        if (g !== gen) return false;
        doc.getElementById('focal-book-css').textContent = css;
        return true;
      }).catch((err) => { console.error(err); return false; });
      return ready;
    }

    function close() {
      gen++;
      for (const p of assets.values()) p.then((u) => u && u.startsWith('blob:') && URL.revokeObjectURL(u));
      assets.clear();
      secs.clear();
      cur = [];
      if (frame) frame.remove();
      frame = doc = root = ready = null;
      book = null;
      lastLocation = -1;
    }

    /* ------------------------------------------------ assets + CSS */
    function asset(path) {
      if (!assets.has(path)) {
        const f = book.zip && book.zip.file(path);
        assets.set(path, f
          ? f.async('arraybuffer').then((buf) => URL.createObjectURL(new Blob([buf], { type: mimeFor(path) }))).catch(() => null)
          : Promise.resolve(null));
      }
      return assets.get(path);
    }

    /** Resolve a URL from book content to something the frame may load. */
    function assetUrl(baseDir, raw) {
      raw = (raw || '').trim();
      if (!raw) return Promise.resolve(null);
      if (/^data:/i.test(raw) || raw.startsWith('#')) return Promise.resolve(raw);
      if (/^[a-z][a-z0-9+.-]*:/i.test(raw) || raw.startsWith('//')) return Promise.resolve(null); // no network
      const frag = raw.includes('#') ? raw.slice(raw.indexOf('#')) : '';
      return asset(global.Loaders.resolvePath(baseDir, raw)).then((u) => (u ? u + frag : null));
    }

    async function rewriteCss(text, path) {
      const dir = global.Loaders.dirname(path);
      text = text.replace(/@import[^;]*;/gi, '').replace(/@charset[^;]*;/gi, '');
      const found = new Map();
      text.replace(URL_IN_CSS, (m, q, u) => { if (!found.has(u)) found.set(u, assetUrl(dir, u)); return m; });
      const resolved = new Map();
      for (const [u, p] of found) resolved.set(u, await p);
      return text.replace(URL_IN_CSS, (m, q, u) => `url("${(resolved.get(u) || 'about:invalid').replace(/"/g, '%22')}")`);
    }

    /** All of the book's stylesheets, in first-use order (they apply to every section). */
    async function bookCss(g) {
      const out = [];
      const seenPath = new Set(), seenInline = new Set();
      for (const s of book.sections) {
        for (const p of s.cssPaths || []) {
          if (seenPath.has(p) || !book.zip) continue;
          seenPath.add(p);
          const f = book.zip.file(p);
          if (!f) continue;
          try { out.push(await rewriteCss(await f.async('string'), p)); } catch (_) { /* unreadable sheet */ }
          if (g !== gen) return '';
        }
        if (s.inlineCss && !seenInline.has(s.inlineCss)) {
          seenInline.add(s.inlineCss);
          out.push(await rewriteCss(s.inlineCss, s.path || ''));
        }
      }
      return out.join('\n');
    }

    function loadImages(el, secPath) {
      const dir = global.Loaders.dirname(secPath);
      const g = gen;
      for (const node of el.querySelectorAll('img, image, video[poster]')) {
        const tag = node.localName;
        const attr = tag === 'img' ? 'src' : tag === 'video' ? 'poster' : (node.hasAttribute('href') ? 'href' : 'xlink:href');
        const raw = node.getAttribute(attr) || node.getAttributeNS('http://www.w3.org/1999/xlink', 'href');
        if (tag === 'img') { node.removeAttribute('srcset'); node.removeAttribute('src'); }
        else if (tag === 'video') node.removeAttribute('poster');
        if (!raw) continue;
        assetUrl(dir, raw).then((url) => {
          if (!url || g !== gen) return;
          if (tag === 'image') node.setAttributeNS('http://www.w3.org/1999/xlink', 'xlink:href', url);
          else node.setAttribute(attr, url);
        });
      }
    }

    /* ------------------------------------------------ rendering */
    function build(si) {
      const sec = book.sections[si];
      const body = prepareBody(sec.html, true);
      const el = doc.createElement('section');
      el.className = 'focal-sec';
      el.dataset.si = si;
      const cls = body.getAttribute && body.getAttribute('class');
      if (cls) el.className += ' ' + cls; // so body-class rules (e.g. ".poem p") still match
      for (const child of Array.from(body.childNodes)) el.appendChild(doc.importNode(child, true));
      const res = processWords(el, true);
      if (res.words.length !== sec.count) console.warn('Section word count mismatch', si, res.words.length, sec.count);
      if (book.zip) loadImages(el, sec.path);
      if (api.onBuild) api.onBuild(si, res.spans); // skip_marker
      return { el, spans: res.spans };
    }

    function insert(si) {
      if (secs.has(si) || si < 0 || si >= book.sections.length) return;
      const s = build(si);
      let before = null;
      for (const [k, v] of secs) if (k > si && (!before || k < +before.dataset.si)) before = v.el;
      root.insertBefore(s.el, before);
      secs.set(si, s);
    }

    /** Insert above the viewport without moving what's on screen. */
    function insertAbove(si) {
      const sc = doc.scrollingElement;
      const top0 = sc.scrollTop, h0 = sc.scrollHeight;
      insert(si);
      const delta = sc.scrollHeight - h0;
      // the browser's scroll anchoring usually compensates; do it ourselves if it didn't
      if (delta && Math.abs(sc.scrollTop - top0) < 1) sc.scrollTop = top0 + delta;
    }

    function renderAround(si) {
      root.replaceChildren();
      secs.clear();
      cur = [];
      insert(si);
      insert(si - 1);
      insert(si + 1);
    }

    const range = () => { const k = [...secs.keys()]; return [Math.min(...k), Math.max(...k)]; };

    /** Keep about a screen of content above and below the viewport. */
    function fill() {
      if (!doc || !secs.size) return;
      const sc = doc.scrollingElement, vh = frame.clientHeight || 600;
      for (let guard = 0; guard < 8; guard++) {
        const [first, last] = range();
        if (last < book.sections.length - 1 && sc.scrollHeight - sc.scrollTop - vh < vh * 1.5) { insert(last + 1); continue; }
        if (first > 0 && sc.scrollTop < vh) { insertAbove(first - 1); continue; }
        break;
      }
      trim();
    }

    function trim() {
      if (secs.size <= MAX_SECTIONS) return;
      const here = visibleSection();
      const sc = doc.scrollingElement;
      while (secs.size > MAX_SECTIONS) {
        const [first, last] = range();
        const drop = here - first > last - here ? first : last;
        if (Math.abs(drop - here) < 3) break;
        const s = secs.get(drop);
        if (drop < here) {
          const top0 = sc.scrollTop, h = s.el.offsetHeight + parseFloat(getComputedStyle(s.el).marginTop || 0);
          s.el.remove();
          if (Math.abs(sc.scrollTop - top0) < 1) sc.scrollTop = Math.max(0, top0 - h);
        } else s.el.remove();
        secs.delete(drop);
      }
    }

    /* ------------------------------------------------ position */
    function visibleSection() {
      const y = doc.scrollingElement.scrollTop + 60;
      let best = -1;
      for (const [si, s] of secs) if (s.el.offsetTop <= y && si > best) best = si;
      return best >= 0 ? best : range()[0];
    }

    /** Word index nearest the top of the view (for the chapter label). */
    function visibleIndex() {
      if (!doc || !secs.size) return index;
      const w = doc.documentElement.clientWidth;
      const vh = frame.clientHeight || 600;
      // start just below where browseTo() places a target (10% down)
      for (const y of [0.12, 0.2, 0.3, 0.45].map((f) => f * vh)) {
        for (const x of [w / 2, w / 3, (2 * w) / 3]) {
          const hit = doc.elementFromPoint(x, y);
          const span = hit && hit.closest && hit.closest('.w');
          if (span) return book.sections[+span.closest('.focal-sec').dataset.si].start + (+span.dataset.i);
        }
      }
      return book.sections[visibleSection()].start;
    }

    function scrollToEl(target, where, smooth) {
      const vh = frame.clientHeight || 600;
      const r = target.getBoundingClientRect();
      const top = doc.scrollingElement.scrollTop + r.top - vh * (where === 'top' ? 0.1 : 0.35);
      doc.scrollingElement.scrollTo({ top: Math.max(0, top), behavior: smooth ? 'smooth' : 'auto' });
    }

    function ensureVisible(target, smooth) {
      const vh = frame.clientHeight || 600;
      const r = target.getBoundingClientRect();
      if (r.top < vh * 0.15 || r.bottom > vh * 0.82) scrollToEl(target, 'center', smooth);
    }

    function flash(el) {
      if (!el.textContent.trim() && el.parentElement) el = el.parentElement;
      el.classList.remove('focal-flash');
      void el.offsetWidth;
      el.classList.add('focal-flash');
      setTimeout(() => el.classList.remove('focal-flash'), 1700);
    }

    /* ------------------------------------------------ public: follow the reader */
    /** Highlight word i. opts.jump: scroll to it directly (no smooth scroll). */
    function show(i, opts = {}) {
      index = i;
      if (!book) return;
      if (!doc) { if (ready) ready.then((ok) => ok && show(index, { jump: true })); return; }
      const si = api.sectionOf(index);
      let fresh = false;
      if (!secs.has(si)) {
        if (!follow) { clearCur(); return; }
        renderAround(si);
        fresh = true;
      }
      clearCur();
      const sec = book.sections[si];
      cur = secs.get(si).spans[index - sec.start] || [];
      for (const s of cur) s.classList.add('cur');
      if (follow) {
        const target = cur[0] || secs.get(si).el;
        if (fresh || opts.jump) scrollToEl(target, 'center', false);
        else ensureVisible(target, opts.smooth);
      }
      queueScroll();
    }

    function clearCur() {
      for (const s of cur) s.classList.remove('cur');
      cur = [];
    }

    function setFollow(on) {
      if (follow === on) return;
      follow = on;
      api.onFollow(on);
      if (on) show(index, { jump: true });
    }

    /* ------------------------------------------------ public: browse */
    /** Scroll the view (not the reader) to a place in the book.
     *  where: { index } and/or { path, frag } */
    function browseTo(where) {
      if (!book) return;
      if (!doc) { if (ready) ready.then((ok) => ok && browseTo(where)); return; }
      let si = -1;
      if (where.path) si = book.sections.findIndex((s) => s.path === where.path);
      if (si < 0 && where.index != null) si = api.sectionOf(where.index);
      if (si < 0) return;
      setFollow(false);
      if (!secs.has(si)) renderAround(si);
      const s = secs.get(si);
      let target = null;
      if (where.frag) {
        const q = where.frag.replace(/["\\]/g, '\\$&');
        target = s.el.querySelector(`[id="${q}"], a[name="${q}"]`);
      }
      if (!target && where.index != null && where.index >= book.sections[si].start) {
        const arr = s.spans[where.index - book.sections[si].start];
        target = arr && arr[0];
      }
      if (!target) target = s.el;
      scrollToEl(target, 'top', false);
      if (target !== s.el) flash(target);
      queueScroll();
    }

    /* ------------------------------------------------ events */
    function queueScroll() {
      if (scrollQueued) return;
      scrollQueued = true;
      requestAnimationFrame(() => {
        scrollQueued = false;
        if (!doc) return;
        fill();
        const at = visibleIndex();
        if (at !== lastLocation) { lastLocation = at; api.onLocation(at); }
      });
    }

    function userScrolled() { if (follow) setFollow(false); }

    function onClick(e) {
      const t = e.target;
      const a = t.closest && t.closest('a[href]');
      if (a) {
        e.preventDefault();
        const href = a.getAttribute('href') || '';
        if (/^(https?:|mailto:)/i.test(href)) { window.open(href, '_blank', 'noopener'); return; }
        const secEl = a.closest('.focal-sec');
        const from = secEl ? book.sections[+secEl.dataset.si] : null;
        if (!from) return;
        const frag = global.Loaders.fragmentOf(href);
        const path = href.startsWith('#') ? from.path : global.Loaders.resolvePath(global.Loaders.dirname(from.path), href);
        browseTo({ path, frag, index: book.resolveHref ? book.resolveHref(from.path, href) : undefined });
        return;
      }
      const w = t.closest && t.closest('.w');
      if (w) {
        const si = +w.closest('.focal-sec').dataset.si;
        index = book.sections[si].start + (+w.dataset.i);
        follow = true;
        api.onFollow(true);
        api.onWord(index);
      }
    }

    function wire() {
      const win = doc.defaultView;
      doc.addEventListener('click', onClick);
      doc.addEventListener('keydown', (e) => {
        if (/^(PageUp|PageDown)$/.test(e.key)) userScrolled();
        api.onKey(e);
      });
      doc.addEventListener('wheel', userScrolled, { passive: true });
      doc.addEventListener('touchmove', userScrolled, { passive: true });
      doc.addEventListener('pointerdown', (e) => {
        if (e.clientX >= doc.documentElement.clientWidth) userScrolled(); // scrollbar drag
      });
      win.addEventListener('scroll', queueScroll, { passive: true });
      win.addEventListener('resize', () => { if (follow && cur[0]) ensureVisible(cur[0], false); queueScroll(); });
    }

    /* ------------------------------------------------ look */
    /** theme: 'paper' | 'sepia' | 'night'; zoom: text scale (1 = book default). */
    function setLook(next) {
      look = Object.assign({}, look, next);
      if (!doc) return;
      const anchorIdx = follow ? null : visibleIndex();
      applyLook();
      if (follow && cur[0]) scrollToEl(cur[0], 'center', false);
      else if (anchorIdx != null) {
        const si = api.sectionOf(anchorIdx);
        const arr = secs.has(si) && secs.get(si).spans[anchorIdx - book.sections[si].start];
        if (arr && arr[0]) scrollToEl(arr[0], 'top', false);
      }
    }

    function applyLook() {
      doc.documentElement.dataset.look = look.theme;
      root.style.zoom = look.zoom;
    }

    return {
      open, close, show, browseTo, setLook, visibleIndex,
      setFollow,
      sections() { return secs; },          // skip_marker
      frameDoc() { return doc; },           // skip_marker
      get following() { return follow; },
      get current() { return cur[0] || null; },
      focus() { if (frame) frame.focus(); },
    };
  }

  global.BookView = { create };
})(window);
