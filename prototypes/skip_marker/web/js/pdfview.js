/* PDF page view with mark overlays: the real page, rendered by pdf.js, with
 * proposed skips drawn on top. Same approach as focal_reader's renderPdfPage /
 * highlightPdf, extended to many marks and click hit-testing.
 */
(function (global) {
  'use strict';

  /**
   * @param {HTMLElement} host  scrollable container
   * @param {object} api
   *   info()            → { state: Uint8Array, at: Int32Array, list: marks[] } (from SkipMap)
   *   selected()        → current mark id or null
   *   range()           → [w0, w1] manual selection or null
   *   onWord(i, event)  user clicked word i
   */
  function create(host, api) {
    let book = null, pageIdx = -1, vp = null, pageEl = null, token = 0, task = null;
    let wordBoxes = []; // [{i, x, y, w, h}] in CSS px for the rendered page

    function open(b) { book = b; pageIdx = -1; host.replaceChildren(); }
    function close() { book = null; host.replaceChildren(); }

    async function showPage(pi, force) {
      if (!book) return;
      pi = Math.max(0, Math.min(book.pages.length - 1, pi));
      if (pi === pageIdx && !force) { drawMarks(); return; }
      pageIdx = pi;
      const my = ++token;
      const page = await book.pdf.getPage(pi + 1);
      if (my !== token) return;
      const avail = Math.max(240, host.clientWidth - 40);
      const base = page.getViewport({ scale: 1 });
      const v = page.getViewport({ scale: Math.min(2.2, avail / base.width) });
      const dpr = Math.min(3, window.devicePixelRatio || 1);
      const canvas = document.createElement('canvas');
      canvas.width = Math.floor(v.width * dpr);
      canvas.height = Math.floor(v.height * dpr);
      if (task) { try { task.cancel(); } catch (_) { /* done */ } }
      task = page.render({ canvasContext: canvas.getContext('2d'), viewport: v, transform: dpr !== 1 ? [dpr, 0, 0, dpr, 0, 0] : null });
      try { await task.promise; } catch (_) { return; }
      if (my !== token) return;
      const wrap = document.createElement('div');
      wrap.className = 'pdf-page';
      wrap.style.width = v.width + 'px';
      wrap.style.height = v.height + 'px';
      wrap.appendChild(canvas);
      wrap.addEventListener('click', onClick);
      const samePage = pageEl && pageEl.dataset.pi === String(pi);
      wrap.dataset.pi = pi;
      host.replaceChildren(wrap);
      if (!samePage) host.scrollTop = 0;
      vp = v;
      pageEl = wrap;
      computeBoxes();
      drawMarks();
    }

    function computeBoxes() {
      wordBoxes = [];
      const pg = book.pages[pageIdx];
      for (let i = pg.start; i < pg.start + pg.count; i++) {
        const r = book.rects[i] || [];
        for (let j = 0; j + 3 < r.length; j += 4) {
          const q = vp.convertToViewportRectangle([r[j], r[j + 1], r[j + 2], r[j + 3]]);
          wordBoxes.push({ i, x: Math.min(q[0], q[2]), y: Math.min(q[1], q[3]), w: Math.abs(q[2] - q[0]), h: Math.abs(q[3] - q[1]) });
        }
      }
    }

    /** Merge boxes of consecutive words with the same look on the same line into one overlay. */
    function drawMarks() {
      if (!pageEl) return;
      for (const d of pageEl.querySelectorAll('.sk')) d.remove();
      const { state, at } = api.info();
      const sel = api.selected();
      const list = api.list();
      const rng = api.range();
      const cls = (i) => {
        if (rng && i >= rng[0] && i < rng[1]) return 'sk-range';
        const s = state[i];
        if (!s) return '';
        const m = list[at[i]];
        const base = ['', 'sk-p', 'sk-a', 'sk-x', 'sk-rp', 'sk-ra'][s];
        return m && m.id === sel ? base + ' sk-sel' : (s === 3 ? '' : base);
      };
      let run = null;
      const flush = () => {
        if (!run) return;
        const d = document.createElement('div');
        d.className = 'sk ' + run.cls;
        d.style.left = run.x - 2 + 'px';
        d.style.top = run.y - 1 + 'px';
        d.style.width = run.x2 - run.x + 4 + 'px';
        d.style.height = run.y2 - run.y + 2 + 'px';
        if (run.mark) d.dataset.mark = run.mark;
        pageEl.appendChild(d);
        run = null;
      };
      for (const b of wordBoxes) {
        const c = cls(b.i);
        if (!c) { flush(); continue; }
        const mark = state[b.i] ? (list[at[b.i]] || {}).id : null;
        const sameLine = run && Math.abs(b.y - run.y) < b.h * 0.5 && b.x >= run.x2 - 2 && b.x - run.x2 < b.h * 2;
        if (run && run.cls === c && run.mark === mark && sameLine) {
          run.x2 = Math.max(run.x2, b.x + b.w);
          run.y = Math.min(run.y, b.y);
          run.y2 = Math.max(run.y2, b.y + b.h);
        } else {
          flush();
          run = { cls: c, mark, x: b.x, y: b.y, x2: b.x + b.w, y2: b.y + b.h };
        }
      }
      flush();
    }

    function onClick(e) {
      const r = pageEl.getBoundingClientRect();
      const x = e.clientX - r.left, y = e.clientY - r.top;
      let best = null, bestD = 8;
      for (const b of wordBoxes) {
        const dx = Math.max(b.x - x, 0, x - (b.x + b.w));
        const dy = Math.max(b.y - y, 0, y - (b.y + b.h));
        const d = Math.hypot(dx, dy);
        if (d < bestD) { bestD = d; best = b; }
      }
      api.onWord(best ? best.i : -1, e);
    }

    /** Show the page holding word i and scroll its first box into view. */
    async function reveal(i) {
      if (!book) return;
      const pi = book.pageOfWord(i);
      await showPage(pi);
      const b = wordBoxes.find((x) => x.i >= i);
      if (b && pageEl) {
        const top = pageEl.offsetTop + b.y - host.clientHeight * 0.35;
        const inView = b.y + pageEl.offsetTop > host.scrollTop + 40 && b.y + pageEl.offsetTop < host.scrollTop + host.clientHeight - 60;
        if (!inView) host.scrollTo({ top: Math.max(0, top), behavior: 'smooth' });
      }
    }

    return {
      open, close, showPage, reveal, refresh: drawMarks,
      get page() { return pageIdx; },
      rerender() { if (pageIdx >= 0) showPage(pageIdx, true); },
    };
  }

  global.PdfView = { create };
})(window);
