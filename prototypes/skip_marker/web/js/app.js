/* Skip Marker UI: open a book, run rules/AI, review marks like a diff, save. */
(function () {
  'use strict';

  if (window.pdfjsLib) window.pdfjsLib.GlobalWorkerOptions.workerSrc = 'lib/pdf.worker.min.js';

  const $ = (id) => document.getElementById(id);
  const el = {};
  for (const id of ['fileInput', 'importInput', 'bookTitle', 'counts', 'exportBtn', 'exportMenu', 'helpBtn', 'help', 'helpClose',
    'inspector', 'pagebar', 'prevPage', 'nextPage', 'pageLabel', 'view', 'drop', 'loading', 'cats', 'instructions',
    'provider', 'reviewer', 'votes', 'providerNote', 'useRules', 'rulesBtn', 'runBtn', 'cancelBtn', 'progress',
    'progressText', 'usage', 'log', 'fStatus', 'fSource', 'fDisagree', 'acceptAll', 'rejectAll', 'undoBtn', 'groups', 'toast']) el[id] = $(id);

  const S = {
    file: null, book: null, fp: null, doc: null, map: null, sent: false,
    cur: null, range: null, anchor: null, shift: false,
    run: null, es: null, providers: [], categories: [], open: new Set(), showAll: new Set(),
    pdf: null, bv: null, saveTimer: null, renderQueued: false,
  };
  const catLabel = (id) => (S.categories.find((c) => c.id === id) || { label: id }).label;

  /* ------------------------------------------------------------ small helpers */
  let toastTimer;
  function toast(msg, ms = 3200) {
    el.toast.textContent = msg;
    el.toast.hidden = false;
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => { el.toast.hidden = true; }, ms);
  }
  function log(msg) {
    const t = new Date().toLocaleTimeString();
    el.log.textContent += `${t}  ${msg}\n`;
    el.log.scrollTop = el.log.scrollHeight;
  }
  async function api(path, body) {
    const r = await fetch(path, body === undefined ? {} : { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
    const j = await r.json().catch(() => ({}));
    if (!r.ok) throw new Error(j.error || `HTTP ${r.status}`);
    return j;
  }
  const esc = (s) => String(s).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
  const snippet = (m, n = 16) => S.book.words.slice(m.w0, Math.min(m.w1, m.w0 + n)).join(' ') + (m.w1 - m.w0 > n ? ' …' : '');
  function sectionOf(i) {
    const secs = S.book.sections;
    let lo = 0, hi = secs.length - 1;
    while (lo < hi) { const mid = (lo + hi + 1) >> 1; if (secs[mid].start <= i) lo = mid; else hi = mid - 1; }
    return lo;
  }
  const where = (i) => (S.book.kind === 'pdf' ? `p.${S.book.pageOfWord(i) + 1}` : `§${sectionOf(i) + 1}`);

  /* ------------------------------------------------------------ setup: categories + providers */
  const PREFS_KEY = 'skip_marker:prefs';
  function savedPrefs() { try { return JSON.parse(localStorage.getItem(PREFS_KEY)) || null; } catch (_) { return null; } }
  function prefs() {
    return {
      categories: [...el.cats.querySelectorAll('input:checked')].map((i) => i.value),
      instructions: el.instructions.value.trim(),
    };
  }
  function storePrefs() {
    const p = prefs();
    localStorage.setItem(PREFS_KEY, JSON.stringify({ ...p, provider: el.provider.value, reviewer: el.reviewer.value, votes: +el.votes.value, rules: el.useRules.checked }));
    if (S.map) S.map.prefs = p;
  }

  async function init() {
    try {
      const [cats, provs] = await Promise.all([api('/api/categories'), api('/api/providers')]);
      S.categories = cats.categories;
      S.providers = provs;
      const saved = savedPrefs() || {};
      const on = new Set(saved.categories || cats.defaults);
      const box = (c) => `<label class="check" title="${esc(c.help)}"><input type="checkbox" value="${c.id}" ${on.has(c.id) ? 'checked' : ''}> ${esc(c.label)}</label>`;
      const offered = cats.categories.filter((c) => c.id !== 'other' && !c.userOnly);
      el.cats.innerHTML = offered.filter((c) => !c.replace).map(box).join('') +
        '<div class="label cats-sub">Read differently (reworded, not skipped)</div>' + offered.filter((c) => c.replace).map(box).join('');
      el.instructions.value = saved.instructions != null ? saved.instructions : (cats.instructions || '');
      const opt = (p) => `<option value="${p.name}" ${p.ready ? '' : 'disabled'}>${esc(p.name)}${p.ready ? '' : ' — ' + esc(p.why)}</option>`;
      el.provider.innerHTML = '<option value="">None (rules only)</option>' + provs.map(opt).join('');
      el.reviewer.innerHTML = '<option value="">None</option>' + provs.map(opt).join('');
      const firstReady = provs.find((p) => p.ready);
      el.provider.value = saved.provider !== undefined && provs.some((p) => p.name === saved.provider && p.ready) ? saved.provider : (firstReady ? firstReady.name : '');
      el.reviewer.value = saved.reviewer && provs.some((p) => p.name === saved.reviewer && p.ready) ? saved.reviewer : '';
      el.votes.value = saved.votes || 1;
      el.useRules.checked = saved.rules !== false;
      providerNote();
    } catch (e) {
      el.providerNote.textContent = 'Server not reachable: run `python -m skip_marker` and open http://127.0.0.1:8766';
      el.providerNote.classList.remove('muted');
    }
    for (const x of [el.cats, el.instructions, el.provider, el.reviewer, el.votes, el.useRules]) x.addEventListener('change', () => { storePrefs(); providerNote(); });
  }
  function providerNote() {
    const p = S.providers.find((x) => x.name === el.provider.value);
    el.providerNote.textContent = p ? `${p.type} · ${p.model} · ${p.strategy === 'tools' ? 'small windows with tools' : 'JSON reply'}${p.note ? ' — ' + p.note : ''}` : 'Rules only: page numbers, repeated headers/footers, URLs, note markers.';
    el.runBtn.textContent = p ? 'Run AI' : 'Run rules';
  }

  /* ------------------------------------------------------------ opening a book */
  async function openFile(file) {
    if (!file) return;
    closeRun();
    el.loading.hidden = false;
    const bar = el.loading.querySelector('.bar i');
    const label = el.loading.querySelector('span');
    try {
      label.textContent = 'Reading ' + file.name + '…';
      const book = await Loaders.loadFile(file, (f) => { bar.style.width = Math.round(f * 80) + '%'; });
      label.textContent = 'Finding blocks…';
      const fp = await Blocks.fingerprint(file);
      const doc = await Blocks.build(book, fp);
      bar.style.width = '100%';
      Object.assign(S, { file, book, fp, doc, sent: false, cur: null, range: null, anchor: null });
      S.map = SkipMap.create(book, fp);
      S.map.prefs = prefs();
      S.map.onChange(onMapChange);
      document.body.classList.add('has-book');
      el.bookTitle.textContent = `${book.title}${book.author ? ' — ' + book.author : ''}`;
      el.bookTitle.title = `${doc.blocks.length} blocks · ${book.words.length} words · SHA-256 ${fp.slice(0, 12)}…`;
      el.exportBtn.disabled = el.runBtn.disabled = el.rulesBtn.disabled = false;
      el.exportMenu.querySelector('[data-export=epub]').disabled = !book.zip;
      setupViewer();
      log(`opened ${file.name}: ${doc.blocks.length} blocks, ${book.words.length} words`);
      const saved = await SkipMap.store.load(fp).catch(() => null);
      if (saved) {
        const r = S.map.load(saved);
        toast(`Restored ${r.total} marks from your last session${r.lost ? ` (${r.lost} could not be found)` : ''}.`);
      } else renderAll();
    } catch (e) {
      console.error(e);
      toast('Could not open the book: ' + e.message, 6000);
    } finally {
      el.loading.hidden = true;
      bar.style.width = '0';
    }
  }

  function setupViewer() {
    if (S.bv) { S.bv.close(); S.bv = null; }
    if (S.pdf) { S.pdf.close(); S.pdf = null; }
    el.view.replaceChildren();
    el.pagebar.hidden = false;
    if (S.book.kind === 'pdf') {
      el.view.className = '';
      el.prevPage.hidden = el.nextPage.hidden = false;
      S.pdf = PdfView.create(el.view, {
        info: () => S.map.wordInfo(), list: () => S.map.list(), selected: () => S.cur, range: () => S.range,
        onWord: (i, e) => clickWord(i, e.shiftKey),
      });
      S.pdf.open(S.book);
      showPage(0);
    } else {
      el.view.className = 'epub';
      el.prevPage.hidden = el.nextPage.hidden = true;
      S.bv = BookView.create(el.view, {
        sectionOf,
        onWord: (i) => clickWord(i, S.shift),
        onFollow: () => {},
        onLocation: (i) => { el.pageLabel.textContent = `Section ${sectionOf(i) + 1} of ${S.book.sections.length}`; },
        onKey: (e) => onKey(e),
        onBuild: (si, spans) => paintSection(si, spans),
      });
      S.bv.open(S.book).then((ok) => {
        if (!ok) return;
        const d = S.bv.frameDoc();
        const track = (e) => { S.shift = e.shiftKey; };
        d.addEventListener('mousedown', track, true);
        d.addEventListener('keydown', track, true);
        d.addEventListener('keyup', track, true);
        S.bv.browseTo({ index: 0 });
      });
    }
  }

  function showPage(pi) {
    if (!S.pdf) return;
    pi = Math.max(0, Math.min(S.book.pages.length - 1, pi));
    el.pageLabel.textContent = `Page ${pi + 1} of ${S.book.pages.length}`;
    S.pdf.showPage(pi);
  }

  /* ------------------------------------------------------------ painting marks */
  function paintSection(si, spans) {
    const sec = S.book.sections[si];
    const { state, at } = S.map.wordInfo();
    const list = S.map.list();
    const rng = S.range;
    for (let k = 0; k < spans.length; k++) {
      const arr = spans[k];
      if (!arr) continue;
      const i = sec.start + k;
      const s = state[i];
      const m = s ? list[at[i]] : null;
      const sel = m && m.id === S.cur;
      const inRange = rng && i >= rng[0] && i < rng[1];
      for (const sp of arr) {
        const c = sp.classList;
        c.toggle('sk-p', s === 1);
        c.toggle('sk-a', s === 2);
        c.toggle('sk-rp', s === 4);
        c.toggle('sk-ra', s === 5);
        c.toggle('sk-x', s === 3 && sel);
        c.toggle('sk-sel', !!sel);
        c.toggle('sk-range', !!inRange);
      }
    }
  }
  function paint() {
    if (!S.book) return;
    if (S.pdf) S.pdf.refresh();
    if (S.bv) for (const [si, s] of S.bv.sections()) paintSection(si, s.spans);
  }

  function onMapChange() {
    if (S.cur && !S.map.get(S.cur)) S.cur = null;
    clearTimeout(S.saveTimer);
    S.saveTimer = setTimeout(() => SkipMap.store.save(S.fp, S.map.toJSON()).catch((e) => console.warn('autosave failed', e)), 700);
    renderAll();
  }
  function renderAll() {
    if (S.renderQueued) return;
    S.renderQueued = true;
    requestAnimationFrame(() => {
      S.renderQueued = false;
      paint();
      renderCounts();
      renderList();
      renderInspector();
    });
  }

  /* ------------------------------------------------------------ review list */
  function filtered() {
    const st = el.fStatus.value, src = el.fSource.value, disp = el.fDisagree.checked;
    return S.map.list().filter((m) =>
      (st === 'all' ? m.status !== 'orphan' : m.status === st) &&
      (src === 'all' || m.source.split('+').includes(src)) &&
      (!disp || (m.review && m.review.verdict === 'disagree')));
  }

  function renderCounts() {
    const c = S.map.counts();
    el.counts.innerHTML = c.total ? ['pending', 'accepted', 'rejected', 'orphan'].filter((k) => c[k]).map((k) =>
      `<span class="chip ${k}">${c[k]} ${k === 'orphan' ? 'lost' : k}</span>`).join('') : '';
    const sources = new Set();
    for (const m of S.map.list()) for (const s of m.source.split('+')) sources.add(s);
    const cur = el.fSource.value;
    const opts = ['all', ...[...sources].sort()];
    if (el.fSource.options.length !== opts.length || [...el.fSource.options].some((o, i) => o.value !== opts[i])) {
      el.fSource.innerHTML = opts.map((s) => `<option value="${esc(s)}">${s === 'all' ? 'Any source' : esc(s)}</option>`).join('');
      el.fSource.value = opts.includes(cur) ? cur : 'all';
    }
  }

  function renderList() {
    if (!S.map || !S.map.size) { el.groups.innerHTML = '<p class="muted pad">No marks yet. Run the rules or an AI provider.</p>'; return; }
    const items = filtered();
    if (!items.length) { el.groups.innerHTML = '<p class="muted pad">Nothing to show with these filters.</p>'; return; }
    const groups = new Map();
    for (const m of items) { if (!groups.has(m.category)) groups.set(m.category, []); groups.get(m.category).push(m); }
    const curCat = S.cur && S.map.get(S.cur) && S.map.get(S.cur).category;
    const html = [];
    for (const [cat, ms] of [...groups].sort((a, b) => b[1].length - a[1].length)) {
      const open = S.open.has(cat) || cat === curCat;
      const limit = S.showAll.has(cat) ? Infinity : 150;
      const pend = ms.filter((m) => m.status === 'pending').length;
      html.push(`<div class="group ${open ? 'open' : ''}" data-cat="${cat}">
        <div class="group-head"><span class="tw">▸</span><span class="name">${esc(catLabel(cat))}</span>
          <span class="chip">${ms.length}${pend && pend !== ms.length ? ` · ${pend} pending` : ''}</span>
          <button class="btn small accept" data-bulk="accepted" title="Accept all ${esc(catLabel(cat))} shown">✓ all</button>
          <button class="btn small reject" data-bulk="rejected" title="Reject all ${esc(catLabel(cat))} shown">✗ all</button></div>
        <div class="items">`);
      if (open) {
        for (const m of ms.slice(0, limit)) {
          const flag = m.review && m.review.verdict === 'disagree' ? '<span class="flag" title="Reviewer disagreed">⚑</span>' : '';
          html.push(`<div class="item ${m.status} ${m.id === S.cur ? 'sel' : ''}" data-id="${m.id}" title="${esc(m.reason)}">
            <span class="t">${m.say != null ? `${esc(snippet(m, 6))} <span class="arrow">→</span> <ins>${esc(m.say)}</ins>` : esc(snippet(m, 12))}</span>${flag}<span class="m">${where(m.w0)} · ${esc(m.source)}</span></div>`);
        }
        if (ms.length > limit) html.push(`<button class="more" data-more="${cat}">Show all ${ms.length}</button>`);
      }
      html.push('</div></div>');
    }
    const scroll = el.groups.scrollTop;
    el.groups.innerHTML = html.join('');
    el.groups.scrollTop = scroll;
    const selEl = el.groups.querySelector('.item.sel');
    if (selEl) {
      const r = selEl.getBoundingClientRect(), g = el.groups.getBoundingClientRect();
      if (r.top < g.top + 36 || r.bottom > g.bottom) selEl.scrollIntoView({ block: 'center' });
    }
  }

  el.groups.addEventListener('click', (e) => {
    const t = e.target;
    const g = t.closest('.group');
    if (!g) return;
    const cat = g.dataset.cat;
    if (t.dataset.bulk) {
      const n = S.map.setStatus(filtered().filter((m) => m.category === cat).map((m) => m.id), t.dataset.bulk);
      toast(`${t.dataset.bulk === 'accepted' ? 'Accepted' : 'Rejected'} ${n} ${catLabel(cat)} mark${n === 1 ? '' : 's'}. Press u to undo.`);
      return;
    }
    if (t.dataset.more) { S.showAll.add(cat); renderList(); return; }
    const it = t.closest('.item');
    if (it) { select(it.dataset.id, true); return; }
    if (t.closest('.group-head')) { if (S.open.has(cat) || g.classList.contains('open')) { S.open.delete(cat); if (S.map.get(S.cur) && S.map.get(S.cur).category === cat) S.cur = null; } else S.open.add(cat); renderList(); }
  });

  /* ------------------------------------------------------------ selection + inspector */
  function select(id, reveal) {
    S.cur = id;
    S.range = null;
    const m = id && S.map.get(id);
    if (m) S.open.add(m.category);
    renderAll();
    if (m && reveal) {
      if (S.pdf) {
        el.pageLabel.textContent = `Page ${S.book.pageOfWord(m.w0) + 1} of ${S.book.pages.length}`;
        S.pdf.reveal(m.w0);
      } else if (S.bv) S.bv.browseTo({ index: m.w0 });
    }
  }

  function renderInspector() {
    const m = S.cur && S.map.get(S.cur);
    const box = el.inspector;
    box.className = 'inspector ' + (m ? m.status : 'empty');
    if (!m) {
      const hint = S.range
        ? `<b>${S.range[1] - S.range[0]} word${S.range[1] - S.range[0] === 1 ? '' : 's'} selected.</b> Press <kbd>s</kbd> to skip them as
           <select id="manualCat">${S.categories.filter((c) => !c.replace).map((c) => `<option value="${c.id}" ${c.id === (S.lastManual || 'other') ? 'selected' : ''}>${esc(c.label)}</option>`).join('')}</select>,
           or <kbd>e</kbd> to say them differently.
           <div class="say-row" ${S.rewording ? '' : 'hidden'}><span class="muted">Say instead:</span>
             <input id="newSay" type="text" value="${esc(S.book.words.slice(S.range[0], S.range[1]).join(' '))}" spellcheck="true"><span class="muted"><kbd>Enter</kbd> to save</span></div>`
        : S.map && S.map.size
          ? `Select a mark in the list or on the page, or press <kbd>j</kbd> for the next one. Select text and press <kbd>s</kbd> to add your own.`
          : S.book ? 'Run the rules or an AI provider to get proposals.' : 'Open a book, then run the rules or an AI provider. Marks show up here for review.';
      box.innerHTML = `<div class="insp-body"><span class="muted">${hint}</span></div>` +
        (S.range ? '<div class="insp-actions"><div class="row"><button class="btn primary" id="iManual">Skip selection (s)</button><button class="btn" id="iReword">Say differently (e)</button><button class="btn" id="iClear">Clear (Esc)</button></div></div>' : '');
      if (S.rewording) { const i = document.getElementById('newSay'); if (i) { i.focus(); i.select(); } }
      return;
    }
    const list = filtered();
    const pos = list.indexOf(m);
    const conf = m.confidence != null ? ` · ${Math.round(m.confidence * 100)}%` : '';
    const rv = m.review ? `<div class="insp-review ${m.review.verdict}">${m.review.verdict === 'agree' ? '✓ Reviewer agrees' : '⚑ Reviewer disagrees'}${m.review.note ? ': ' + esc(m.review.note) : ''}</div>` : '';
    const before = S.book.words.slice(Math.max(0, m.w0 - 6), m.w0).join(' ');
    const after = S.book.words.slice(m.w1, m.w1 + 6).join(' ');
    const rep = m.say != null;
    const statusText = { pending: 'Proposed', accepted: 'Accepted', rejected: 'Rejected', orphan: 'Lost after import' }[m.status];
    const change = rep ? `<del>${esc(S.book.words.slice(m.w0, m.w1).join(' '))}</del> <ins>${esc(m.say)}</ins>` : `<del>${esc(snippet(m, 30))}</del>`;
    box.innerHTML = `<div class="insp-body">
        <div class="insp-title"><span class="chip ${m.status}">${statusText}</span>${rep ? '<span class="chip say">Reworded</span>' : ''}<strong>${esc(catLabel(m.category))}</strong>
          <span class="muted">${where(m.w0)} · ${m.w1 - m.w0} word${m.w1 - m.w0 === 1 ? '' : 's'} · ${esc(m.source)}${conf}</span>
          <span class="muted">${pos >= 0 ? `${pos + 1} of ${list.length}` : ''}</span></div>
        <div class="insp-text ${rep ? 'rep' : ''}" title="${esc(S.book.words.slice(m.w0, m.w1).join(' ').slice(0, 600))}">${esc(before)} ${change} ${esc(after)}</div>
        ${rep ? `<div class="say-row"><span class="muted">Spoken as:</span><input id="editSay" type="text" value="${esc(m.say)}" spellcheck="true" title="Edit, then Enter (e)"></div>` : ''}
        <div class="insp-reason">${esc(m.reason)}${m.edited ? ' · edited by you' : ''}</div>${rv}
      </div>
      <div class="insp-actions">
        <div class="row">
          <button class="btn accept" id="iAccept" ${m.status === 'accepted' ? 'disabled' : ''}>${rep ? 'Use it' : 'Skip it'} <kbd>a</kbd></button>
          <button class="btn reject" id="iReject" ${m.status === 'rejected' ? 'disabled' : ''}>${rep ? 'Read as printed' : 'Keep it'} <kbd>r</kbd></button>
        </div>
        <div class="row">
          <button class="btn small" id="iPrev" title="Previous (k)">◀ k</button>
          <button class="btn small" id="iNext" title="Next (j)">j ▶</button>
          <button class="btn small" id="iCatAccept" title="Accept all shown in this category (A)">Skip whole category <kbd>⇧A</kbd></button>
        </div>
      </div>`;
  }

  el.inspector.addEventListener('click', (e) => {
    const id = e.target.closest('button') && e.target.closest('button').id;
    if (id === 'iAccept') decide('accepted');
    else if (id === 'iReject') decide('rejected');
    else if (id === 'iPrev') step(-1);
    else if (id === 'iNext') step(1);
    else if (id === 'iCatAccept') bulkCategory('accepted');
    else if (id === 'iManual') addManual();
    else if (id === 'iReword') startReword();
    else if (id === 'iClear') { S.range = S.anchor = null; renderAll(); }
  });
  el.inspector.addEventListener('change', (e) => { if (e.target.id === 'manualCat') S.lastManual = e.target.value; });
  el.inspector.addEventListener('keydown', (e) => {
    const t = e.target;
    if (t.id !== 'editSay' && t.id !== 'newSay') return;
    e.stopPropagation(); // typing here isn't a shortcut
    if (e.key === 'Escape') { S.rewording = false; t.blur(); renderAll(); return; }
    if (e.key !== 'Enter') return;
    e.preventDefault();
    const text = t.value.replace(/\s+/g, ' ').trim();
    if (t.id === 'editSay') {
      if (!text) { toast('To drop these words, reject this and skip them instead.'); return; }
      if (S.map.setSay(S.cur, text)) toast('Spoken form saved. Press u to undo.');
      t.blur();
    } else if (S.range && text) {
      const id = S.map.addManual(S.range[0], S.range[1], 'reword', text);
      S.range = S.anchor = null;
      S.rewording = false;
      toast(`Will say “${text}”.`);
      select(id, false);
    }
  });

  /** Say the selection differently: shows an input prefilled with the printed words. */
  function startReword() {
    const r = frameSelection() || S.range;
    if (!r) { toast('Select some words first (or click a word, then shift-click another).'); return; }
    if (r[1] - r[0] > 12) { toast('Select at most 12 words to reword.'); return; }
    S.range = r;
    S.anchor = r[0];
    S.cur = null;
    S.rewording = true;
    renderAll();
  }

  /** Next/previous mark in reading order among those shown; prefers pending ones. */
  function step(dir) {
    const list = filtered();
    if (!list.length) return;
    const cur = S.cur && S.map.get(S.cur);
    let idx = cur ? list.indexOf(cur) : -1;
    if (idx < 0 && cur) idx = dir > 0 ? list.findIndex((m) => m.w0 > cur.w0) - 1 : list.findIndex((m) => m.w0 >= cur.w0);
    const n = list.length;
    for (let k = 1; k <= n; k++) {
      const m = list[((idx + dir * k) % n + n) % n];
      if (m.status === 'pending' || el.fStatus.value !== 'all' || k === n) { select(m.id, true); return; }
    }
  }

  function decide(status) {
    const m = S.cur && S.map.get(S.cur);
    if (!m) return;
    const wasPendingView = el.fStatus.value === 'pending';
    const list = filtered();
    const idx = list.indexOf(m);
    S.map.setStatus([m.id], status);
    // go on to the next pending mark, as in a diff review
    const rest = filtered();
    let next = null;
    if (wasPendingView) next = rest[Math.min(idx, rest.length - 1)] || null;
    else next = rest.slice(idx + 1).find((x) => x.status === 'pending') || rest.find((x) => x.status === 'pending') || null;
    if (next) select(next.id, true); else { S.cur = wasPendingView ? null : m.id; renderAll(); if (!rest.length) toast('All marks reviewed.'); }
  }

  function bulkCategory(status) {
    const m = S.cur && S.map.get(S.cur);
    if (!m) return;
    const ids = filtered().filter((x) => x.category === m.category).map((x) => x.id);
    const n = S.map.setStatus(ids, status);
    toast(`${status === 'accepted' ? 'Accepted' : 'Rejected'} ${n} ${catLabel(m.category)} mark${n === 1 ? '' : 's'}. Press u to undo.`);
  }

  /* ------------------------------------------------------------ manual marks */
  function clickWord(i, shift) {
    S.rewording = false;
    if (i < 0) { S.range = S.anchor = null; renderAll(); return; }
    if (shift && S.anchor != null) {
      S.range = [Math.min(S.anchor, i), Math.max(S.anchor, i) + 1];
      S.cur = null;
      renderAll();
      return;
    }
    const m = S.map.covering(i);
    if (m && !shift) { S.anchor = i; select(m.id, false); return; }
    S.anchor = i;
    S.range = [i, i + 1];
    S.cur = null;
    renderAll();
  }

  /** Text selected in the EPUB frame → word range. */
  function frameSelection() {
    if (!S.bv) return null;
    const d = S.bv.frameDoc();
    const sel = d && d.getSelection();
    if (!sel || sel.isCollapsed || !sel.rangeCount) return null;
    const range = sel.getRangeAt(0);
    let lo = Infinity, hi = -1;
    for (const [si, s] of S.bv.sections()) {
      const start = S.book.sections[si].start;
      s.spans.forEach((arr, k) => {
        if (arr && arr.some((sp) => range.intersectsNode(sp))) { lo = Math.min(lo, start + k); hi = Math.max(hi, start + k); }
      });
    }
    sel.removeAllRanges();
    return hi >= 0 ? [lo, hi + 1] : null;
  }

  function addManual() {
    const r = frameSelection() || S.range;
    if (!r) { toast('Select some text first (or click a word, then shift-click another).'); return; }
    const sel = document.getElementById('manualCat');
    const cat = (sel && sel.value) || S.lastManual || 'other';
    const id = S.map.addManual(r[0], r[1], cat);
    S.range = S.anchor = null;
    toast(`Marked ${r[1] - r[0]} word${r[1] - r[0] === 1 ? '' : 's'} to skip (${catLabel(cat)}).`);
    select(id, false);
  }

  /* ------------------------------------------------------------ running */
  async function ensureSent() {
    if (S.sent) return;
    log('sending blocks to the server…');
    await api('/api/blocks', S.doc);
    S.sent = true;
  }

  async function startRun(rulesOnly) {
    if (!S.book) return;
    storePrefs();
    const p = prefs();
    if (!p.categories.length && !p.instructions) { toast('Choose at least one thing to skip.'); return; }
    const provider = rulesOnly ? '' : el.provider.value;
    const reviewer = rulesOnly ? '' : el.reviewer.value;
    if (!provider && !el.useRules.checked && !rulesOnly) { toast('Pick an AI provider or turn on the rules.'); return; }
    closeRun();
    try {
      await ensureSent();
      const known = S.map.list().filter((m) => m.status !== 'orphan').map(({ w0, w1, category, reason, source }) => ({ w0, w1, category, reason, source }));
      const { run } = await api('/api/process', {
        fingerprint: S.fp, prefs: p, provider, reviewer, votes: +el.votes.value || 1,
        rules: rulesOnly || el.useRules.checked, known,
      });
      S.run = run;
      log(`run ${run} started${provider ? ' with ' + provider : ''}${reviewer ? ', reviewer ' + reviewer : ''}`);
      setRunning(true);
      listen(run);
    } catch (e) {
      toast('Could not start: ' + e.message, 6000);
      log('error: ' + e.message);
    }
  }

  function listen(run) {
    const es = new EventSource(`/api/runs/${run}/events`);
    S.es = es;
    let added = 0;
    es.onmessage = (msg) => {
      const e = JSON.parse(msg.data);
      if (e.type === 'log') log(e.msg);
      else if (e.type === 'progress') {
        el.progressText.textContent = e.msg || '';
        el.progress.querySelector('.bar i').style.width = (e.total ? Math.round(100 * e.done / e.total) : 0) + '%';
      } else if (e.type === 'usage') {
        const cost = e.cost_usd ? ` · ~$${e.cost_usd.toFixed(4)} at API prices` : '';
        el.usage.textContent = `${e.calls} call${e.calls === 1 ? '' : 's'} · ${e.input_tokens.toLocaleString()} in / ${e.output_tokens.toLocaleString()} out tokens${cost}`;
      } else if (e.type === 'proposals') {
        added += S.map.addProposals(e.marks, run);
      } else if (e.type === 'final') {
        S.map.finishRun(run, e.marks);
        const c = S.map.counts();
        toast(`Done: ${added} new proposal${added === 1 ? '' : 's'}; ${c.pending} pending review.`);
        if (!S.cur && c.pending) { el.fStatus.value = 'pending'; step(1); }
      } else if (e.type === 'error') {
        toast('Run failed: ' + e.msg, 8000);
        log('error: ' + e.msg);
      } else if (e.type === 'cancelled') {
        toast('Cancelled. Proposals so far are kept.');
        log('cancelled');
      }
    };
    es.addEventListener('end', () => closeRun());
    es.onerror = () => { if (es.readyState === EventSource.CLOSED) closeRun(); };
  }

  function closeRun() {
    if (S.es) { S.es.close(); S.es = null; }
    S.run = null;
    setRunning(false);
  }
  function setRunning(on) {
    el.runBtn.hidden = on;
    el.rulesBtn.hidden = on;
    el.cancelBtn.hidden = !on;
    el.progress.hidden = !on;
    if (on) { el.progressText.textContent = 'Starting…'; el.progress.querySelector('.bar i').style.width = '0'; }
  }

  el.runBtn.addEventListener('click', () => startRun(false));
  el.rulesBtn.addEventListener('click', () => startRun(true));
  el.cancelBtn.addEventListener('click', () => { if (S.run) api(`/api/runs/${S.run}/cancel`, {}).catch(() => {}); });

  /* ------------------------------------------------------------ import / export */
  el.exportBtn.addEventListener('click', (e) => { e.stopPropagation(); el.exportMenu.hidden = !el.exportMenu.hidden; });
  document.addEventListener('click', () => { el.exportMenu.hidden = true; });
  el.exportMenu.addEventListener('click', async (e) => {
    const b = e.target.closest('button');
    if (!b || !S.book) return;
    const base = S.file.name.replace(/\.[^.]+$/, '');
    const kind = b.dataset.export;
    try {
      if (kind === 'skipmap') Exporter.download(`${base}.skipmap.json`, JSON.stringify(S.map.toJSON(), null, 1), 'application/json');
      if (kind === 'blocks') Exporter.download(`${base}.blocks.json`, JSON.stringify(S.doc), 'application/json');
      if (kind === 'text') Exporter.download(`${base}.spoken.txt`, Exporter.cleanText(S.book, S.map.spoken(), S.doc.blocks), 'text/plain');
      if (kind === 'epub') {
        toast('Building EPUB…');
        const r = await Exporter.cleanEpub(S.book, S.file, S.map.spoken());
        Exporter.download(`${base}.clean.epub`, r.blob);
        toast(`EPUB saved (${r.changed} chapters changed)${r.problems.length ? '. Some chapters were left unchanged: see the log.' : '.'}`);
        for (const p of r.problems) log('export: ' + p);
      }
      if (S.map.counts().pending && kind !== 'skipmap' && kind !== 'blocks') log('note: exports use accepted marks only; pending marks are ignored');
    } catch (err) { toast('Export failed: ' + err.message, 6000); }
  });

  el.importInput.addEventListener('change', async () => {
    const f = el.importInput.files[0];
    el.importInput.value = '';
    if (!f) return;
    if (!S.book) { toast('Open the book first, then import its skip map.'); return; }
    try {
      const json = JSON.parse(await f.text());
      if (S.map.size && !confirm(`Replace the ${S.map.size} marks you have now with the ones in ${f.name}?`)) return;
      const r = S.map.load(json);
      if (json.prefs) applyPrefs(json.prefs);
      toast(`Loaded ${r.total} marks${r.sameBook ? '' : ' from a different copy of the book'}${r.moved ? `, ${r.moved} moved` : ''}${r.lost ? `, ${r.lost} could not be found` : ''}.`, 5000);
    } catch (e) { toast('Import failed: ' + e.message, 6000); }
  });
  function applyPrefs(p) {
    const on = new Set(p.categories || []);
    for (const i of el.cats.querySelectorAll('input')) i.checked = on.has(i.value);
    el.instructions.value = p.instructions || '';
    storePrefs();
  }

  /* ------------------------------------------------------------ filters + buttons */
  for (const f of [el.fStatus, el.fSource, el.fDisagree]) f.addEventListener('change', () => renderAll());
  el.acceptAll.addEventListener('click', () => { const n = S.map && S.map.setStatus(filtered().map((m) => m.id), 'accepted'); if (n) toast(`Accepted ${n}. Press u to undo.`); });
  el.rejectAll.addEventListener('click', () => { const n = S.map && S.map.setStatus(filtered().map((m) => m.id), 'rejected'); if (n) toast(`Rejected ${n}. Press u to undo.`); });
  el.undoBtn.addEventListener('click', () => { if (S.map && !S.map.undo()) toast('Nothing to undo.'); });
  el.prevPage.addEventListener('click', () => S.pdf && showPage(S.pdf.page - 1));
  el.nextPage.addEventListener('click', () => S.pdf && showPage(S.pdf.page + 1));
  el.helpBtn.addEventListener('click', () => { el.help.hidden = false; });
  el.helpClose.addEventListener('click', () => { el.help.hidden = true; });
  el.help.addEventListener('click', (e) => { if (e.target === el.help) el.help.hidden = true; });
  el.fileInput.addEventListener('change', () => { openFile(el.fileInput.files[0]); el.fileInput.value = ''; });

  /* ------------------------------------------------------------ keyboard */
  function onKey(e) {
    const t = e.target;
    if (t && (t.tagName === 'INPUT' || t.tagName === 'TEXTAREA' || t.tagName === 'SELECT') && t.id !== 'manualCat') return;
    if (e.metaKey || e.ctrlKey || e.altKey || !S.map) return;
    const k = e.key;
    const act = {
      j: () => step(1), k: () => step(-1), a: () => decide('accepted'), r: () => decide('rejected'),
      A: () => bulkCategory('accepted'), R: () => bulkCategory('rejected'),
      u: () => { if (!S.map.undo()) toast('Nothing to undo.'); }, s: () => addManual(),
      e: () => {
        const m = S.cur && S.map.get(S.cur);
        const inp = document.getElementById('editSay');
        if (m && m.say != null && inp) { inp.focus(); inp.select(); } else startReword();
      },
      '[': () => S.pdf && showPage(S.pdf.page - 1), ']': () => S.pdf && showPage(S.pdf.page + 1),
      Escape: () => { S.range = S.anchor = null; S.cur = null; S.rewording = false; el.help.hidden = true; renderAll(); },
      '?': () => { el.help.hidden = !el.help.hidden; },
    }[k];
    if (act) { e.preventDefault(); act(); }
  }
  document.addEventListener('keydown', (e) => { S.shift = e.shiftKey; onKey(e); });
  document.addEventListener('keyup', (e) => { S.shift = e.shiftKey; });

  /* ------------------------------------------------------------ drag and drop */
  let dragDepth = 0;
  document.addEventListener('dragenter', (e) => { e.preventDefault(); dragDepth++; document.body.classList.add('dragging'); el.drop.classList.add('over'); });
  document.addEventListener('dragleave', () => { if (--dragDepth <= 0) { dragDepth = 0; document.body.classList.remove('dragging'); el.drop.classList.remove('over'); } });
  document.addEventListener('dragover', (e) => e.preventDefault());
  document.addEventListener('drop', (e) => {
    e.preventDefault();
    dragDepth = 0;
    document.body.classList.remove('dragging');
    el.drop.classList.remove('over');
    const f = e.dataTransfer.files[0];
    if (!f) return;
    if (/\.json$/i.test(f.name)) { const dt = new DataTransfer(); dt.items.add(f); el.importInput.files = dt.files; el.importInput.dispatchEvent(new Event('change')); }
    else openFile(f);
  });

  let resizeTimer;
  window.addEventListener('resize', () => { clearTimeout(resizeTimer); resizeTimer = setTimeout(() => S.pdf && S.pdf.rerender(), 200); });

  // for automated tests and the console
  window.SkipMarker = { state: S, openFile, startRun, select, decide, step };

  init();
})();
