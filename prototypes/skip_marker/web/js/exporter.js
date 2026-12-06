/* Secondary outputs built from the original book plus accepted marks.
 * The skipmap stays the source of truth; these are for other apps.
 */
(function (global) {
  'use strict';

  function download(name, data, type) {
    const blob = data instanceof Blob ? data : new Blob([data], { type: type || 'application/octet-stream' });
    const a = document.createElement('a');
    a.href = URL.createObjectURL(blob);
    a.download = name;
    document.body.appendChild(a);
    a.click();
    setTimeout(() => { URL.revokeObjectURL(a.href); a.remove(); }, 1000);
  }

  /** Plain text as it should be spoken: skips removed, replacements applied; blank line between paragraphs.
   *  `plan` comes from SkipMap.spoken(). */
  function cleanText(book, plan, blocks) {
    const ends = new Set(blocks.map((b) => b.w1 - 1));
    const out = [];
    let line = [];
    for (let i = 0; i < book.words.length; i++) {
      const rep = plan.say.get(i);
      if (rep) line.push(rep.text);
      else if (!plan.skip[i]) line.push(book.words[i]);
      if (ends.has(i)) {
        if (line.length) out.push(line.join(' '));
        line = [];
      }
    }
    if (line.length) out.push(line.join(' '));
    return out.join('\n\n') + '\n';
  }

  /** A copy of the EPUB where skipped words are wrapped in <span class="skip" hidden>, and replaced
   *  words are hidden the same way with their spoken form inserted as <span class="said">.
   *  Every other byte of the book (images, CSS, metadata) is unchanged. */
  async function cleanEpub(book, file, plan) {
    const skipped = plan.skip;
    const zip = await global.JSZip.loadAsync(file);
    let changed = 0;
    const problems = [];
    for (const sec of book.sections) {
      if (!sec.path || !sec.count) continue;
      let any = false;
      for (let k = 0; k < sec.count && !any; k++) any = !!skipped[sec.start + k];
      if (!any) continue;
      const f = zip.file(sec.path);
      if (!f) { problems.push(sec.path + ': missing'); continue; }
      const raw = await f.async('string');
      let doc = new DOMParser().parseFromString(raw, 'application/xhtml+xml');
      const xml = !doc.getElementsByTagName('parsererror').length;
      if (!xml) doc = new DOMParser().parseFromString(raw, 'text/html');
      const body = doc.body || doc.getElementsByTagNameNS('*', 'body')[0];
      if (!body) { problems.push(sec.path + ': no body'); continue; }
      const res = global.Words.processWords(body, true);
      if (res.words.length !== sec.count) { problems.push(`${sec.path}: word count differs, left unchanged`); continue; }
      for (let k = 0; k < sec.count; k++) {
        const rep = plan.say.get(sec.start + k);
        const first = (res.spans[k] || [])[0];
        if (rep && first) {
          const said = doc.createElement('span');
          said.setAttribute('class', 'said');
          said.textContent = rep.text;
          first.before(said);
        }
        for (const span of res.spans[k] || []) {
          if (skipped[sec.start + k]) {
            span.removeAttribute('data-i');
            span.setAttribute('class', 'skip');
            span.setAttribute('hidden', 'hidden');
            span.setAttribute('style', 'display:none');
          } else {
            span.replaceWith(doc.createTextNode(span.textContent));
          }
        }
      }
      let text = new XMLSerializer().serializeToString(doc);
      if (/^\s*<\?xml/.test(raw) && !/^\s*<\?xml/.test(text)) text = '<?xml version="1.0" encoding="utf-8"?>\n' + text;
      zip.file(sec.path, text);
      changed++;
    }
    zip.file('mimetype', 'application/epub+zip', { compression: 'STORE' });
    const blob = await zip.generateAsync({ type: 'blob', mimeType: 'application/epub+zip', compression: 'DEFLATE' });
    return { blob, changed, problems };
  }

  global.Exporter = { download, cleanText, cleanEpub };
})(window);
