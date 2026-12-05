/* Book → blocks: the unit every processor works on.
 *
 * A block covers words [w0, w1) of the reading stream (book.words), and its text is
 * exactly those words joined by single spaces. PDF: lines grouped into paragraphs,
 * with position and size hints. EPUB/HTML: one block per paragraph-level element,
 * with a short HTML context. `repeats` = on how many pages the same text (digits
 * ignored) appears: the strongest header/footer signal.
 */
(function (global) {
  'use strict';

  const PARSER = { name: 'focal-loaders', version: 1 };

  async function fingerprint(file) {
    const buf = await file.arrayBuffer();
    if (global.crypto && crypto.subtle) {
      const h = await crypto.subtle.digest('SHA-256', buf);
      return Array.from(new Uint8Array(h), (b) => b.toString(16).padStart(2, '0')).join('');
    }
    // file:// pages may lack crypto.subtle: a weaker FNV-1a hash of the bytes
    const a = new Uint8Array(buf);
    let h = 0x811c9dc5;
    for (let i = 0; i < a.length; i++) { h ^= a[i]; h = Math.imul(h, 0x01000193) >>> 0; }
    return 'fnv' + h.toString(16) + '-' + a.length;
  }

  const norm = (t) => t.toLowerCase().replace(/\d+/g, '#').replace(/\s+/g, ' ').trim();
  const median = (xs) => { if (!xs.length) return 0; const s = xs.slice().sort((a, b) => a - b); return s[s.length >> 1]; };
  const round = (x, n = 3) => Math.round(x * 10 ** n) / 10 ** n;

  /* ------------------------------------------------------------ PDF */
  async function pdfBlocks(book) {
    const { words, rects, pages } = book;
    const heights = [];
    for (let i = 0; i < rects.length; i += 7) { const r = rects[i]; if (r) heights.push(r[3] - r[1]); }
    const bodyH = median(heights) || 10;
    const blocks = [];
    const small = {};

    for (let pi = 0; pi < pages.length; pi++) {
      const pg = pages[pi];
      if (!pg.count) continue;
      const page = await book.pdf.getPage(pi + 1);
      const [vx0, vy0, , vy1] = page.view;
      const ph = (vy1 - vy0) || 792;
      const ny = (y) => Math.min(1, Math.max(0, (vy1 - y) / ph));

      // 1. lines
      const lines = [];
      let line = null, prev = null;
      for (let i = pg.start; i < pg.start + pg.count; i++) {
        const r = rects[i];
        const x0 = r[0], y0 = r[1], y1 = r[3], h = y1 - y0;
        const lx1 = r[r.length - 2], ly0 = r[r.length - 3];
        let fresh = !line;
        if (prev) {
          const tol = 0.5 * Math.max(h, prev.h);
          if (Math.abs(y0 - prev.y0) > tol) fresh = true;            // new line
          else if (x0 - prev.x1 > 2.5 * Math.max(h, prev.h)) fresh = true; // wide gap: separate field
          else if (x0 < prev.x1 - 3 * h) fresh = true;                // jumped back: new column
        }
        if (fresh) { line = { w0: i, w1: i, top: -Infinity, bottom: Infinity, x0, x1: x0, hs: [], y0s: [] }; lines.push(line); }
        line.w1 = i + 1;
        line.top = Math.max(line.top, y1);
        line.bottom = Math.min(line.bottom, y0);
        line.x1 = Math.max(line.x1, lx1);
        line.x0 = Math.min(line.x0, x0);
        line.hs.push(h);
        line.y0s.push(y0);
        prev = { y0: ly0, x1: lx1, h };
      }
      page.cleanup();

      // superscript note markers: small, raised words (sent as hints for the rules)
      for (const ln of lines) {
        const lh = median(ln.hs), ly = median(ln.y0s);
        for (let i = ln.w0; i < ln.w1; i++) {
          const r = rects[i], h = r[3] - r[1];
          if (h < 0.8 * lh && r[1] > ly + 0.2 * lh && /^(\d{1,3}|[*†‡§¶]{1,3})$/.test(words[i])) small[i] = round(h / lh, 2);
        }
      }

      // 2. paragraphs: consecutive lines with the same size and normal line spacing
      let cur = null;
      for (const ln of lines) {
        ln.h = median(ln.hs);
        const yTop = ny(ln.top), yBot = ny(ln.bottom);
        const edge = yTop < 0.09 || yBot > 0.91;
        // header/footer lines usually differ in size or spacing, so the checks below keep them apart
        if (cur && !(edge && cur.edge && ln.h < 0.9 * cur.h)) {
          const gap = cur.last.bottom - ln.top;
          const sameSize = Math.abs(ln.h - cur.h) / cur.h < 0.15;
          const reachedEdge = cur.last.x1 >= cur.maxX1 - 2.5 * cur.h; // previous line wasn't a short paragraph end
          if (gap < 0.9 * cur.h && gap > -cur.h && sameSize && reachedEdge) {
            cur.w1 = ln.w1; cur.last = ln; cur.y2 = yBot; cur.lines++;
            cur.maxX1 = Math.max(cur.maxX1, ln.x1);
            continue;
          }
        }
        cur = { w0: ln.w0, w1: ln.w1, page: pi + 1, y: yTop, y2: yBot, h: ln.h, last: ln, maxX1: ln.x1, lines: 1, edge };
        blocks.push(cur);
      }
      if (pi % 10 === 9) await new Promise((r) => setTimeout(r, 0));
    }
    return {
      small,
      blocks: blocks.map((b) => ({
        w0: b.w0, w1: b.w1, kind: b.lines > 1 ? 'p' : 'line', page: b.page,
        y: round(b.y), y2: round(b.y2), size: round(b.h / bodyH, 2),
      })),
    };
  }

  /* ------------------------------------------------------------ EPUB / HTML */
  const KIND = { h1: 'h', h2: 'h', h3: 'h', h4: 'h', h5: 'h', h6: 'h', li: 'li', figcaption: 'fig', caption: 'fig',
    pre: 'pre', code: 'pre', td: 'cell', th: 'cell', dt: 'li', dd: 'li' };
  const BLOCKISH = /^(p|h[1-6]|li|figcaption|caption|pre|td|th|blockquote|div|dt|dd|aside|section|nav|header|footer|figure|table|body)$/;

  function describe(el) {
    let kind = 'p';
    let e = el;
    while (e && e.nodeType === 1) {
      const t = (e.localName || '').toLowerCase();
      if (KIND[t]) { kind = KIND[t]; break; }
      if (BLOCKISH.test(t)) break;
      e = e.parentElement;
    }
    const parts = [];
    e = el.parentElement;
    for (let depth = 0; e && depth < 4 && parts.length < 3; depth++, e = e.parentElement) {
      const t = (e.localName || '').toLowerCase();
      if (t === 'body') break;
      const type = e.getAttribute('epub:type') || e.getAttribute('role') || '';
      const cls = ((e.getAttribute('class') || '').split(/\s+/)[0] || '').slice(0, 16);
      if (type || (cls && !/^(calibre|c\d|s\d|p\d|para|text|body)/i.test(cls)) || /^(aside|nav|footer|header|figure|table|pre|blockquote)$/.test(t)) {
        parts.unshift(t + (type ? `[${type.slice(0, 20)}]` : '') + (cls ? '.' + cls : ''));
      }
    }
    return { kind, ctx: parts.join(' > ').slice(0, 70) };
  }

  function htmlBlocks(book) {
    const { flags } = book;
    const blocks = [];
    book.sections.forEach((sec, si) => {
      if (!sec.count) return;
      const body = global.Words.prepareBody(sec.html);
      const res = global.Words.processWords(body, true);
      if (res.words.length !== sec.count) console.warn('section word count mismatch', si);
      let start = 0;
      for (let k = 0; k < sec.count; k++) {
        const end = (flags[sec.start + k] & 1) || k === sec.count - 1;
        if (!end) continue;
        const span = res.spans[start] && res.spans[start][0];
        const d = span ? describe(span) : { kind: 'p', ctx: '' };
        let link = !!span;
        for (let j = start; j <= k && link; j++) {
          const sp = res.spans[j] && res.spans[j][0];
          if (!sp || !sp.closest('a[href]')) link = false;
        }
        blocks.push({ w0: sec.start + start, w1: sec.start + k + 1, kind: link ? 'link' : d.kind, page: si + 1, ctx: d.ctx });
        start = k + 1;
      }
    });
    return { blocks, small: {} };
  }

  /* ------------------------------------------------------------ entry */
  async function build(book, fp) {
    const { blocks, small } = book.kind === 'pdf' ? await pdfBlocks(book) : htmlBlocks(book);
    const seen = new Map(); // normalized text → Set(pages)
    blocks.forEach((b, i) => {
      b.id = i + 1;
      b.text = book.words.slice(b.w0, b.w1).join(' ');
      if (b.text.length <= 120) {
        const k = norm(b.text);
        if (!seen.has(k)) seen.set(k, new Set());
        seen.get(k).add(b.page);
      }
    });
    for (const b of blocks) {
      const s = b.text.length <= 120 && seen.get(norm(b.text));
      b.repeats = s ? s.size : 1;
      if (!b.ctx) delete b.ctx;
    }
    return {
      version: 1, parser: PARSER, kind: book.kind, title: book.title, fingerprint: fp,
      nWords: book.words.length, pages: book.kind === 'pdf' ? book.pages.length : book.sections.length,
      blocks, small,
    };
  }

  global.Blocks = { build, fingerprint, PARSER };
})(window);
