/* Natural voice: Kokoro speech from the local focal_voice server, driving the reader.
 *
 * The book is cut into segments of about a sentence. Segment boundaries are fixed per
 * book, so a segment heard once is cached and resuming after a pause, or going back
 * a little, plays instantly. Each segment comes back as a WAV file plus the start time
 * of every word in it, and the playing audio's clock moves the RSVP word and the page
 * highlight. Audio and text can't drift apart, because both come from the same clock.
 *
 * Exact timing. The word start times come from Kokoro's own phoneme durations (see
 * tts.py), not estimates. On this side:
 *   - the audio clock is read every frame. On a frame where the browser hasn't updated
 *     currentTime it is extrapolated by the playback rate, but only once the clock has
 *     been seen moving: for a frame or two after 'playing' it stands still while output
 *     starts, and running ahead then made words jump forward and back;
 *   - the shown word never steps backwards within a sentence, and a word shorter
 *     than a frame is still shown for one frame instead of being skipped;
 *   - the word is chosen for the moment the frame actually reaches the screen (about
 *     one refresh interval after it's drawn), not the moment it's computed, with half
 *     a frame more so frame rounding errs equally early and late;
 *   - nothing from a new sentence is shown until its audio really starts ('playing');
 *   - Settings > Voice sync shifts words earlier or later for output devices whose
 *     latency the browser doesn't know about (some Bluetooth headphones).
 *
 * Speed. The set wpm is split between Kokoro's own speaking speed and pitch-preserving
 * playback speed-up in the browser: Kokoro stays at its natural ~1.3× while the browser
 * stretches up to ~2.4×, and Kokoro only speeds up beyond that (see PB_COMFORT for
 * the measurements behind this). Playback speed applies instantly, so changing wpm
 * never re-synthesizes or interrupts anything.
 * Like the browser-voice path, each voice's real pace (syllables per minute) is learned
 * so the book as a whole averages the set wpm. Here it is measured exactly, from the
 * length of each audio segment.
 *
 * Keeping it smooth on any machine. The server reports how fast it synthesizes
 * (its realtime multiple). From that the client sets:
 *   - how far ahead it buffers (more on slow machines, less on fast GPUs),
 *   - whether to split the first sentence after play/seek so audio starts sooner,
 *   - as a last resort, when synthesis couldn't keep up with playback, more of the
 *     speed-up from Kokoro: faster speech is shorter audio and cheaper to make. This
 *     costs clarity, so it only happens when playback would otherwise stall.
 */
(function (global) {
  'use strict';

  const PB_MIN = 0.5, PB_MAX = 4;          // browser playback-rate range (pitch preserved)
  const KS_MIN = 0.7, KS_NATURAL = 1.3, KS_MAX = 2.5; // Kokoro speed range
  // How the speed-up is split (measured: speech-recognition error rates on 24 sentences
  // at 450-750 wpm, Kokoro audio through Chrome's own pitch-kept playback). Up to
  // ~2.5x, time-stretching the browser does keeps speech more intelligible than
  // Kokoro speaking faster: at 450 wpm Kokoro 1.8x tripled the errors of 1.3x plus
  // stretch. Past that, stretching breaks down, and handing the rest to Kokoro wins
  // (at 750 wpm: 58-63% errors vs 73%). So Kokoro stays natural and the browser
  // stretches up to PB_COMFORT, and only beyond that does Kokoro speed up.
  const PB_COMFORT = 2.4;
  const BASE_WPM = 160;                    // Kokoro at speed 1, a starting guess
  const K_TAU_S = 60;                      // averaging window for the voice's pace (audio seconds)
  const MAX_CACHE = 48;                    // client-side segments kept (blob URLs)
  const ERR_WINDOW_MS = 30000, MAX_ERRORS = 3;
  const SILENT_URL = 'data:audio/wav;base64,UklGRiQAAABXQVZFZm10IBAAAAABAAEAQB8AAIA+AAACABAAZGF0YQAAAAA=';

  const clamp = (v, lo, hi) => Math.max(lo, Math.min(hi, v));

  function silentWav(sec) {
    const rate = 8000, n = Math.max(1, Math.round(sec * rate));
    const buf = new ArrayBuffer(44 + n * 2), v = new DataView(buf);
    const str = (o, s) => { for (let i = 0; i < s.length; i++) v.setUint8(o + i, s.charCodeAt(i)); };
    str(0, 'RIFF'); v.setUint32(4, 36 + n * 2, true); str(8, 'WAVE'); str(12, 'fmt ');
    v.setUint32(16, 16, true); v.setUint16(20, 1, true); v.setUint16(22, 1, true);
    v.setUint32(24, rate, true); v.setUint32(28, rate * 2, true); v.setUint16(32, 2, true);
    v.setUint16(34, 16, true); str(36, 'data'); v.setUint32(40, n * 2, true);
    return new Blob([buf], { type: 'audio/wav' });
  }

  /** Friendly label for a Kokoro voice id like "af_heart". */
  const ACCENT = { a: 'American', b: 'British' };
  function voiceLabel(id) {
    const m = /^([a-z])([fm])_(.+)$/.exec(id);
    if (!m) return id;
    const name = m[3].charAt(0).toUpperCase() + m[3].slice(1);
    return `${name} (${ACCENT[m[1]] || m[1]} ${m[2] === 'f' ? 'female' : 'male'})`;
  }
  /** Voices the server can read English with (it phonemizes en-us / en-gb). */
  const isEnglishVoice = (id) => /^[ab][fm]_/.test(id);

  function create(h) {
    // h: { getBook, getSettings, spokenForm, unitsOf, unitsPerWord, SENTENCE_END, CLAUSE_END,
    //      onWord(i), onEnd(), onState(), onError(msg, fatal), save(), log(type, data) }
    const base = location.protocol === 'file:' ? 'http://127.0.0.1:8765' : '';
    const sid = Math.random().toString(36).slice(2, 10);
    const info = { status: 'unknown', voices: [], default: 'af_heart', device: '', rtf: 0 };
    const G = {
      gen: 0, active: false, abort: null,
      book: null, ends: null,
      queue: [], nextFrom: 0, waiting: false, seekTo: null,
      cur: null, el: null, lastIdx: -1, trackTok: 0,
      started: false,                        // the current segment's audio is really playing
      clockCt: -1, clockWall: 0, clockMoving: false, frameMs: 16.7, lastFrame: 0,
      buffering: false, wallStart: 0, prevEnd: 0, unitsFrom: 0, seekTimer: 0, pumping: false,
      cache: new Map(),
      errors: [],
      disabled: false,     // gave up after repeated failures (until re-enabled)
      // calibration (per voice)
      voiceKey: null, k: 0, kSeen: 0,
      upm: 0, upmSeen: 0,  // measured pace including stalls, for the readout
      lastKs: 0, lastPb: 0,
    };
    const els = [new Audio(), new Audio()];
    for (const el of els) {
      el.preload = 'auto';
      el.preservesPitch = true; el.mozPreservesPitch = true; el.webkitPreservesPitch = true;
      el._key = '';
    }
    let pollTimer = 0;

    /* ------------------------------------------------ server status */
    async function refresh() {
      clearTimeout(pollTimer);
      const ctl = new AbortController();
      const t = setTimeout(() => ctl.abort(), 2500);
      try {
        const r = await fetch(base + '/api/status', { signal: ctl.signal, cache: 'no-store' });
        if (!r.ok) throw new Error('HTTP ' + r.status);
        const j = await r.json();
        Object.assign(info, j);
      } catch (_) {
        info.status = 'offline';
      } finally {
        clearTimeout(t);
      }
      h.onState();
      // loading: watch closely; ready: occasional check; offline: in case it's started later
      pollTimer = setTimeout(refresh, info.status === 'loading' ? 1000 : info.status === 'ready' ? 30000 : 15000);
      return info;
    }

    const usable = () => !G.disabled && (info.status === 'ready' || info.status === 'loading');
    const voice = () => {
      const want = h.getSettings().nvVoice;
      return want && info.voices.includes(want) ? want : info.default;
    };
    const smartTag = () => (h.getSettings().smart ? 's' : 'p');

    /* ------------------------------------------------ calibration */
    function syncVoice() {
      const key = 'kokoro:' + voice();
      if (G.voiceKey === key) return;
      G.voiceKey = key;
      const saved = (h.getSettings().voiceK || {})[key];
      G.k = (saved && saved.k) || BASE_WPM * h.unitsPerWord();
      G.kSeen = saved ? (saved.ms || 0) / 1000 : 0;
      G.upm = 0; G.upmSeen = 0;
    }

    /** Total speed-up wanted over Kokoro at speed 1 and playback 1. */
    function factor() {
      const s = h.getSettings();
      syncVoice();
      return s.autoPace ? (s.wpm * h.unitsPerWord()) / G.k : s.wpm / BASE_WPM;
    }

    /** Kokoro's speed for the next segment (the browser's playback rate does the rest). */
    function chooseKs() {
      const f = factor();
      let ks = Math.min(f, KS_NATURAL);       // Kokoro alone, up to its natural range
      ks = Math.max(ks, f / PB_COMFORT);      // past comfortable stretching, Kokoro takes the rest
      // Last resort, only if synthesis can't keep up with playback (it would stall):
      // faster speech is shorter audio, so cheaper to make.
      const rtf = info.rtf || 0;
      if (rtf) ks = Math.max(ks, f / (0.9 * rtf));
      return clamp(Math.round(ks / 0.05) * 0.05, KS_MIN, KS_MAX);
    }

    const pbFor = (piece) => clamp(factor() / piece.data.ks, PB_MIN, PB_MAX);
    /** Was this segment made at a Kokoro speed that still suits the set pace? */
    const suits = (piece) => !piece.data || piece.silent || Math.abs(piece.data.ks - chooseKs()) < 0.12;
    const atCeiling = () => factor() > KS_MAX * PB_MAX * 1.01;

    function learn(piece) {
      const d = piece.data;
      if (piece.units < 3 || d.speechS < 0.4) return;
      const kObs = (piece.units / d.audioS) * 60 / d.ks; // syllables/min at speed 1
      const sec = d.audioS * d.ks;                       // as if spoken at speed 1
      const w = Math.max(1 - Math.exp(-sec / K_TAU_S), sec / (G.kSeen + sec));
      G.k += w * (kObs - G.k);
      G.kSeen = Math.min(G.kSeen + sec, 10 * K_TAU_S);
      const s = h.getSettings();
      s.voiceK = Object.assign({}, s.voiceK, { [G.voiceKey]: { k: Math.round(G.k), ms: Math.round(G.kSeen * 1000) } });
      h.save();
    }

    function learnActual(units, ms) {
      if (units < 3 || ms < 400) return;
      const obs = (units / ms) * 60000;
      const w = Math.max(1 - Math.exp(-ms / 20000), ms / (G.upmSeen + ms));
      G.upm += w * (obs - G.upm);
      G.upmSeen += ms;
    }

    /* ------------------------------------------------ segmentation (fixed per book) */
    function ensureBook() {
      const book = h.getBook();
      if (G.book === book) return book;
      G.book = book;
      for (const p of G.cache.values()) if (p.data && p.data.url) URL.revokeObjectURL(p.data.url);
      G.cache.clear();
      const { words, flags } = book;
      const ends = [];
      let len = 0;
      for (let j = 0; j < words.length; j++) {
        len++;
        const w = words[j];
        if (j === words.length - 1 || (flags[j] & 1) || (len >= 5 && h.SENTENCE_END.test(w)) ||
            (len >= 28 && h.CLAUSE_END.test(w)) || len >= 45) { ends.push(j); len = 0; }
      }
      G.ends = Int32Array.from(ends);
      return book;
    }

    function segEnd(i) {
      const e = G.ends;
      let lo = 0, hi = e.length - 1;
      while (lo < hi) { const mid = (lo + hi) >> 1; if (e[mid] >= i) hi = mid; else lo = mid + 1; }
      return e[lo];
    }

    const keyOf = (s, e) => `${voice()}|${smartTag()}|${s}:${e}`;

    function cacheGet(key) {
      const p = G.cache.get(key);
      if (p) { G.cache.delete(key); G.cache.set(key, p); }
      return p;
    }
    function cachePut(p) {
      const prev = G.cache.get(p.key);
      if (prev && prev !== p && prev.data && prev.data.url && !G.queue.includes(prev) &&
          !els.some((el) => el._key === p.key && el.src === prev.data.url)) URL.revokeObjectURL(prev.data.url);
      G.cache.set(p.key, p);
      while (G.cache.size > MAX_CACHE) {
        const [k, old] = G.cache.entries().next().value;
        if (G.queue.includes(old) || els.some((el) => el._key === k)) { G.cache.delete(k); G.cache.set(k, old); break; }
        G.cache.delete(k);
        if (old.data && old.data.url) URL.revokeObjectURL(old.data.url);
      }
    }
    function findCachedContaining(i) {
      const v = voice(), tag = smartTag();
      for (const p of G.cache.values()) if (p.voice === v && p.tag === tag && p.s <= i && i <= p.e && p.data && suits(p)) return p;
      return null;
    }

    function gapFor(e) {
      const book = G.book, smart = h.getSettings().smart;
      if (book.flags[e] & 1) return smart ? 450 : 180;
      if (h.SENTENCE_END.test(book.words[e])) return smart ? 200 : 80;
      if (h.CLAUSE_END.test(book.words[e])) return smart ? 120 : 50;
      return 0;
    }

    function newPiece(s, e) {
      const words = [];
      let units = 0;
      for (let k = s; k <= e; k++) {
        const w = h.spokenForm(G.book.words[k]);
        words.push(w);
        units += h.unitsOf(w);
      }
      return { s, e, key: keyOf(s, e), voice: voice(), tag: smartTag(), words, units, gap: gapFor(e),
               data: null, promise: null, silent: !words.some(Boolean) };
    }

    /** Plan the next segment to play, starting at G.nextFrom. */
    function planNext(first) {
      const from = G.nextFrom;
      let p = first ? findCachedContaining(from) : cacheGet(keyOf(from, segEnd(from)));
      if (!p && !first) {
        // a cached remainder (after a fast-start head) also counts
        for (const c of G.cache.values()) if (c.s === from && c.voice === voice() && c.tag === smartTag()) { p = c; break; }
      }
      if (p && !suits(p)) p = null; // made for a very different pace: make it again
      if (!p) {
        let e = segEnd(from);
        // Fast start: on slower machines, speak the first few words of a long sentence
        // on their own so the voice starts sooner; the rest follows seamlessly.
        if (first && e - from > 14 && (!info.rtf || info.rtf < 8)) {
          let cut = -1;
          for (let j = from + 5; j <= Math.min(from + 12, e - 4); j++) if (h.CLAUSE_END.test(G.book.words[j])) { cut = j; break; }
          e = cut >= 0 ? cut : from + 8;
        }
        p = newPiece(from, e);
      }
      G.nextFrom = p.e + 1;
      G.queue.push(p);
      return p;
    }

    /* ------------------------------------------------ fetching */
    class Stale extends Error {}

    async function fetchPiece(p, gen) {
      if (p.data) return;
      if (p.silent) {
        const s = h.getSettings();
        const wall = Math.min(1.5, ((p.e - p.s + 1) * 60) / s.wpm);
        const ks = 1, audioS = wall * clamp(factor(), PB_MIN, PB_MAX);
        p.data = { url: URL.createObjectURL(silentWav(audioS)), starts: p.words.map((_, k) => (k * audioS) / p.words.length), speechS: 0, audioS, ks };
        cachePut(p);
        return;
      }
      const ks = chooseKs();
      const body = JSON.stringify({ words: p.words, voice: p.voice, speed: ks, gap: p.gap / ks, sid, gen, prio: p === G.queue[0] ? 0 : 1 });
      for (;;) {
        if (gen !== G.gen) throw new Stale();
        let r;
        try {
          // text/plain keeps this a "simple" request: no CORS preflight from file://
          r = await fetch(base + '/api/synth', { method: 'POST', body, headers: { 'Content-Type': 'text/plain' }, signal: G.abort.signal });
        } catch (err) {
          if (err.name === 'AbortError' || gen !== G.gen) throw new Stale();
          info.status = 'offline';
          throw Object.assign(new Error('The natural voice server isn’t responding.'), { offline: true });
        }
        if (r.status === 409) throw new Stale();
        if (r.status === 503) { // still loading the model
          info.status = 'loading';
          setBuffering(true);
          await new Promise((res) => setTimeout(res, 800));
          continue;
        }
        if (!r.ok) {
          let msg = 'HTTP ' + r.status;
          try { msg = (await r.json()).error || msg; } catch (_) { /* not JSON */ }
          throw new Error(msg);
        }
        const starts = JSON.parse(r.headers.get('X-Starts') || '[]');
        const blob = await r.blob();
        if (gen !== G.gen) throw new Stale();
        const rtf = +r.headers.get('X-Rtf');
        if (rtf) info.rtf = rtf;
        if (info.status !== 'ready') { info.status = 'ready'; h.onState(); }
        p.data = {
          url: URL.createObjectURL(blob), starts,
          speechS: +r.headers.get('X-Speech-S') || 0, audioS: +r.headers.get('X-Audio-S') || 0,
          ks, synthMs: +r.headers.get('X-Synth-Ms') || 0, cached: r.headers.get('X-Cached') === '1',
          exact: r.headers.get('X-Timing') === 'exact',
        };
        G.exact = p.data.exact;
        h.log('nv-seg', { s: p.s, e: p.e, ks, audio: +p.data.audioS.toFixed(2), synthMs: p.data.synthMs, cached: p.data.cached });
        learn(p);
        cachePut(p);
        return;
      }
    }

    /** Seconds of listening (wall time) buffered after the current segment. */
    function aheadSeconds() {
      const s = h.getSettings();
      let sec = 0;
      for (const p of G.queue.slice(1)) {
        sec += p.data ? p.data.audioS / pbFor(p) : ((p.e - p.s + 1) * 60) / s.wpm;
      }
      return sec;
    }

    function targetAhead() {
      const rtf = info.rtf || 3;
      const margin = rtf / clamp(factor() / chooseKs(), 1, PB_MAX); // synthesis headroom
      return margin > 6 ? 8 : margin > 3 ? 15 : 30;
    }

    async function pump() {
      if (G.pumping) return;
      G.pumping = true;
      const gen = G.gen;
      try {
        while (gen === G.gen && G.active) {
          // first make sure everything planned is fetched, in order
          const need = G.queue.find((p) => !p.data);
          if (need) {
            try {
              await fetchPiece(need, gen);
            } catch (err) {
              if (err instanceof Stale) return;
              if (!pieceFailed(need, err)) return;
            }
            if (gen !== G.gen) return;
            if (need === G.queue[0]) tryPlay(); else if (need === G.queue[1]) preloadNext();
            continue;
          }
          const n = G.book.words.length;
          if (G.nextFrom >= n || G.queue.length >= 16 || (G.queue.length >= 3 && aheadSeconds() >= targetAhead())) return;
          planNext(false);
        }
      } finally {
        G.pumping = false;
      }
    }

    /** A segment failed. Returns true if reading can carry on (silently through it). */
    function pieceFailed(p, err) {
      const now = Date.now();
      G.errors = G.errors.filter((t) => now - t < ERR_WINDOW_MS);
      G.errors.push(now);
      h.log('nv-error', { s: p.s, e: p.e, msg: String(err.message || err) });
      if (err.offline || G.errors.length >= MAX_ERRORS) {
        halt();
        if (!err.offline) G.disabled = true; // the server is up but failing: stop using it
        h.onError(err.offline ? 'The natural voice server stopped responding.' : 'The natural voice keeps failing: ' + err.message, true);
        refresh();
        return false;
      }
      h.onError('Natural voice skipped a passage: ' + err.message, false);
      p.silent = true; // keep reading through it without sound
      return true;
    }

    /* ------------------------------------------------ playback */
    function unlock() {
      // Safari only lets an element play if it was first played during a user gesture.
      // start() runs from the play key/button, so prime both elements now.
      for (const el of els) {
        if (el._unlocked) continue;
        el._unlocked = true;
        el.src = SILENT_URL;
        el._key = '';
        const pr = el.play();
        if (pr) pr.then(() => { if (el.src === SILENT_URL) el.pause(); }).catch(() => {});
      }
    }

    function setBuffering(on) {
      if (G.buffering === on) return;
      G.buffering = on;
      h.onState();
    }

    function applyRate(el, p) {
      const pb = pbFor(p);
      G.lastPb = pb;
      G.lastKs = p.data.ks;
      el.defaultPlaybackRate = pb;
      el.playbackRate = pb;
      el.preservesPitch = true; el.mozPreservesPitch = true; el.webkitPreservesPitch = true;
    }

    function elementFor(p) {
      return els.find((el) => el._key === p.key) || els.find((el) => el !== G.el) || els[0];
    }

    function preloadNext() {
      const next = G.queue[1];
      if (!next || !next.data) return;
      const el = els.find((x) => x !== G.el);
      if (el._key === next.key) return;
      el.src = next.data.url;
      el._key = next.key;
      el.load();
    }

    function tryPlay() {
      if (!G.active || !G.waiting) return;
      const p = G.queue[0];
      if (!p || !p.data) { setBuffering(true); return; }
      G.waiting = false;
      setBuffering(false);
      playPiece(p, G.seekTo == null ? p.s : G.seekTo);
      G.seekTo = null;
      h.onState(); // refresh the readout (fresh pace measurement, no longer waiting)
    }

    function playPiece(p, at) {
      const gen = G.gen;
      const el = elementFor(p);
      if (G.el && G.el !== el) G.el.pause();
      if (el._key !== p.key) { el.src = p.data.url; el._key = p.key; }
      G.el = el;
      G.cur = p;
      G.wallStart = performance.now();
      G.unitsFrom = at;
      G.lastIdx = at - 1; // so the first word gets its frame too (see startTracking)
      G.started = false;
      G.clockCt = -1;
      applyRate(el, p);
      G.clockMoving = false;
      el.onplaying = () => { if (gen === G.gen) { G.started = true; G.clockCt = -1; G.clockMoving = false; } };
      const t = at > p.s ? p.data.starts[at - p.s] || 0 : 0;
      const seek = () => { try { el.currentTime = t; } catch (_) { /* not seekable yet */ } };
      if (el.readyState >= 1) seek(); else el.addEventListener('loadedmetadata', seek, { once: true });
      el.onended = () => { if (gen === G.gen) pieceEnded(p); };
      el.onerror = () => {
        if (gen !== G.gen || !el.error) return;
        if (pieceFailed(p, new Error('audio could not be played'))) pieceEnded(p);
      };
      const pr = el.play();
      if (pr) pr.then(() => applyRate(el, p)).catch((err) => {
        if (gen !== G.gen || err.name === 'AbortError') return;
        halt();
        h.onError(err.name === 'NotAllowedError' ? 'blocked' : 'Audio playback failed: ' + err.message, err.name !== 'NotAllowedError');
      });
      startTracking();
      preloadNext();
      pump();
    }

    function pieceEnded(p) {
      const now = performance.now();
      let units = 0;
      for (let k = Math.max(G.unitsFrom, p.s); k <= p.e; k++) units += h.unitsOf(p.words[k - p.s]);
      learnActual(units, now - (G.prevEnd || G.wallStart));
      G.prevEnd = now;
      G.queue.shift();
      if (p.e >= G.book.words.length - 1) { halt(); h.onEnd(); return; }
      // the next sentence's first word appears when its audio starts, not before
      G.waiting = true;
      tryPlay(); // shows "buffering" only if the next sentence isn't ready
      pump();
    }

    function startTracking() {
      const tok = ++G.trackTok;
      const step = (ts) => {
        if (tok !== G.trackTok || !G.active) return;
        const now = performance.now();
        // refresh interval (60 Hz, 120 Hz ProMotion…), from rAF timestamps
        if (ts && G.lastFrame) {
          const dt = ts - G.lastFrame;
          if (dt > 4 && dt < 50) G.frameMs += 0.1 * (dt - G.frameMs);
        }
        G.lastFrame = ts || 0;
        const el = G.el, p = G.cur;
        if (el && p && p.data && G.started && !el.paused && !G.waiting) {
          const pb = el.playbackRate || 1;
          const ct = el.currentTime;
          let t = ct;
          if (ct !== G.clockCt) {
            if (G.clockCt >= 0) G.clockMoving = true; // changed since we last looked: it's running
            G.clockCt = ct; G.clockWall = now;
          } else if (G.clockMoving) {
            t = ct + (Math.min(1.5 * G.frameMs, now - G.clockWall) / 1000) * pb;
          }
          // Pick the word for when this frame is on screen (about one refresh from now),
          // plus half a frame so the unavoidable 0-1 frame rounding is centred on zero
          // rather than always late. Voice sync: + = words earlier.
          const leadMs = (document.hidden ? 0 : 1.5 * G.frameMs) + (+h.getSettings().nvSync || 0);
          t += (leadMs / 1000) * pb;
          const st = p.data.starts;
          let lo = 0, hi = st.length - 1;
          while (lo < hi) { const mid = (lo + hi + 1) >> 1; if (st[mid] <= t) lo = mid; else hi = mid - 1; }
          let idx = Math.max(p.s + lo, G.unitsFrom);
          if (G.lastIdx >= p.s - 1) {
            if (idx < G.lastIdx) idx = G.lastIdx;                                   // never backwards
            else if (idx - G.lastIdx <= 3 && !document.hidden) idx = Math.min(idx, G.lastIdx + 1); // no skipped words
          }
          if (idx !== G.lastIdx) { G.lastIdx = idx; h.onWord(idx); }
        }
        // rAF stops in background tabs; a timer keeps position (and saving) up to date
        if (document.hidden) setTimeout(step, 250); else requestAnimationFrame(step);
      };
      step();
    }

    /** Stop audio and pending work, keeping the cache. */
    function halt() {
      G.gen++;
      G.active = false;
      G.waiting = false;
      clearTimeout(G.seekTimer);
      if (G.abort) G.abort.abort();
      G.abort = null;
      for (const el of els) { el.onended = null; el.onerror = null; el.pause(); }
      G.queue = [];
      G.cur = null;
      setBuffering(false);
    }

    /* ------------------------------------------------ public */
    function start(i) {
      halt();
      unlock();
      ensureBook();
      syncVoice();
      G.gen++;
      G.active = true;
      G.abort = new AbortController();
      G.prevEnd = 0;
      G.nextFrom = i;
      G.waiting = true;
      G.seekTo = i;
      planNext(true);
      h.log('nv-start', { i, voice: voice(), rtf: info.rtf });
      tryPlay();
      pump();
    }

    function seek(i) {
      if (!G.active && !G.seekTimer) return;
      const p = G.cur;
      if (G.active && p && p.data && !G.waiting && i >= p.s && i <= p.e) {
        // inside the playing segment: just move the playhead
        try { G.el.currentTime = p.data.starts[i - p.s] || 0; } catch (_) { /* ignore */ }
        G.clockCt = -1;
        G.clockMoving = false;
        G.unitsFrom = i; G.lastIdx = -1; G.prevEnd = 0; G.wallStart = performance.now();
        return;
      }
      halt(); // silence at once; restart after rapid key presses settle
      G.seekTimer = setTimeout(() => { G.seekTimer = 0; start(i); }, 120);
    }

    function stop() {
      halt();
      G.seekTimer = 0;
    }

    function updateRate() {
      if (G.active && G.el && G.cur && G.cur.data) applyRate(G.el, G.cur);
      G.upm = 0; G.upmSeen = 0; // the readout was for the old pace
      // Sentences buffered for a very different pace would play over- or under-stretched
      // until the buffer drained (up to 30 s): drop them and make them again. The one
      // playing now carries on, just at the new playback rate.
      if (!G.active) return;
      const k = G.queue.findIndex((q, j) => j > 0 && q.data && !suits(q));
      if (k > 0) {
        h.log('nv-rebuffer', { from: G.queue[k].s, ks: chooseKs() });
        G.nextFrom = G.queue[k].s;
        G.queue.length = k;
        const next = els.find((el) => el !== G.el);
        if (next) next._key = ''; // its preloaded audio is stale now
        pump();
      }
    }

    /** Forget this voice's calibration and the client cache (voice reset). */
    function reset() {
      const s = h.getSettings();
      const key = 'kokoro:' + voice();
      if (s.voiceK && key in s.voiceK) { delete s.voiceK[key]; h.save(); }
      halt();
      for (const p of G.cache.values()) if (p.data && p.data.url) URL.revokeObjectURL(p.data.url);
      G.cache.clear();
      for (const el of els) el._key = '';
      G.voiceKey = null;
      G.errors = [];
      G.disabled = false;
    }

    function voiceChanged() {
      G.voiceKey = null;
      G.upm = 0; G.upmSeen = 0;
    }

    const actualWpm = () => (G.upm ? G.upm / h.unitsPerWord() : 0);

    /** View model for the pace readout. */
    function paceView(set) {
      let label = 'actual', num = '…', note = '', cls = '';
      const f = factor();
      const pb = clamp(f / chooseKs(), PB_MIN, PB_MAX);
      let tip = `Set pace ${set} wpm. Natural voice (Kokoro, ${voice()}) on ${info.device || 'this computer'}`;
      if (info.rtf) tip += `, synthesizing at ${info.rtf.toFixed(1)}× realtime`;
      tip += `. Speaking at Kokoro speed ×${chooseKs().toFixed(2)} with playback ×${pb.toFixed(2)} (pitch kept). `;
      if (G.active && G.buffering) {
        label = 'voice'; note = info.status === 'loading' ? 'loading' : 'buffering'; cls = 'slow';
        tip += info.status === 'loading' ? 'The voice model is still loading.' : 'Waiting for the next sentence to be synthesized.';
      } else {
        const p = Math.round(actualWpm() / 5) * 5;
        if (p) {
          const diff = Math.round(((p - set) / set) * 100);
          num = String(p);
          if (atCeiling()) { note = 'voice max'; cls = 'slow'; } else if (Math.abs(diff) >= 3) note = `${diff > 0 ? '+' : '−'}${Math.abs(diff)}%`;
          if (!cls) cls = Math.abs(diff) < 5 ? 'ok' : diff < 0 ? 'slow' : 'fast';
        } else tip += 'Measuring… ';
      }
      if (info.rtf && pb > info.rtf * 0.8) tip += 'This computer synthesizes barely faster than the voice is played, so it may pause to buffer: try a lower pace. ';
      if (atCeiling()) tip += 'This is as fast as the natural voice goes; lower the pace or use a browser voice. ';
      else if (h.getSettings().autoPace) tip += 'Auto-match sets the speed so the book averages the set pace.';
      return { label, num, note, cls, tip };
    }

    function report() {
      return [
        `natural voice: ${info.status} · ${info.device || '?'} · provider ${info.provider || '?'} · ${info.machine || ''}`,
        `  word timings ${info.timings || '?'} · sync offset ${+h.getSettings().nvSync || 0} ms · frame ${G.frameMs.toFixed(1)} ms`,
        `  voice ${voice()} · rtf ${info.rtf || '?'}× · bench ${JSON.stringify(info.bench || {})} · threads ${info.threads || '?'}`,
        `  k ${Math.round(G.k)} syl/min (from ${Math.round(G.kSeen)} s) · factor ${G.book ? factor().toFixed(2) : '?'} · ks ${G.lastKs} · pb ${G.lastPb.toFixed ? G.lastPb.toFixed(2) : G.lastPb} · cache ${G.cache.size} · server ${base || location.origin}`,
      ];
    }

    return {
      info, refresh, usable, start, enable: () => { G.disabled = false; G.errors = []; }, seek, stop, updateRate, reset, voiceChanged,
      actualWpm, atCeiling, paceView, report, voice,
      get active() { return G.active; },
      get buffering() { return G.buffering || (G.active && G.waiting); },
      _G: G,
    };
  }

  global.NaturalVoice = { create, voiceLabel, isEnglishVoice };
})(window);
