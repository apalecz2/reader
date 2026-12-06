/* The skip map: every proposed or decided mark for one book, kept apart from the book.
 *
 * Saved as <book>.skipmap.json and autosaved in IndexedDB under the book's SHA-256.
 * Marks are word ranges [w0, w1) plus an anchor (first/last words) so they can be
 * found again if the parser changes and indices shift.
 *
 * status: pending | accepted | rejected | orphan (anchor not found after a change)
 * say:    null for a skip; a string for a spoken-form replacement (the page still shows the original)
 */
(function (global) {
  'use strict';

  const FORMAT = 'skipmap';
  const VERSION = 1;
  const ANCHOR_WORDS = 4;

  function create(book, fp) {
    const marks = new Map();
    const listeners = new Set();
    const undoStack = [];
    let sorted = null;
    let words = null; // { state: Uint8Array, at: Int32Array }
    let prefs = null;

    const anchorOf = (w0, w1) => ({
      head: book.words.slice(w0, Math.min(w1, w0 + ANCHOR_WORDS)).join(' '),
      tail: book.words.slice(Math.max(w0, w1 - ANCHOR_WORDS), w1).join(' '),
      n: w1 - w0,
    });

    function changed(info) {
      sorted = null;
      words = null;
      for (const fn of listeners) fn(info || {});
    }

    function list() {
      if (!sorted) sorted = [...marks.values()].sort((a, b) => a.w0 - b.w0 || b.w1 - a.w1);
      return sorted;
    }

    /** Per-word display state: 0 none, 1 pending skip, 2 accepted skip, 3 rejected,
     *  4 pending replacement, 5 accepted replacement. `at` = index into list(). */
    function wordInfo() {
      if (words) return words;
      const n = book.words.length;
      const state = new Uint8Array(n);
      const at = new Int32Array(n).fill(-1);
      // undecided work wins so it stays visible; skips over replacements
      const prio = { 0: 0, 3: 1, 5: 2, 2: 3, 4: 4, 1: 5 };
      list().forEach((m, idx) => {
        if (m.status === 'orphan') return;
        const rep = m.say != null;
        const s = m.status === 'rejected' ? 3 : m.status === 'accepted' ? (rep ? 5 : 2) : (rep ? 4 : 1);
        for (let i = m.w0; i < m.w1 && i < n; i++) {
          if (prio[s] > prio[state[i]]) { state[i] = s; at[i] = idx; }
        }
      });
      words = { state, at };
      return words;
    }

    function covering(i) {
      const w = wordInfo();
      return w.at[i] >= 0 ? list()[w.at[i]] : null;
    }

    /** Add or update a proposal from a run. Decisions the user already made are never overridden. */
    function upsert(p, runId) {
      const old = marks.get(p.id);
      if (old) {
        if (p.review) old.review = p.review;
        if (old.status === 'pending' && p.say != null && !old.edited) old.say = p.say;
        if (p.source && !old.source.split('+').includes(p.source)) old.source = [...new Set((old.source + '+' + p.source).split('+'))].join('+');
        old.confidence = Math.max(old.confidence || 0, p.confidence || 0);
        if (old.status === 'pending' && runId) old.run = runId;
        return false;
      }
      // the same range was already decided under another category: keep the decision
      const isRep = p.say != null;
      for (const m of marks.values()) {
        if (m.status === 'pending' || (m.say != null) !== isRep) continue;
        if (m.w0 <= p.w0 && p.w1 <= m.w1 && (m.status === 'accepted' || (m.w0 === p.w0 && m.w1 === p.w1))) return false;
      }
      marks.set(p.id, {
        id: p.id, w0: p.w0, w1: p.w1, category: p.category, reason: p.reason || '', source: p.source || 'ai',
        confidence: p.confidence == null ? 0.8 : p.confidence, review: p.review || null,
        status: p.status || 'pending', run: runId || null, anchor: anchorOf(p.w0, p.w1),
        say: p.say == null ? null : p.say,
      });
      return true;
    }

    function addProposals(list_, runId) {
      let added = 0;
      for (const p of list_) if (upsert(p, runId)) added++;
      if (list_.length) changed({ added });
      return added;
    }

    /** End of a run: pending marks from this run that didn't survive (voting, merging) are dropped. */
    function finishRun(runId, finalList) {
      const keep = new Set(finalList.map((p) => p.id));
      for (const [id, m] of marks) if (m.run === runId && m.status === 'pending' && !keep.has(id)) marks.delete(id);
      for (const p of finalList) upsert(p, runId);
      changed({});
    }

    function setStatus(ids, status) {
      const prev = [];
      for (const id of ids) {
        const m = marks.get(id);
        if (!m || m.status === status || m.status === 'orphan') continue;
        prev.push([id, m.status]);
        m.status = status;
      }
      if (prev.length) { undoStack.push({ type: 'status', prev }); changed({ status }); }
      return prev.length;
    }

    function addManual(w0, w1, category, say) {
      const id = 'u_' + Date.now().toString(36);
      const rep = say != null;
      marks.set(id, { id, w0, w1, category: category || (rep ? 'reword' : 'other'), reason: rep ? 'Reworded by you' : 'Marked by you',
        source: 'manual', confidence: 1, review: null, status: 'accepted', run: null, anchor: anchorOf(w0, w1),
        say: rep ? say : null, edited: rep });
      undoStack.push({ type: 'add', id });
      changed({ added: 1 });
      return id;
    }

    /** Change what a replacement says (your edit wins over later runs). */
    function setSay(id, say) {
      const m = marks.get(id);
      if (!m || m.say == null || m.say === say) return false;
      undoStack.push({ type: 'say', id, prev: m.say, prevStatus: m.status, prevEdited: !!m.edited });
      m.say = say;
      m.edited = true;
      if (m.status === 'pending') m.status = 'accepted';
      changed({ say: true });
      return true;
    }

    function undo() {
      const u = undoStack.pop();
      if (!u) return null;
      if (u.type === 'status') for (const [id, s] of u.prev) { const m = marks.get(id); if (m) m.status = s; }
      if (u.type === 'say') { const m = marks.get(u.id); if (m) { m.say = u.prev; m.status = u.prevStatus; m.edited = u.prevEdited; } }
      if (u.type === 'add') marks.delete(u.id);
      changed({ undo: true });
      return u;
    }

    /** Words the reader should skip (accepted skip marks). */
    function skipped() {
      const out = new Uint8Array(book.words.length);
      for (const m of marks.values()) if (m.status === 'accepted' && m.say == null) out.fill(1, m.w0, Math.min(m.w1, out.length));
      return out;
    }

    /** What the reader speaks: skip[i] = 1 means don't speak word i; say.get(i) = {w1, text} means
     *  speak `text` in place of words [i, w1). Skips win where a skip and a replacement overlap. */
    function spoken() {
      const skip = skipped();
      const say = new Map();
      const reps = list().filter((m) => m.status === 'accepted' && m.say != null);
      for (const m of reps) {
        let clash = false;
        for (let i = m.w0; i < m.w1; i++) if (skip[i] === 1) clash = true;
        if (clash) continue;
        say.set(m.w0, { w1: m.w1, text: m.say });
        for (let i = m.w0; i < m.w1; i++) skip[i] = 2; // 2 = replaced (spoken via `say`)
      }
      return { skip, say };
    }

    function counts() {
      const c = { pending: 0, accepted: 0, rejected: 0, orphan: 0, total: marks.size };
      for (const m of marks.values()) c[m.status]++;
      return c;
    }

    function toJSON() {
      return {
        format: FORMAT, version: VERSION, saved: new Date().toISOString(),
        book: { title: book.title, kind: book.kind, words: book.words.length },
        docFingerprint: fp, parser: global.Blocks.PARSER, prefs,
        marks: list().map(({ run, ...m }) => m),
      };
    }

    /* ---------------------------------------------------- loading + re-anchoring */
    const at = (i, phrase) => book.words.slice(i, i + phrase.split(' ').length).join(' ') === phrase;

    function reanchor(m) {
      const a = m.anchor;
      if (!a) return m.w1 <= book.words.length;
      const fits = (w0) => at(w0, a.head) && at(w0 + a.n - a.tail.split(' ').length, a.tail);
      if (fits(m.w0)) return true;
      const first = a.head.split(' ')[0];
      let best = -1;
      for (let d = 1; d < 20000; d++) {
        for (const w0 of [m.w0 - d, m.w0 + d]) {
          if (w0 >= 0 && w0 < book.words.length && book.words[w0] === first && fits(w0)) { best = w0; break; }
        }
        if (best >= 0) break;
      }
      if (best < 0) return false;
      m.w0 = best;
      m.w1 = best + a.n;
      return true;
    }

    function load(json) {
      if (!json || json.format !== FORMAT) throw new Error('Not a skipmap file.');
      const sameBook = json.docFingerprint === fp;
      const sameParser = json.parser && json.parser.version === global.Blocks.PARSER.version && json.parser.name === global.Blocks.PARSER.name;
      let moved = 0, lost = 0;
      marks.clear();
      undoStack.length = 0;
      for (const raw of json.marks || []) {
        const m = { review: null, run: null, ...raw };
        if (!(sameBook && sameParser) || !m.anchor || !at(m.w0, m.anchor.head)) {
          const w0 = m.w0;
          if (reanchor(m)) { if (m.w0 !== w0) moved++; } else { m.status = 'orphan'; lost++; }
        }
        marks.set(m.id, m);
      }
      prefs = json.prefs || prefs;
      changed({ loaded: true });
      return { sameBook, moved, lost, total: marks.size };
    }

    return {
      list, get: (id) => marks.get(id), wordInfo, covering, addProposals, finishRun, setStatus, addManual, setSay,
      undo, skipped, spoken, counts, toJSON, load, anchorOf,
      get prefs() { return prefs; }, set prefs(p) { prefs = p; },
      clear() { marks.clear(); undoStack.length = 0; changed({}); },
      onChange(fn) { listeners.add(fn); return () => listeners.delete(fn); },
      get size() { return marks.size; },
    };
  }

  /* ---------------------------------------------------- IndexedDB autosave */
  let dbp = null;
  function db() {
    if (!dbp) {
      dbp = new Promise((res, rej) => {
        const r = indexedDB.open('skip_marker', 1);
        r.onupgradeneeded = () => r.result.createObjectStore('maps');
        r.onsuccess = () => res(r.result);
        r.onerror = () => rej(r.error);
      });
    }
    return dbp;
  }
  async function idb(mode, fn) {
    const d = await db();
    return new Promise((res, rej) => {
      const tx = d.transaction('maps', mode);
      const req = fn(tx.objectStore('maps'));
      tx.oncomplete = () => res(req && req.result);
      tx.onerror = () => rej(tx.error);
    });
  }
  const store = {
    save: (fp, json) => idb('readwrite', (s) => s.put(json, fp)),
    load: (fp) => idb('readonly', (s) => s.get(fp)),
    remove: (fp) => idb('readwrite', (s) => s.delete(fp)),
  };

  global.SkipMap = { create, store, FORMAT, VERSION };
})(window);
