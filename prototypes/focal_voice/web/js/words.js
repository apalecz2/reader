/* Shared text/HTML → word stream utilities.
 *
 * The same walker is used to (a) extract the word list when a book loads and
 * (b) wrap each word in a <span> when the page view renders a section. Because
 * both passes run the identical algorithm over the identical sanitized DOM, the
 * word indices always line up between the RSVP stream and the page view.
 */
(function (global) {
  'use strict';

  const BLOCK_TAGS = new Set([
    'address', 'article', 'aside', 'blockquote', 'body', 'caption', 'dd', 'details',
    'dialog', 'div', 'dl', 'dt', 'fieldset', 'figcaption', 'figure', 'footer', 'h1',
    'h2', 'h3', 'h4', 'h5', 'h6', 'header', 'hgroup', 'hr', 'li', 'main', 'nav', 'ol',
    'p', 'pre', 'section', 'summary', 'table', 'tbody', 'td', 'tfoot', 'th', 'thead',
    'tr', 'ul',
  ]);

  // Content we never read aloud / flash.
  const SKIP_TAGS = new Set([
    'script', 'style', 'head', 'title', 'noscript', 'rt', 'rp', 'template', 'svg', 'math',
  ]);

  // Elements removed entirely before anything else happens (security + noise).
  const REMOVE_TAGS = [
    'script', 'style', 'link', 'iframe', 'object', 'embed', 'form', 'input', 'button',
    'select', 'textarea', 'meta', 'base', 'audio', 'video', 'canvas', 'frame', 'frameset',
  ];

  // Footnote / note-reference markers: short numbers or note symbols such as
  // "1", "12", "1.1", "[3]", "*", "†". Single letters count only when the
  // book explicitly marks the element as a note reference. Asterisk lookalikes
  // (∗ U+2217, ⁎, ✱, ﹡, ＊) are included: some books use them as note markers.
  const NOTE_TEXT = /^[\[(]?(?:\d{1,3}(?:\.\d{1,3})?|[*∗⁎✱﹡＊†‡§¶#]{1,3})[\])]?$/;
  const NOTE_LETTER = /^[\[(]?[a-z][\])]?$/i;
  // Bracketed reference / paragraph numbers in running text: "[1]", "claim.[12]", "[2]Word".
  const BRACKET_REF = /^((?:\[\d{1,3}\])*)(.*?)((?:\[\d{1,3}\])*)$/;
  const INVISIBLE = /[­​‌‍﻿]/g;

  /** True for a link (or element marked noteref) that is only a footnote
   *  marker. These are skipped: not flashed, not spoken, not counted. They
   *  stay in the page view as ordinary clickable links. */
  function isNoteMarker(el, tag) {
    const type = `${el.getAttribute('epub:type') || ''} ${el.getAttribute('role') || ''}`;
    const isNoteref = /\bnoteref\b/i.test(type);
    if (tag !== 'a' && !isNoteref) return false;
    if (!isNoteref && !(el.getAttribute('href') || '').includes('#')) return false;
    const text = (el.textContent || '').replace(INVISIBLE, '').replace(/\s+/g, '');
    if (!text) return false;
    return NOTE_TEXT.test(text) || (isNoteref && NOTE_LETTER.test(text));
  }

  const SENTENCE_END = /[.!?…]["'”’»)\]]*$/;
  const CLAUSE_END = /[,;:—–]["'”’»)\]]*$/;

  /** Split text into whitespace and word segments. Em/en dashes joining two
   *  words ("this—that") split into two words so each flash stays short. */
  function tokenize(text) {
    const out = [];
    const re = /(\s+)|(\S+)/g;
    let m;
    while ((m = re.exec(text))) {
      if (m[1]) {
        out.push({ w: false, t: m[1] });
      } else {
        const parts = m[2].split(/(?<=[—–])(?=\S)/);
        for (const p of parts) out.push({ w: true, t: p });
      }
    }
    return out;
  }

  /** Parse an (X)HTML string leniently and return its <body>. */
  function parseHTMLBody(html) {
    let doc = new DOMParser().parseFromString(html, 'application/xhtml+xml');
    // Fall back to the HTML parser on XML errors, or when the markup lacks the
    // XHTML namespace (its elements would otherwise be inert generic XML).
    if (doc.getElementsByTagName('parsererror').length ||
        !doc.documentElement || doc.documentElement.namespaceURI !== 'http://www.w3.org/1999/xhtml') {
      doc = new DOMParser().parseFromString(html, 'text/html');
    }
    return doc.body || doc.getElementsByTagNameNS('*', 'body')[0] || doc.documentElement;
  }

  const SIZE_PROPS = ['width', 'max-width', 'min-width', 'height', 'max-height', 'min-height'];
  const SIZE_DECL = /(?:^|;)\s*((?:max-|min-)?(?:width|height))\s*:\s*([^;]+)/gi;
  const IMAGE_TAGS = /^(img|svg|image)$/i;

  /** Keep only width/height declarations from an inline style
   *  (heights only on images, so text blocks can't get clipped). */
  function keepSizing(styleText, isImage) {
    const out = [];
    let m;
    SIZE_DECL.lastIndex = 0;
    while ((m = SIZE_DECL.exec(styleText))) {
      if (!isImage && /height/i.test(m[1])) continue;
      out.push(`${m[1].toLowerCase()}:${m[2].trim()}`);
    }
    return out.join(';');
  }

  /** Pull the width/height rules out of a book stylesheet. */
  function extractSizeRules(text) {
    if (!text || typeof CSSStyleSheet === 'undefined') return [];
    let list;
    try {
      const sheet = new CSSStyleSheet();
      sheet.replaceSync(text.replace(/@import[^;]*;/gi, ''));
      list = sheet.cssRules;
    } catch (_) { return []; }
    const out = [];
    const walk = (rules) => {
      for (const r of Array.from(rules)) {
        if (r.media && /^\s*print\s*$/i.test(r.media.mediaText)) continue;
        if (r.selectorText !== undefined && r.style) {
          if (/::?(before|after|first-letter|first-line|marker|selection)/i.test(r.selectorText)) continue;
          const decls = {};
          let any = false;
          for (const p of SIZE_PROPS) {
            const v = r.style.getPropertyValue(p);
            if (v) { decls[p] = v; any = true; }
          }
          if (any) out.push({ sel: r.selectorText, decls });
        } else if (r.cssRules) {
          walk(r.cssRules);
        }
      }
    };
    walk(list);
    return out;
  }

  /** Strip active content, event handlers and (unless keepStyles) non-sizing
   *  inline styles. With keepStyles, inline styles are kept minus any url(),
   *  so the page view can show the book's own formatting. */
  function sanitize(root, keepStyles) {
    for (const tag of REMOVE_TAGS) {
      const els = root.getElementsByTagNameNS('*', tag);
      for (let i = els.length - 1; i >= 0; i--) els[i].remove();
    }
    const all = root.getElementsByTagName('*');
    for (let i = 0; i < all.length; i++) {
      const el = all[i];
      for (const attr of Array.from(el.attributes)) {
        const n = attr.name.toLowerCase();
        if (n.startsWith('on')) el.removeAttribute(attr.name);
        else if (n === 'style') {
          const keep = keepStyles
            ? attr.value.replace(/url\s*\([^)]*\)/gi, 'none').replace(/expression\s*\(/gi, '')
            : keepSizing(attr.value, IMAGE_TAGS.test(el.localName || ''));
          if (keep) el.setAttribute('style', keep); else el.removeAttribute('style');
        } else if ((n === 'href' || n.endsWith(':href') || n === 'src') && /^\s*javascript:/i.test(attr.value)) {
          el.removeAttribute(attr.name);
        }
      }
    }
    return root;
  }

  /** Parse + sanitize a section's HTML. Used by both extraction and rendering. */
  function prepareBody(html, keepStyles) {
    return sanitize(parseHTMLBody(html), keepStyles);
  }

  /**
   * Walk a DOM subtree, producing the word list.
   * @param {Element} root
   * @param {boolean} wrap  if true, replace text nodes with <span class="w"> per word
   * @returns {{words:string[], flags:number[], anchors:Object<string,number>, spans:Array<HTMLElement[]>|null}}
   *   flags bit 1 = word ends a paragraph/block.
   */
  function processWords(root, wrap) {
    const words = [];
    const flags = [];
    const anchors = Object.create(null);
    const spans = wrap ? [] : null;
    const doc = root.ownerDocument;
    let join = false; // next word may glue onto previous (e.g. drop caps: <b>T</b>he)

    function blockBreak() {
      join = false;
      if (words.length) flags[words.length - 1] |= 1;
    }

    function handleText(node) {
      const text = node.nodeValue;
      if (!text) return;
      const segs = tokenize(text);
      const frag = wrap ? doc.createDocumentFragment() : null;
      let lastWasWord = false;
      for (const seg of segs) {
        if (!seg.w) {
          join = false;
          lastWasWord = false;
          if (wrap) frag.appendChild(doc.createTextNode(seg.t));
          continue;
        }
        // "[1]", "claim.[12]", "[2]Word": keep bracketed numbers in the DOM but out of the stream
        const [, lead, core, tail] = BRACKET_REF.exec(seg.t);
        seg.t = core;
        if (lead) join = false;
        const clean = seg.t.replace(INVISIBLE, '');
        if (!clean) { // only invisible characters or a reference marker: keep in DOM, not a word
          if (wrap) frag.appendChild(doc.createTextNode(lead + seg.t + tail));
          if (lead || tail) { join = false; lastWasWord = false; }
          continue;
        }
        if (wrap && lead) frag.appendChild(doc.createTextNode(lead));
        let idx;
        if (join && words.length) {
          idx = words.length - 1;
          words[idx] += clean;
        } else {
          idx = words.length;
          words.push(clean);
          flags.push(0);
        }
        if (wrap) {
          const s = doc.createElement('span');
          s.className = 'w';
          s.dataset.i = idx;
          s.textContent = seg.t;
          frag.appendChild(s);
          (spans[idx] || (spans[idx] = [])).push(s);
          if (tail) frag.appendChild(doc.createTextNode(tail));
        }
        join = false;
        lastWasWord = !tail;
      }
      join = lastWasWord; // text node ended mid-word → may continue in next node
      if (wrap) node.parentNode.replaceChild(frag, node);
    }

    function visit(node) {
      if (node.nodeType === 3) return handleText(node);
      if (node.nodeType !== 1) return;
      const tag = (node.localName || '').toLowerCase();
      if (SKIP_TAGS.has(tag)) return;
      const id = node.getAttribute('id') || (tag === 'a' && node.getAttribute('name'));
      if (id && !(id in anchors)) anchors[id] = words.length;
      if (tag === 'br' || tag === 'img' || tag === 'hr') { join = false; if (tag !== 'br') blockBreak(); return; }
      // footnote marker: leave it untouched (and unwrapped), and don't glue it
      // onto the previous word ("wisely.<a>1</a>" used to read as "wisely.1")
      if (isNoteMarker(node, tag)) { join = false; return; }
      const isBlock = BLOCK_TAGS.has(tag);
      if (isBlock) blockBreak();
      const kids = Array.from(node.childNodes);
      for (const k of kids) visit(k);
      if (isBlock) blockBreak();
    }

    visit(root);
    return { words, flags, anchors, spans };
  }

  function escapeHTML(s) {
    return s.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  }

  global.Words = {
    tokenize, parseHTMLBody, sanitize, prepareBody, processWords, escapeHTML, extractSizeRules,
    SENTENCE_END, CLAUSE_END,
  };
})(window);
