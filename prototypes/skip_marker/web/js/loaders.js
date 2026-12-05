/* Book loaders. Each returns a common Book shape:
 *
 *   {
 *     kind: 'html' | 'pdf',
 *     title, author,
 *     words: string[],          // the RSVP stream
 *     flags: Uint8Array,        // bit 1 = paragraph end
 *     toc: [{label, depth, wordIndex}],
 *     // kind 'html' (EPUB / TXT / HTML):
 *     sections: [{start, count, html, path, anchors}],
 *     zip?: JSZip,
 *     // kind 'pdf':
 *     pages: [{start, count}], rects: number[][], pdf: PDFDocumentProxy
 *   }
 */
(function (global) {
  'use strict';
  const { prepareBody, processWords, escapeHTML } = global.Words;

  const yieldUI = () => new Promise((r) => setTimeout(r, 0));

  /* ------------------------------------------------------------ paths */
  function dirname(p) {
    const i = p.lastIndexOf('/');
    return i < 0 ? '' : p.slice(0, i + 1);
  }
  function resolvePath(baseDir, rel) {
    if (!rel) return baseDir;
    let path = rel.split('#')[0].split('?')[0];
    try { path = decodeURIComponent(path); } catch (_) { /* keep raw */ }
    const parts = (path.startsWith('/') ? path.slice(1) : baseDir + path).split('/');
    const out = [];
    for (const seg of parts) {
      if (seg === '..') out.pop();
      else if (seg !== '.' && seg !== '') out.push(seg);
    }
    return out.join('/');
  }
  function fragmentOf(href) {
    const i = (href || '').indexOf('#');
    if (i < 0) return '';
    try { return decodeURIComponent(href.slice(i + 1)); } catch (_) { return href.slice(i + 1); }
  }
  function parseXML(text) {
    return new DOMParser().parseFromString(text, 'application/xml');
  }
  function byTag(root, name) {
    return Array.from(root.getElementsByTagNameNS('*', name));
  }
  function cleanLabel(s) {
    return (s || '').replace(/\s+/g, ' ').trim();
  }

  /** Concatenate per-section results into one stream. */
  function buildHtmlBook(base, sectionsRaw, onProgress) {
    return (async () => {
      const words = [];
      const flagList = [];
      const sections = [];
      for (let i = 0; i < sectionsRaw.length; i++) {
        const s = sectionsRaw[i];
        const body = prepareBody(s.html);
        const res = processWords(body, false);
        // stylesheets referenced from <head>: linked paths resolved later, inline parsed now
        const doc = body.ownerDocument;
        const cssPaths = [];
        const sizeRules = [];
        for (const l of Array.from(doc.getElementsByTagNameNS('*', 'link'))) {
          const href = l.getAttribute('href');
          if (href && /stylesheet/i.test(l.getAttribute('rel') || '')) cssPaths.push(resolvePath(dirname(s.path || ''), href));
        }
        let inlineCss = '';
        for (const st of Array.from(doc.getElementsByTagNameNS('*', 'style'))) {
          sizeRules.push(...global.Words.extractSizeRules(st.textContent));
          inlineCss += st.textContent + '\n';
        }
        sections.push({ start: words.length, count: res.words.length, html: s.html, path: s.path || '', anchors: res.anchors, firstHeading: firstHeading(body), cssPaths, sizeRules, inlineCss });
        for (let j = 0; j < res.words.length; j++) { words.push(res.words[j]); flagList.push(res.flags[j]); }
        if (onProgress) onProgress((i + 1) / sectionsRaw.length);
        if (i % 4 === 3) await yieldUI();
      }
      return Object.assign(base, { kind: 'html', words, flags: Uint8Array.from(flagList), sections });
    })();
  }

  function firstHeading(body) {
    for (const t of ['h1', 'h2', 'h3']) {
      const h = body.getElementsByTagNameNS('*', t)[0];
      if (h && cleanLabel(h.textContent)) return cleanLabel(h.textContent).slice(0, 80);
    }
    return '';
  }

  /* ------------------------------------------------------------ EPUB */
  async function loadEpub(file, onProgress) {
    const zip = await global.JSZip.loadAsync(file);
    const lowerMap = {};
    zip.forEach((p) => { lowerMap[p.toLowerCase()] = p; });
    const getFile = (p) => zip.file(p) || (lowerMap[p.toLowerCase()] && zip.file(lowerMap[p.toLowerCase()]));
    const readText = async (p) => { const f = getFile(p); return f ? f.async('string') : null; };

    const containerXml = await readText('META-INF/container.xml');
    if (!containerXml) throw new Error('Not a valid EPUB (missing META-INF/container.xml).');
    const rootfile = byTag(parseXML(containerXml), 'rootfile')[0];
    const opfPath = rootfile && rootfile.getAttribute('full-path');
    if (!opfPath) throw new Error('EPUB has no package document.');
    const opfText = await readText(opfPath);
    if (!opfText) throw new Error('EPUB package document not found: ' + opfPath);
    const opf = parseXML(opfText);
    const opfDir = dirname(opfPath);

    const title = cleanLabel((byTag(opf, 'title')[0] || {}).textContent) || file.name.replace(/\.epub$/i, '');
    const author = cleanLabel((byTag(opf, 'creator')[0] || {}).textContent);

    const manifest = {};
    for (const it of byTag(opf, 'item')) {
      manifest[it.getAttribute('id')] = {
        id: it.getAttribute('id'),
        path: resolvePath(opfDir, it.getAttribute('href')),
        type: it.getAttribute('media-type') || '',
        props: it.getAttribute('properties') || '',
      };
    }
    const spineEl = byTag(opf, 'spine')[0];
    const spineItems = byTag(opf, 'itemref')
      .map((r) => manifest[r.getAttribute('idref')])
      .filter((m) => m && /html|xml/i.test(m.type) && !/ncx/i.test(m.type));
    if (!spineItems.length) throw new Error('EPUB has no readable chapters.');

    const raw = [];
    for (let i = 0; i < spineItems.length; i++) {
      const html = (await readText(spineItems[i].path)) || '';
      raw.push({ html, path: spineItems[i].path });
      onProgress && onProgress(0.4 * (i + 1) / spineItems.length);
    }
    const lang = cleanLabel((byTag(opf, 'language')[0] || {}).textContent);
    const book = await buildHtmlBook({ title, author, zip, lang }, raw, (f) => onProgress && onProgress(0.4 + 0.55 * f));

    // cover image: EPUB3 "cover-image" property, EPUB2 <meta name="cover">, or an image named like a cover
    const items = Object.values(manifest);
    let cover = items.find((m) => /\bcover-image\b/.test(m.props));
    if (!cover) {
      const meta = byTag(opf, 'meta').find((m) => m.getAttribute('name') === 'cover');
      if (meta) cover = manifest[meta.getAttribute('content')];
    }
    if (!cover || !/^image\//.test(cover.type)) cover = items.find((m) => /^image\//.test(m.type) && /cover/i.test(m.id + ' ' + m.path));
    book.coverPath = cover && /^image\//.test(cover.type) ? cover.path : null;

    // sizing rules from the book's linked stylesheets (so images keep their intended size)
    const cssCache = new Map();
    for (const s of book.sections) {
      const linked = [];
      for (const p of s.cssPaths) {
        if (!cssCache.has(p)) cssCache.set(p, global.Words.extractSizeRules((await readText(p)) || ''));
        linked.push(...cssCache.get(p));
      }
      s.sizeRules = linked.concat(s.sizeRules); // inline <style> comes after links
    }

    // ---- table of contents
    const pathToSection = {};
    book.sections.forEach((s, i) => { if (!(s.path in pathToSection)) pathToSection[s.path] = i; });
    const target = (path, frag) => {
      const si = pathToSection[path];
      if (si === undefined) return -1;
      const s = book.sections[si];
      const local = frag && s.anchors[frag] !== undefined ? s.anchors[frag] : 0;
      return Math.min(s.start + local, Math.max(0, book.words.length - 1));
    };
    book.resolveHref = (fromPath, href) => target(resolvePath(dirname(fromPath), href), fragmentOf(href));

    let entries = [];
    const navItem = Object.values(manifest).find((m) => /\bnav\b/.test(m.props));
    if (navItem) {
      const navText = await readText(navItem.path);
      if (navText) entries = parseNavToc(navText, dirname(navItem.path));
    }
    if (!entries.length) {
      const tocId = spineEl && spineEl.getAttribute('toc');
      const ncx = (tocId && manifest[tocId]) || Object.values(manifest).find((m) => /ncx/i.test(m.type));
      if (ncx) {
        const ncxText = await readText(ncx.path);
        if (ncxText) entries = parseNcxToc(ncxText, dirname(ncx.path));
      }
    }
    book.toc = entries
      .map((e) => ({ label: e.label, depth: e.depth, wordIndex: target(e.path, e.frag) }))
      .filter((e) => e.wordIndex >= 0 && e.label);
    if (!book.toc.length) book.toc = sectionToc(book);
    onProgress && onProgress(1);
    return book;
  }

  function parseNavToc(text, baseDir) {
    const doc = new DOMParser().parseFromString(text, 'application/xhtml+xml');
    const d = doc.getElementsByTagName('parsererror').length ? new DOMParser().parseFromString(text, 'text/html') : doc;
    const navs = byTag(d, 'nav');
    const isToc = (n) => /toc/.test(n.getAttributeNS('http://www.idpf.org/2007/ops', 'type') || n.getAttribute('epub:type') || n.getAttribute('role') || '');
    const nav = navs.find(isToc) || navs[0];
    if (!nav) return [];
    const out = [];
    const walk = (ol, depth) => {
      for (const li of Array.from(ol.children)) {
        if ((li.localName || '').toLowerCase() !== 'li') continue;
        const a = Array.from(li.children).find((c) => /^(a|span)$/i.test(c.localName));
        if (a) {
          const href = a.getAttribute('href');
          if (href) out.push({ label: cleanLabel(a.textContent), depth, path: resolvePath(baseDir, href), frag: fragmentOf(href) });
        }
        const sub = Array.from(li.children).find((c) => /^ol$/i.test(c.localName));
        if (sub) walk(sub, depth + (a && a.getAttribute('href') ? 1 : 0));
      }
    };
    const ol = Array.from(nav.children).find((c) => /^ol$/i.test(c.localName)) || byTag(nav, 'ol')[0];
    if (ol) walk(ol, 0);
    return out;
  }

  function parseNcxToc(text, baseDir) {
    const doc = parseXML(text);
    const navMap = byTag(doc, 'navMap')[0];
    if (!navMap) return [];
    const out = [];
    const walk = (parent, depth) => {
      for (const np of Array.from(parent.children)) {
        if (np.localName !== 'navPoint') continue;
        const label = cleanLabel((byTag(np, 'text')[0] || {}).textContent);
        const content = Array.from(np.children).find((c) => c.localName === 'content');
        const src = content && content.getAttribute('src');
        if (src) out.push({ label, depth, path: resolvePath(baseDir, src), frag: fragmentOf(src) });
        walk(np, depth + 1);
      }
    };
    walk(navMap, 0);
    return out;
  }

  function sectionToc(book) {
    return book.sections
      .map((s, i) => ({ label: s.firstHeading || `Section ${i + 1}`, depth: 0, wordIndex: s.start, count: s.count }))
      .filter((e) => e.count > 0)
      .map(({ label, depth, wordIndex }) => ({ label, depth, wordIndex }));
  }

  /* ------------------------------------------------------- Plain text */
  const HEADING_RE = /^(chapter|part|book|prologue|epilogue|introduction|preface|foreword|afterword|appendix)\b[^\n]{0,70}$|^[IVXLCDM]{1,7}\.?$|^\d{1,3}\.?$/i;

  async function loadText(text, title, onProgress) {
    text = text.replace(/\r\n?/g, '\n');
    const hasBlankLines = /\n\s*\n/.test(text);
    const blocks = (hasBlankLines ? text.split(/\n\s*\n/) : text.split('\n'))
      .map((b) => b.replace(/\s*\n\s*/g, ' ').trim())
      .filter(Boolean);

    const sections = [];
    let cur = null;
    let detected = false;
    const flush = () => { if (cur && cur.parts.length) sections.push(cur); };
    for (const b of blocks) {
      const isHeading = b.length < 80 && HEADING_RE.test(b);
      if (isHeading) {
        detected = true;
        flush();
        cur = { label: b, parts: [`<h2>${escapeHTML(b)}</h2>`], words: 0 };
        continue;
      }
      if (!cur) cur = { label: '', parts: [], words: 0 };
      cur.parts.push(`<p>${escapeHTML(b)}</p>`);
      cur.words += b.split(/\s+/).length;
      // keep the page view snappy when no chapters exist
      if (!detected && cur.words > 4000) { flush(); cur = null; }
    }
    flush();
    const raw = sections.map((s) => ({ html: `<html><body>${s.parts.join('\n')}</body></html>` }));
    const book = await buildHtmlBook({ title, author: '' }, raw, onProgress);
    book.toc = detected
      ? sections.map((s, i) => ({ label: s.label || 'Opening', depth: 0, wordIndex: book.sections[i].start }))
      : book.sections.map((s, i) => ({ label: `Part ${i + 1}`, depth: 0, wordIndex: s.start }));
    book.toc = book.toc.filter((e, i) => book.sections[i].count > 0);
    return book;
  }

  async function loadHtmlFile(text, title, onProgress) {
    const book = await buildHtmlBook({ title, author: '' }, [{ html: text }], onProgress);
    const body = prepareBody(text);
    const s = book.sections[0];
    const toc = [];
    for (const h of Array.from(body.querySelectorAll('h1,h2,h3'))) {
      const id = h.getAttribute('id');
      if (id && s.anchors[id] !== undefined) toc.push({ label: cleanLabel(h.textContent), depth: +h.localName[1] - 1, wordIndex: s.anchors[id] });
    }
    book.toc = toc.length ? toc : [{ label: title, depth: 0, wordIndex: 0 }];
    return book;
  }

  /* ------------------------------------------------------------- PDF */
  async function loadPdf(file, onProgress) {
    const pdfjsLib = global.pdfjsLib;
    const data = new Uint8Array(await file.arrayBuffer());
    const pdf = await pdfjsLib.getDocument({ data }).promise;
    let title = file.name.replace(/\.pdf$/i, '');
    let author = '';
    try {
      const meta = await pdf.getMetadata();
      if (meta && meta.info) {
        if (cleanLabel(meta.info.Title)) title = cleanLabel(meta.info.Title);
        author = cleanLabel(meta.info.Author);
      }
    } catch (_) { /* no metadata */ }

    const measure = document.createElement('canvas').getContext('2d');
    const words = [];
    const flags = [];
    const rects = [];
    const pages = [];

    for (let p = 1; p <= pdf.numPages; p++) {
      const page = await pdf.getPage(p);
      const tc = await page.getTextContent();
      const start = words.length;
      extractPdfWords(tc, measure, words, flags, rects);
      pages.push({ start, count: words.length - start });
      page.cleanup();
      onProgress && onProgress(0.95 * p / pdf.numPages);
      if (p % 5 === 0) await yieldUI();
    }

    const book = { kind: 'pdf', title, author, words, flags: Uint8Array.from(flags), rects, pages, pdf, toc: [] };
    book.pageOfWord = (i) => {
      let lo = 0, hi = pages.length - 1;
      while (lo < hi) {
        const mid = (lo + hi + 1) >> 1;
        if (pages[mid].start <= i) lo = mid; else hi = mid - 1;
      }
      return lo;
    };

    try {
      const outline = await pdf.getOutline();
      if (outline && outline.length) book.toc = await flattenOutline(pdf, book, outline, 0);
    } catch (e) { console.warn('Outline failed', e); }
    if (!book.toc.length) {
      book.toc = pages.map((pg, i) => ({ label: `Page ${i + 1}`, depth: 0, wordIndex: pg.start, page: i }))
        .filter((e, i) => pages[i].count > 0);
      book.tocIsPages = true;
    }
    onProgress && onProgress(1);
    return book;
  }

  async function flattenOutline(pdf, book, items, depth) {
    const out = [];
    for (const it of items) {
      try {
        let dest = it.dest;
        if (typeof dest === 'string') dest = await pdf.getDestination(dest);
        if (Array.isArray(dest) && dest.length) {
          const ref = dest[0];
          const pageIndex = typeof ref === 'object' && ref !== null ? await pdf.getPageIndex(ref) : +ref;
          const pg = book.pages[pageIndex];
          if (pg) {
            let wi = pg.start;
            // XYZ destinations carry a top coordinate: start at first word below it
            if (dest[1] && dest[1].name === 'XYZ' && typeof dest[3] === 'number') {
              for (let k = pg.start; k < pg.start + pg.count; k++) {
                const r = book.rects[k];
                if (r && r[1] <= dest[3]) { wi = k; break; } // word's bottom is below the target top
              }
            }
            if (pg.count === 0) { // empty page (e.g. image): next page with words
              let n = pageIndex;
              while (n < book.pages.length - 1 && book.pages[n].count === 0) n++;
              wi = book.pages[n].start;
            }
            out.push({ label: cleanLabel(it.title), depth, wordIndex: Math.min(wi, book.words.length - 1) });
          }
        }
      } catch (e) { /* unresolved destination; skip */ }
      if (it.items && it.items.length) out.push(...(await flattenOutline(pdf, book, it.items, depth + 1)));
    }
    return out;
  }

  /** Turn pdf.js text items into words + bounding boxes (PDF user space). */
  function extractPdfWords(tc, measure, words, flags, rects) {
    let prev = null; // {item, x1, y, fh, eol, lastWasWord}
    for (const item of tc.items) {
      const str = item.str;
      if (str === undefined) continue; // marked-content
      const [, , c, d, e, f] = item.transform;
      const fh = Math.hypot(c, d) || Math.hypot(item.transform[0], item.transform[1]) || 10;
      const width = item.width || 0;
      if (!str.length) {
        if (item.hasEOL && prev) prev.eol = true;
        continue;
      }
      const style = tc.styles[item.fontName] || {};
      measure.font = `100px ${style.fontFamily || 'sans-serif'}`;
      const total = measure.measureText(str).width || 1;
      const xAt = (i) => e + width * (measure.measureText(str.slice(0, i)).width / total);

      const re = /(\s+)|(\S+)/g;
      let m;
      let first = true;
      let lastWasWord = false;
      while ((m = re.exec(str))) {
        if (m[1]) { lastWasWord = false; first = false; continue; }
        const tok = m[2];
        const x0 = xAt(m.index);
        const x1 = xAt(m.index + tok.length);
        const rect = [x0, f - fh * 0.25, x1, f + fh * 0.85];
        let merged = false;
        if (first && prev && prev.lastWasWord && words.length) {
          const sameLine = Math.abs(prev.y - f) < prev.fh * 0.5;
          const gap = x0 - prev.x1;
          const lastWord = words[words.length - 1];
          if (sameLine && !prev.eol && gap < Math.max(fh, prev.fh) * 0.18 && gap > -fh) {
            words[words.length - 1] = lastWord + tok; // split glyph runs of one word
            merged = true;
          } else if ((prev.eol || !sameLine) && /[-­]$/.test(lastWord) && /^[a-z]/.test(tok)) {
            words[words.length - 1] = lastWord.replace(/[-­]$/, '') + tok; // de-hyphenate line break
            merged = true;
          }
          if (merged) rects[rects.length - 1].push(...rect);
        }
        if (!merged) {
          words.push(tok);
          flags.push(0);
          rects.push(rect);
        }
        first = false;
        lastWasWord = true;
      }
      // pdf.js item width covers the whole string; use real end for gap checks
      prev = { x1: e + width, y: f, fh, eol: !!item.hasEOL, lastWasWord: lastWasWord && !/\s$/.test(str) };
    }
  }

  /* ---------------------------------------------------------- entry */
  async function loadFile(file, onProgress) {
    const name = file.name.toLowerCase();
    const base = file.name.replace(/\.[^.]+$/, '');
    if (name.endsWith('.epub')) return loadEpub(file, onProgress);
    if (name.endsWith('.pdf') || file.type === 'application/pdf') return loadPdf(file, onProgress);
    if (/\.(x?html?)$/.test(name)) return loadHtmlFile(await file.text(), base, onProgress);
    return loadText(await file.text(), base, onProgress);
  }

  global.Loaders = { loadFile, loadText, resolvePath, dirname, fragmentOf };
})(window);
