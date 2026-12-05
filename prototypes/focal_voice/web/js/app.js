/* Focal Reader — RSVP reader with chapter navigation and a synced page view.
 *  Read aloud uses either the local natural voice (js/natural.js) or browser voices. */
(function () {
  'use strict';

  const $ = (id) => document.getElementById(id);
  const app = $('app');
  const root = document.documentElement;
  const { SENTENCE_END, CLAUSE_END } = window.Words;

  if (window.pdfjsLib) window.pdfjsLib.GlobalWorkerOptions.workerSrc = 'lib/pdf.worker.min.js';

  /* ================================================== settings */
  const DEFAULTS = {
    wpm: 300, size: 64, font: 'serif', smart: true, ramp: true, pivot: true,
    theme: null, pageOpen: false, tocOpen: false, panelW: null,
    tts: false, voice: '', autoPace: true, voiceK: {}, keepAwake: true,
    engine: 'auto', nvVoice: '',   // read-aloud engine: 'auto' | 'natural' | 'browser'
    nvSync: 0,                     // natural voice: show words this many ms earlier (+) / later (−)
    pageLook: 'auto', pageZoom: 1,
  };
  const store = {
    get(k, d) { try { const v = localStorage.getItem(k); return v ? JSON.parse(v) : d; } catch (_) { return d; } },
    set(k, v) { try { localStorage.setItem(k, JSON.stringify(v)); } catch (_) { /* storage unavailable */ } },
  };
  const settings = Object.assign({}, DEFAULTS, store.get('focal:settings', {}));
  delete settings.voiceGain; // superseded by voiceK (length-independent voice calibration)
  const saveSettings = () => store.set('focal:settings', settings);

  /* ================================================== state */
  const S = {
    book: null,
    key: null,
    index: 0,
    playing: false,
    timer: 0,
    nextAt: 0,
    sinceStart: 0,
    lastSave: 0,
    tocSorted: [],      // [{entry, i}] sorted by wordIndex
    chapterPos: -1,     // index into tocSorted
  };

  const el = {
    word: $('word'), l: document.querySelector('#word .l'), p: document.querySelector('#word .p'), r: document.querySelector('#word .r'),
    progress: $('progress'), ticks: $('ticks'), stats: $('stats'),
    wpmRange: $('wpmRange'), wpmInput: $('wpmInput'),
    bookTitle: $('bookTitle'), chapterTitle: $('chapterTitle'),
    tocList: $('tocList'), panelBody: $('panelBody'), panelTitle: $('panelTitle'),
    toast: $('toast'), btnPage: $('btnPage'), fileInput: $('fileInput'),
  };

  /* ================================================== apply settings */
  function applySettings() {
    root.style.setProperty('--word-size', settings.size + 'px');
    root.dataset.font = settings.font;
    if (settings.theme) root.dataset.theme = settings.theme; else delete root.dataset.theme;
    app.classList.toggle('no-pivot', !settings.pivot);
    app.classList.toggle('toc-open', !!settings.tocOpen && !!S.book);
    app.classList.toggle('page-open', !!settings.pageOpen && !!S.book);
    el.btnPage.setAttribute('aria-pressed', String(!!settings.pageOpen));
    if (settings.panelW) root.style.setProperty('--panel-w', settings.panelW + 'px');
    el.wpmRange.value = settings.wpm;
    el.wpmInput.value = settings.wpm;
    setFill(el.wpmRange);
    $('optSmart').checked = settings.smart;
    $('optRamp').checked = settings.ramp;
    $('optPivot').checked = settings.pivot;
    $('optSize').value = settings.size;
    $('sizeOut').textContent = settings.size + 'px';
    $('optFont').value = settings.font;
    $('optTts').checked = settings.tts;
    $('optAutoPace').checked = settings.autoPace;
    $('optAwake').checked = settings.keepAwake;
    $('optEngine').value = settings.engine;
    $('optSync').value = settings.nvSync;
    $('syncOut').textContent = (settings.nvSync > 0 ? '+' : '') + settings.nvSync + ' ms';
    setFill($('optSync'));
    $('btnVoice').setAttribute('aria-pressed', String(!!settings.tts));
    updatePace();
  }

  function setFill(range) {
    const min = +range.min, max = +range.max || 1;
    const pct = max > min ? ((+range.value - min) / (max - min)) * 100 : 0;
    range.style.setProperty('--fill', pct + '%');
  }

  let toastTimer = 0;
  function toast(msg, ms = 900) {
    el.toast.textContent = msg;
    el.toast.classList.add('show');
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => el.toast.classList.remove('show'), ms);
  }

  /* ================================================== word display */
  function pivotIndex(w) {
    let s = 0, e = w.length;
    while (s < e && !/[\p{L}\p{N}]/u.test(w[s])) s++;
    while (e > s && !/[\p{L}\p{N}]/u.test(w[e - 1])) e--;
    const len = e - s;
    if (len <= 0) return Math.floor((w.length - 1) / 2);
    const off = len <= 1 ? 0 : len <= 5 ? 1 : len <= 9 ? 2 : len <= 13 ? 3 : 4;
    return s + off;
  }

  function showWord() {
    const w = S.book ? S.book.words[S.index] || '' : '';
    const p = pivotIndex(w);
    el.l.textContent = w.slice(0, p);
    el.p.textContent = w.charAt(p);
    el.r.textContent = w.slice(p + 1);
    // shrink very long words so they fit around the fixed focus point
    el.word.style.fontSize = '';
    const lo = el.l.scrollWidth / (el.l.clientWidth || 1);
    const ro = el.r.scrollWidth / (el.r.clientWidth || 1);
    const over = Math.max(lo, ro);
    if (over > 1.001) el.word.style.fontSize = (settings.size / over) * 0.96 + 'px';
  }

  /* ================================================== timing */
  function delayFor(i) {
    const base = 60000 / settings.wpm;
    const book = S.book;
    let m = 1;
    if (settings.smart) {
      const w = book.words[i] || '';
      if (w.length > 8) m += Math.min(0.6, (w.length - 8) * 0.06);
      if (SENTENCE_END.test(w)) m += 1.1;
      else if (CLAUSE_END.test(w)) m += 0.5;
      if (book.flags[i] & 1) m += 0.9;
    }
    if (settings.ramp && S.sinceStart < 5) m *= 1 + (5 - S.sinceStart) * 0.14;
    return base * m;
  }

  // average slowdown from smart pauses (read-aloud is paced by the voice instead)
  function avgMultiplier() { return settings.smart && !settings.tts ? 1.22 : 1; }

  /* ================================================== playback */
  function play() {
    if (!S.book) return;
    if (S.index >= S.book.words.length - 1) go(0);
    S.playing = true;
    S.sinceStart = 0;
    resumePageFollow();
    app.classList.add('playing');
    $('btnPlay').setAttribute('aria-label', 'Pause');
    clearTimeout(S.timer);
    updateWakeLock();
    if (settings.tts && useNatural()) { slog('play', { i: S.index, engine: 'natural' }); nv.start(S.index); updateMediaSession(); updatePace(); return; }
    if (settings.tts && synth) { resetMeasure(false); tts.recoveries = []; tts.warm = false; slog('play', { i: S.index }); speakFrom(S.index); return; }
    S.nextAt = performance.now() + delayFor(S.index);
    S.timer = setTimeout(tick, Math.max(0, S.nextAt - performance.now()));
  }

  function pause() {
    if (S.playing && settings.tts) slog('pause', { i: S.index });
    S.playing = false;
    clearTimeout(S.timer);
    stopSpeech();
    nv.stop();
    app.classList.remove('playing');
    $('btnPlay').setAttribute('aria-label', 'Play');
    savePosition();
    updateStats();
    updatePace();
    updateWakeLock();
    updateMediaSession();
  }

  /* ================================================== keep screen awake
   * Like a playing video: hold a Screen Wake Lock while the reader is running so
   * the display doesn't dim or start the screen saver, and release it on pause.
   * Browsers drop the lock when the tab is hidden; it's re-taken on return. */
  const wake = { lock: null, busy: false };
  const wakeSupported = 'wakeLock' in navigator;

  async function updateWakeLock() {
    if (!wakeSupported || wake.busy) return;
    const want = S.playing && settings.keepAwake && document.visibilityState === 'visible';
    wake.busy = true;
    try {
      if (want && !wake.lock) {
        const lock = await navigator.wakeLock.request('screen');
        lock.addEventListener('release', () => { if (wake.lock === lock) wake.lock = null; });
        wake.lock = lock;
      } else if (!want && wake.lock) {
        const lock = wake.lock;
        wake.lock = null;
        await lock.release();
      }
    } catch (err) {
      console.warn('Screen wake lock unavailable:', err.message); // e.g. battery saver, policy
    } finally {
      wake.busy = false;
    }
    // play/pause may have toggled while we were waiting on the browser: reconcile once
    const nowWant = S.playing && settings.keepAwake && document.visibilityState === 'visible';
    if (nowWant !== want) updateWakeLock();
  }

  const toggle = () => (S.playing ? pause() : play());

  function tick() {
    if (!S.playing) return;
    if (S.index >= S.book.words.length - 1) {
      pause();
      toast('End of book', 1800);
      return;
    }
    S.sinceStart++;
    setIndex(S.index + 1);
    const now = performance.now();
    if (now - S.nextAt > 1000) S.nextAt = now; // fell behind (background tab etc.)
    S.nextAt += delayFor(S.index);
    S.timer = setTimeout(tick, Math.max(0, S.nextAt - now));
  }

  /** Jump to a word (user navigation). Keeps playing if already playing. */
  function go(i) {
    if (!S.book) return;
    setIndex(i);
    resumePageFollow();
    if (S.playing && settings.tts && useNatural()) {
      nv.seek(S.index); // moves the playhead within the sentence, else restarts (debounced)
    } else if (S.playing && settings.tts && synth) {
      restartSpeech(120); // debounced so rapid key presses don't stutter
    } else if (S.playing) {
      clearTimeout(S.timer);
      S.nextAt = performance.now() + delayFor(S.index);
      S.timer = setTimeout(tick, Math.max(0, S.nextAt - performance.now()));
    }
  }

  function setIndex(i) {
    const n = S.book.words.length;
    S.index = Math.max(0, Math.min(n - 1, i | 0));
    showWord();
    el.progress.value = S.index;
    setFill(el.progress);
    updateChapter();
    updateStats();
    updatePanel(false);
    const now = performance.now();
    if (now - S.lastSave > 3000) savePosition();
  }

  function setWpm(v, announce) {
    settings.wpm = Math.max(50, Math.min(2000, Math.round(v)));
    el.wpmRange.value = settings.wpm;
    el.wpmInput.value = settings.wpm;
    setFill(el.wpmRange);
    saveSettings();
    updateStats();
    if (announce) toast(settings.wpm + ' wpm');
    if (settings.tts && useNatural()) { nv.updateRate(); updatePace(); return; } // playback speed: instant, no restart
    if (settings.tts) resetMeasure(true); // old reading was for the old set pace
    if (S.playing && settings.tts && synth) restartSpeech(250);
  }

  /* ================================================== read aloud (Web Speech API)
   * Speech drives the display: each chunk (a sentence or two) is spoken as one
   * utterance and the engine's word-boundary events advance the RSVP word and
   * the page highlight, so audio and text stay in lockstep.
   *
   * Pace matching. Voices speak at a roughly steady rate of *sounds*, not words:
   * a run of short words goes by in fewer seconds than a run of long ones. Counting
   * words per second therefore swings with the text, and a controller steering on
   * that number over-corrects for passages that only *look* slow or fast.
   *
   * So the voice is measured in syllables — the most stable unit of speech timing
   * (a short word like "the" takes about as long as one syllable of a long word) —
   * and we learn one slowly-averaged number per voice: syllables per minute at rate 1
   * (`k`, saved per voice). It learns quickly at first, then settles into a ~40 s
   * average so individual sentences can't swing it. The rate for a set wpm then comes from
   * this *book's average* units per word:
   *
   *     rate = wpm × unitsPerWord(book) / k
   *
   * so the book as a whole averages the set wpm, and a passage of short words simply
   * reads a little faster, as it naturally would. Rate changes are also slew-limited
   * (±8% per utterance) with a small deadband, so nothing lurches. If the voice stops
   * getting faster as the rate rises, that's its ceiling and we stop pushing.
   */
  const synth = window.speechSynthesis || null;
  const VOICE_BASE_WPM = 180;   // typical speaking pace at rate = 1 (initial guess)
  const RATE_MIN = 0.5, RATE_MAX = 10;
  const K_TAU_MS = 40000;       // averaging time constant for the voice's speed
  const SLEW = 0.08;            // max rate change per utterance (fraction)
  const DEADBAND = 0.02;        // ignore rate differences smaller than this
  const tts = {
    token: 0, restart: 0, utter: null, watch: 0,
    voiceKey: null,   // voice the calibration below belongs to
    k: 0,             // learned syllables/min at rate 1 for this voice
    upm: 0,           // smoothed measured syllables/min (for the "actual" readout)
    upmMs: 0,         // speech time behind that average
    kMs: 0,           // speech time behind the calibration `k`
    lastRate: 0,      // rate used for the previous utterance (slew limiting)
    lastWpm: 0,       // set wpm when lastRate was chosen (a user change jumps directly)
    maxRate: 0,       // detected ceiling for this voice (0 = unknown)
    stallCap: 0,      // session-only cap after stalls at high rates
    probe: null,      // pending ceiling probe {base} for the next utterance
    lastProbe: -Infinity, // when we last probed
    probedOk: 0,      // highest rate a probe showed is below the ceiling
    hist: [],         // recent {lr, lu}: log rate and log measured speed, for the ceiling check
    prevEnd: 0,       // wall-clock end of the previous chained utterance (gap counts)
    recoveries: [],   // timestamps of recent stalls/errors (sliding window)
    lastIssue: null,  // {t, reason} of the most recent recovery (for the readout)
    warm: false,      // engine has started at least once since play
    everStarted: false, // …and since page load (decides which fallback advice to give)
    uttStart: 0,      // when the current utterance started
    uttStarted: false,// whether the current utterance has started
    wordEvents: false,// this voice reports each word (enables the tighter watchdog)
    cancelledAt: 0,   // last engine cancel (Chrome drops speak() right after one)
  };
  const clamp = (v, lo, hi) => Math.max(lo, Math.min(hi, v));

  function voiceList() { return synth ? synth.getVoices() : []; }

  function pickVoice() {
    const vs = voiceList();
    const pre = ((S.book && S.book.lang) || navigator.language || 'en').slice(0, 2).toLowerCase();
    const langOk = (v) => v.lang.toLowerCase().startsWith(pre);
    return vs.find((v) => v.name === settings.voice) ||
      vs.find((v) => v.localService && v.default && langOk(v)) ||
      vs.find((v) => v.localService && langOk(v)) ||
      vs.find(langOk) || vs[0] || null;
  }

  function populateVoices() {
    if (useNatural(true)) { populateNaturalVoices(); return; }
    $('voiceNote').hidden = true;
    const sel = $('optVoice');
    const vs = voiceList().slice().sort((a, b) =>
      (b.localService - a.localService) || a.lang.localeCompare(b.lang) || a.name.localeCompare(b.name));
    sel.innerHTML = '';
    sel.add(new Option('Automatic', ''));
    for (const v of vs) sel.add(new Option(`${v.name} (${v.lang})${v.localService ? '' : ' · online, may not sync'}`, v.name));
    sel.value = vs.some((v) => v.name === settings.voice) ? settings.voice : '';
  }

  /* ---- length-independent pace model */
  const CJK = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]/gu;
  /** Estimated syllables in a spoken word (vowel groups, silent-e rule; digits and
   *  CJK characters ≈ 1 each; other scripts ≈ letters / 3). Good enough on average. */
  function unitsOf(spoken) {
    if (!spoken) return 0;
    const w = spoken.normalize('NFD').replace(/\p{M}/gu, '').toLowerCase();
    let n = 0;
    const latin = w.replace(/[^a-z]/g, '');
    if (latin) {
      const groups = latin.match(/[aeiouy]+/g);
      let syl = groups ? groups.length : 1;
      if (syl > 1 && /[^aeiouy]e$/.test(latin) && !/[^aeiouy]le$/.test(latin)) syl--; // silent e
      n += Math.max(1, syl);
    }
    n += (w.match(/\p{N}/gu) || []).length;
    const cjk = (w.match(CJK) || []).length;
    n += cjk;
    const otherLetters = (w.match(/\p{L}/gu) || []).length - latin.length - cjk;
    if (otherLetters > 0) n += Math.max(1, Math.round(otherLetters / 3));
    return n;
  }

  /** Average units per word over the whole book (cached). */
  function unitsPerWord() {
    const book = S.book;
    if (!book.unitsPerWord) {
      let total = 0;
      for (const w of book.words) total += unitsOf(spokenForm(w));
      book.unitsPerWord = Math.max(1, total / Math.max(1, book.words.length));
    }
    return book.unitsPerWord;
  }

  function syncVoice() {
    const v = pickVoice();
    const key = v ? v.name : '';
    if (tts.voiceKey === key) return;
    tts.voiceKey = key;
    // saved calibration, else a guess: VOICE_BASE_WPM average-length words per minute at rate 1
    const saved = settings.voiceK && settings.voiceK[key];
    tts.k = (saved && saved.k) || VOICE_BASE_WPM * unitsPerWord();
    tts.kMs = (saved && saved.ms) || 0; // how much speech the calibration is based on
    tts.maxRate = (saved && saved.maxRate) || 0;
    tts.upm = 0;
    tts.upmMs = 0;
    tts.lastRate = 0;
    tts.stallCap = 0;
    tts.hist = [];
    tts.probe = null;
    tts.lastProbe = -Infinity; // allow the first probe right away
    tts.probedOk = 0;
    tts.wordEvents = false; // learn per voice whether it reports each word
  }

  /** Rate that would hit the set wpm on this book (before ceiling/slew limits). */
  function desiredRate() {
    if (!settings.autoPace || !tts.k) return settings.wpm / VOICE_BASE_WPM;
    return (settings.wpm * unitsPerWord()) / tts.k;
  }

  /** Highest rate we'll use: the voice's detected ceiling and any stall-induced cap. */
  function capRate() { return Math.min(tts.maxRate || RATE_MAX, tts.stallCap || RATE_MAX); }

  /** Rate for the next utterance: ceiling-capped, slew-limited, with a deadband. */
  function nextRate() {
    let r = clamp(desiredRate(), RATE_MIN, capRate());
    const prev = tts.lastRate;
    if (prev && tts.lastWpm === settings.wpm) { // same set pace: move gently
      if (Math.abs(r - prev) / prev < DEADBAND) r = prev;
      else r = clamp(r, prev * (1 - SLEW), prev * (1 + SLEW));
    }
    tts.lastRate = r;
    tts.lastWpm = settings.wpm;
    // Ceiling probe: at high rates with no known ceiling, if the voice's speed at this
    // rate is established, speak one sentence at 80% of it. A healthy voice slows ~20%;
    // a capped one barely changes. (Passive measurement can't tell a capped voice from
    // a slow one when every sentence is already at the cap.)
    tts.probe = null;
    if (settings.autoPace && !tts.maxRate && r > 2.5 && r > tts.probedOk * 1.1 &&
        performance.now() - tts.lastProbe > 60000 &&
        tts.hist.filter((p) => Math.abs(p.lr - Math.log(r)) < 0.03).length >= 3) {
      tts.probe = { base: r };
      tts.lastProbe = performance.now();
      return r * 0.8;
    }
    return r;
  }

  /** Current rate (for logs and estimates): the last one used, else what we'd use. */
  function currentRate() {
    return tts.lastRate || clamp(desiredRate(), RATE_MIN, capRate());
  }

  /** Learn from one finished utterance: `units` spoken over `ms` (incl. the gap before it) at `rate`. */
  function learnPace(units, ms, rate, probe) {
    if (ms < 400 || units < 3) return;
    const upm = (units / ms) * 60000;
    const kObs = upm / rate;
    if (probe) {
      const near = tts.hist.filter((p) => Math.abs(p.lr - Math.log(probe.base)) < 0.03);
      const baseUpm = near.length ? Math.exp(near.reduce((a, p) => a + p.lu, 0) / near.length) : 0;
      const ratio = baseUpm ? upm / baseUpm : 1;
      slog('probe', { rate: +rate.toFixed(2), base: +probe.base.toFixed(2), ratio: +ratio.toFixed(2) });
      if (baseUpm && ratio > 0.92) { // 20% less rate, (almost) no less speed: capped
        tts.maxRate = rate * 1.02;
        tts.k = kObs; // efficiency below the cap — the true calibration
        tts.hist = [];
        slog('ceiling', { maxRate: +tts.maxRate.toFixed(2), topWpm: Math.round(baseUpm / unitsPerWord()), via: 'probe' });
        saveVoiceCal();
        updatePace();
        return;
      }
      if (baseUpm && ratio < 0.9) tts.probedOk = probe.base; // healthy up to here
    }
    // Weight by duration. Until enough speech has been heard, use a running average
    // (fast, unbiased start); after that, an exponential average with a ~40 s memory.
    const ema = (tau, seenMs) => Math.max(1 - Math.exp(-ms / tau), ms / (seenMs + ms));
    // readout: smoothed throughput (shorter memory than k, so it reflects changes sooner)
    tts.upm += ema(K_TAU_MS / 2, tts.upmMs) * (upm - tts.upm);
    tts.upmMs += ms;
    // Ceiling check. A healthy voice speeds up roughly in proportion to the rate
    // (log-log slope ≈ 1). If the rate has varied ≥15% across recent sentences but the
    // measured speed barely followed (slope < 0.3), the voice has hit its limit.
    tts.hist.push({ lr: Math.log(rate), lu: Math.log(upm) });
    if (tts.hist.length > 10) tts.hist.shift();
    if (!tts.maxRate && tts.hist.length >= 8) {
      const h = tts.hist;
      const mx = h.reduce((a, p) => a + p.lr, 0) / h.length;
      const my = h.reduce((a, p) => a + p.lu, 0) / h.length;
      let sxx = 0, sxy = 0;
      for (const p of h) { sxx += (p.lr - mx) ** 2; sxy += (p.lr - mx) * (p.lu - my); }
      const spread = Math.max(...h.map((p) => p.lr)) - Math.min(...h.map((p) => p.lr));
      if (spread >= Math.log(1.15) && sxy / sxx < 0.3) {
        // cap at the lowest rate that already reached (nearly) the top speed
        const top = Math.max(...h.map((p) => p.lu));
        const capLr = Math.min(...h.filter((p) => p.lu >= top - Math.log(1.03)).map((p) => p.lr));
        tts.maxRate = Math.exp(capLr) * 1.02;
        tts.k = Math.exp(top) / Math.exp(capLr); // efficiency at the cap, not the dragged-down average
        tts.hist = [];
        slog('ceiling', { maxRate: +tts.maxRate.toFixed(2), topWpm: Math.round(Math.exp(top) / unitsPerWord()) });
        saveVoiceCal();
        return;
      }
    }
    // pushing against a known ceiling says nothing about the voice's normal speed
    if (tts.maxRate && rate >= tts.maxRate * 0.99) return;
    // once calibrated, ignore wild readings (an engine hiccup, a run of numbers…)
    if (tts.kMs >= K_TAU_MS && (kObs < tts.k * 0.5 || kObs > tts.k * 1.8)) return;
    tts.k += ema(K_TAU_MS, tts.kMs) * (kObs - tts.k);
    tts.kMs = Math.min(tts.kMs + ms, 10 * K_TAU_MS);
    saveVoiceCal();
  }

  function saveVoiceCal() {
    const cal = { k: Math.round(tts.k), ms: Math.round(tts.kMs) };
    if (tts.maxRate) cal.maxRate = +tts.maxRate.toFixed(3);
    settings.voiceK = Object.assign({}, settings.voiceK, { [tts.voiceKey || '']: cal });
    saveSettings();
  }

  /** Readout pace in average-length words per minute for this book. */
  function actualWpm() { return tts.upm ? tts.upm / unitsPerWord() : 0; }

  function atCeiling() {
    return capRate() < RATE_MAX && desiredRate() > capRate() * 1.01;
  }

  function resetMeasure(clearReadout) {
    tts.prevEnd = 0; // next utterance is timed from its own start (no stale gap)
    if (clearReadout) { tts.upm = 0; tts.upmMs = 0; }
    updatePace();
  }

  /* ---- speech diagnostics: a ring buffer of engine events, copyable from Settings */
  const speechLog = [];
  function slog(type, data) {
    speechLog.push(Object.assign({ t: Date.now(), type }, data));
    if (speechLog.length > 500) speechLog.shift();
  }

  function speechReport() {
    const v = pickVoice();
    const mem = performance.memory
      ? `JS heap ${Math.round(performance.memory.usedJSHeapSize / 1048576)} / ${Math.round(performance.memory.jsHeapSizeLimit / 1048576)} MB`
      : 'JS heap n/a';
    const head = [
      'Focal Reader speech log',
      `when: ${new Date().toISOString()}`,
      `browser: ${navigator.userAgent}`,
      `device memory: ${navigator.deviceMemory ? navigator.deviceMemory + ' GB' : 'n/a'} · ${mem}`,
      `voice: ${v ? `${v.name} (${v.lang}, ${v.localService ? 'local' : 'online'})` : 'none'} · voices available: ${voiceList().length}`,
      `set ${settings.wpm} wpm · actual ≈${Math.round(actualWpm())} · rate ${currentRate().toFixed(2)} · voice k ${Math.round(tts.k)} syl/min (from ${Math.round(tts.kMs / 1000)} s) · book ${S.book ? unitsPerWord().toFixed(2) : '?'} syl/word · max rate ${tts.maxRate ? tts.maxRate.toFixed(2) : 'none'} · auto-match ${settings.autoPace ? 'on' : 'off'}`,
      `engine now: speaking=${synth && synth.speaking} pending=${synth && synth.pending} paused=${synth && synth.paused}`,
      `read-aloud engine: ${settings.engine} → ${useNatural() ? 'natural' : 'browser'}`,
      ...nv.report(),
      '',
    ];
    const t0 = speechLog.length ? speechLog[0].t : Date.now();
    const lines = speechLog.map((e) => {
      const { t, type, ...rest } = e;
      const extra = Object.entries(rest).map(([k, val]) => `${k}=${typeof val === 'string' ? JSON.stringify(val) : val}`).join(' ');
      return `+${((t - t0) / 1000).toFixed(2).padStart(8)}s ${type.padEnd(9)} ${extra}`;
    });
    return head.concat(lines).join('\n');
  }

  async function copySpeechLog() {
    const text = speechReport();
    try {
      await navigator.clipboard.writeText(text);
      toast('Speech log copied to the clipboard', 1800);
    } catch (_) {
      const ta = document.createElement('textarea');
      ta.value = text;
      document.body.appendChild(ta);
      ta.select();
      try { document.execCommand('copy'); toast('Speech log copied to the clipboard', 1800); } catch (_) { toast('Could not copy — see the browser console', 2500); }
      ta.remove();
      console.log(text);
    }
  }

  /** Forget this voice's calibration and reset the engine (a fresh start without reloading). */
  function resetVoice() {
    const was = S.playing;
    if (was) pause();
    if (useNatural()) {
      nv.reset();
      slog('reset', { engine: 'natural' });
      toast('Natural voice reset', 1400);
      if (was) play();
      return;
    }
    const v = pickVoice();
    const key = v ? v.name : '';
    if (settings.voiceK && key in settings.voiceK) delete settings.voiceK[key];
    saveSettings();
    tts.voiceKey = null; // forces syncVoice to start from the default guess
    tts.recoveries = [];
    tts.lastIssue = null;
    stopSpeech(true);
    resetMeasure(true);
    slog('reset', {});
    toast('Voice reset', 1400);
    if (was) play();
  }

  /** The "actual" readout. Fixed slots (label · number · note) so its width never changes. */
  function updatePace() {
    const node = $('pace');
    if (!settings.tts || !S.book) { node.hidden = true; return; }
    node.hidden = false;
    const set = settings.wpm;
    if (useNatural()) {
      const v = nv.paceView(set);
      node.className = 'pace' + (v.cls ? ' ' + v.cls : '');
      node.querySelector('.pace-label').textContent = v.label;
      node.querySelector('.pace-num').textContent = v.num;
      node.querySelector('.pace-note').textContent = v.note;
      node.title = v.tip;
      return;
    }
    const p = Math.round(actualWpm() / 5) * 5; // already smoothed; 5-wpm steps stop digit flicker
    let label = 'actual', num = '…', note = '', cls = '';
    let tip = `Set pace ${set} wpm. "Actual" is the voice's measured speed, averaged over the last ~40 s ` +
      'and counted in average-length words for this book — so a run of short or long words doesn’t make it jump. ' +
      'Voices pause at punctuation and between sentences, which is why they tend to trail the set pace.';
    if (tts.lastIssue && Date.now() - tts.lastIssue.t < 4000) {
      label = 'voice'; num = '…'; note = 'stalled'; cls = 'slow';
      tip += ` The voice stopped responding (${tts.lastIssue.reason}); retrying.`;
    } else if (p) {
      const diff = Math.round(((p - set) / set) * 100);
      num = String(p);
      if (atCeiling()) { note = 'voice max'; cls = 'slow'; } else if (Math.abs(diff) >= 3) note = `${diff > 0 ? '+' : '−'}${Math.abs(diff)}%`;
      if (!cls) cls = Math.abs(diff) < 5 ? 'ok' : diff < 0 ? 'slow' : 'fast';
    } else {
      tip += ' Measuring…';
    }
    if (settings.autoPace) {
      tip += atCeiling()
        ? ` This voice can't go faster (≈${p} wpm max) — try another voice or a lower set pace.`
        : ` Auto-match sets the voice's rate (now ×${currentRate().toFixed(2)}) so the book averages the set pace.`;
    } else {
      tip += ' Turn on Auto-match pace in Settings to compensate.';
    }
    node.className = 'pace' + (cls ? ' ' + cls : '');
    node.querySelector('.pace-label').textContent = label;
    node.querySelector('.pace-num').textContent = num;
    node.querySelector('.pace-note').textContent = note;
    node.title = tip;
  }

  /* ---- speaking
   * Speech engines are flaky: an utterance can stall without ever firing `end`,
   * error out at high rates, or be interrupted by the OS. So every utterance is
   * guarded by a watchdog. On a stall or error we reset the engine, skip the word
   * it choked on, and carry on; after repeated failures we fall back to silent
   * reading so play/pause always keeps working. */
  const HAS_SPEAKABLE = /[\p{L}\p{N}]/u;
  const URL_RE = /^(https?:\/\/|www\.)\S+$/i;

  /** What the voice should actually say for a word ('' = skip silently). */
  function spokenForm(w) {
    if (URL_RE.test(w)) return 'link';
    // Asterisk lookalikes (e.g. "meet∗" from an unlinked note marker) make some macOS
    // voices stop reporting word positions, freezing the display while speech continues.
    w = w.replace(/[∗⁎✱﹡＊]/g, '');
    if (!HAS_SPEAKABLE.test(w)) return ''; // * * *, §, —, … : nothing useful to voice
    return w;
  }

  /** Expected ms to speak `count` words at the current pace (for the watchdog). */
  function expectMs(count) {
    const voiceWpm = tts.k ? (tts.k * currentRate()) / unitsPerWord() : currentRate() * VOICE_BASE_WPM;
    const pace = Math.max(60, Math.min(settings.wpm, voiceWpm));
    return (count * 60000) / pace;
  }

  function armWatchdog(token, ms) {
    clearTimeout(tts.watch);
    tts.watch = setTimeout(() => {
      if (token === tts.token && S.playing && settings.tts) recoverSpeech(`no response for ${(ms / 1000).toFixed(1)} s`);
    }, ms);
  }

  /** Stop our speech. Only touches the engine when it's actually busy (or `force`),
   *  because Chrome on macOS silently drops a speak() that follows soon after a
   *  cancel() — calling cancel() unconditionally made every utterance vanish. */
  function stopSpeech(force) {
    tts.token++;
    clearTimeout(tts.restart);
    clearTimeout(tts.watch);
    if (!synth) return false;
    const busy = !!(synth.speaking || synth.pending || synth.paused);
    if (busy || force) {
      try { synth.cancel(); if (synth.paused) synth.resume(); } catch (_) { /* ignore */ }
      tts.cancelledAt = performance.now();
      slog('cancel', { busy });
    }
  }

  const CANCEL_GAP_MS = 150; // never speak() sooner than this after a cancel()

  function restartSpeech(delay) {
    stopSpeech();
    resetMeasure(false);
    tts.restart = setTimeout(() => { if (S.playing && settings.tts) speakFrom(S.index); }, delay);
  }

  /** The voice stalled or errored: reset, skip a word, retry (or give up gracefully). */
  const RECOVERY_WINDOW_MS = 45000;
  const MAX_RECOVERIES = 3; // within the window → the engine is unhealthy, stop using it

  function recoverSpeech(reason) {
    const word = S.book.words[S.index];
    console.warn('Read aloud: recovering from', reason, 'at word', S.index, JSON.stringify(word));
    slog('recover', { reason, i: S.index, word, rate: +currentRate().toFixed(2) });
    stopSpeech(true);
    const now = Date.now();
    // Count stalls in a time window. (Counting "consecutive" stalls and resetting on any
    // word event let a half-broken engine — one word per utterance, then a hang —
    // crawl along at one word every few seconds forever.)
    tts.recoveries = tts.recoveries.filter((t) => now - t < RECOVERY_WINDOW_MS);
    tts.recoveries.push(now);
    tts.lastIssue = { t: now, reason };
    // A voice that stalls or errors at a high rate: lower its ceiling for this
    // session. (Interruptions from outside the app aren't the voice's fault.)
    const rate = currentRate();
    // only blame the speed if the voice actually started speaking this sentence
    const eased = rate > 3 && tts.uttStarted && !/interrupted|canceled/.test(reason);
    if (eased) tts.stallCap = Math.max(2, rate * 0.75); // this session only; not saved
    if (tts.recoveries.length >= MAX_RECOVERIES) {
      tts.recoveries = [];
      const neverWorked = !tts.everStarted;
      slog('fallback', { i: S.index, neverStarted: neverWorked });
      setTts(false);
      toast(neverWorked
        // Nothing has spoken since the page loaded: the browser's own speech service is
        // stuck (seen in a Chrome process left running for weeks). A page reload can't fix it.
        ? 'The browser’s speech service isn’t responding, so read aloud was turned off. Fully quit the browser (⌘Q) and reopen it — reloading the page isn’t enough.'
        : 'The browser’s voice engine keeps stalling, so read aloud was turned off. Reloading the page usually fixes it — then press V.', 9000);
      return;
    }
    if (eased) toast('Voice struggled at this speed — easing off', 2200);
    resetMeasure(true);
    const n = S.book.words.length;
    if (S.index >= n - 1) { pause(); return; }
    setIndex(S.index + 1); // skip the word it choked on
    tts.restart = setTimeout(() => { if (S.playing && settings.tts) speakFrom(S.index); }, 250);
  }

  function chunkDone(token, end) {
    if (token !== tts.token || !S.playing) return;
    clearTimeout(tts.watch);
    const n = S.book.words.length;
    if (end >= n - 1) { pause(); toast('End of book', 1800); return; }
    setIndex(end + 1);
    speakFrom(end + 1, true);
  }

  function speakFrom(i, chained) {
    // chained = the previous sentence just ended, so there's nothing to cancel
    if (chained) { tts.token++; clearTimeout(tts.restart); clearTimeout(tts.watch); } else stopSpeech();
    const token = tts.token;
    try {
      syncVoice();
      if (!chained) tts.prevEnd = 0;
      const book = S.book;
      const words = book.words;
      const n = words.length;
      // chunk: a sentence end after ≥12 words, a paragraph end, or 60 words.
      // Longer chunks mean fewer gaps between utterances.
      let end = i;
      while (end < n - 1 && end - i < 60 && !(book.flags[end] & 1) &&
             !(end - i >= 12 && SENTENCE_END.test(words[end]))) end++;
      let text = '';
      const offs = [];
      const cumUnits = []; // units spoken up to and including word k (for pace checks)
      let units = 0;
      for (let k = i; k <= end; k++) {
        offs.push(text.length);
        const s = spokenForm(words[k]);
        if (s) text += s + ' ';
        units += unitsOf(s);
        cumUnits.push(units);
      }

      // Nothing speakable (e.g. a "* * *" scene break): show it briefly and move on.
      // Some engines never fire any event for such text, which used to hang playback.
      if (!HAS_SPEAKABLE.test(text)) {
        tts.restart = setTimeout(() => chunkDone(token, end), Math.min(1500, ((end - i + 1) * 60000) / settings.wpm));
        return;
      }

      const u = new SpeechSynthesisUtterance(text);
      const v = pickVoice();
      if (v) { u.voice = v; u.lang = v.lang; }
      u.rate = nextRate();
      const probe = tts.probe; // set by nextRate() when this sentence is a ceiling probe
      // once the engine is known to report each word, expect the next word (or the end)
      // within a few word-lengths; otherwise allow for the whole chunk
      const perWord = 60000 / Math.max(60, Math.min(settings.wpm, u.rate * VOICE_BASE_WPM));
      const wordTimeout = Math.max(3000, perWord * 6);
      tts.uttStarted = false;
      slog('speak', { i, end, rate: +u.rate.toFixed(2), chars: text.length, voice: v ? v.name : '', speaking: synth.speaking, pending: synth.pending, paused: synth.paused });
      const guard = (fn) => (e) => {
        try { fn(e); } catch (err) {
          console.error(err);
          if (token === tts.token && S.playing) recoverSpeech('error: ' + err.message);
        }
      };
      u.onstart = guard(() => {
        if (token !== tts.token) return;
        tts.warm = true;
        tts.uttStarted = true;
        tts.everStarted = true; // the engine has produced speech at least once since page load
        tts.uttStart = performance.now();
        slog('start', { i });
        armWatchdog(token, tts.wordEvents ? wordTimeout : expectMs(end - i + 1) * 2.5 + 3000);
      });
      u.onboundary = guard((e) => {
        if (token !== tts.token || (e.name && e.name !== 'word')) return;
        let lo = 0, hi = offs.length - 1;
        while (lo < hi) {
          const mid = (lo + hi + 1) >> 1;
          if (offs[mid] <= e.charIndex) lo = mid; else hi = mid - 1;
        }
        tts.wordEvents = true;
        slog('word', { i: i + lo, w: words[i + lo] });
        if (i + lo !== S.index) setIndex(i + lo);
        // steady crawl (words arriving, but far slower than this voice manages): engine trouble
        const elapsed = performance.now() - (tts.uttStart || performance.now());
        if (elapsed > 4000 && tts.k) {
          const upmSoFar = ((lo ? cumUnits[lo - 1] : 0) / elapsed) * 60000;
          if (upmSoFar < 0.35 * tts.k * u.rate) {
            recoverSpeech(`crawling at ${Math.round(upmSoFar / unitsPerWord())} wpm`);
            return;
          }
        }
        armWatchdog(token, wordTimeout);
      });
      u.onend = guard(() => {
        if (token !== tts.token || !S.playing) return;
        const now = performance.now();
        // time this utterance from the previous one's end, so the gap between them counts
        const from = tts.prevEnd || tts.uttStart || now;
        slog('end', { i: end, units, ms: Math.round(now - from) });
        learnPace(units, now - from, u.rate, probe);
        tts.prevEnd = now;
        updatePace();
        chunkDone(token, end);
      });
      u.onerror = guard((e) => {
        if (token !== tts.token) return; // our own cancel (token already bumped)
        slog('error', { error: e.error || 'unknown', i: S.index });
        if (e.error === 'not-allowed') { pause(); toast('The browser blocked audio. Press play to allow it.', 3000); return; }
        recoverSpeech(e.error || 'unknown error'); // includes OS interruptions
      });
      tts.utter = u; // hold a reference (Chrome can drop events for GC'd utterances)
      const start = () => {
        if (token !== tts.token) return;
        synth.speak(u);
        // must at least start: allow extra warm-up time for the first chunk after play
        armWatchdog(token, tts.warm ? 3500 : 7000);
      };
      // Chrome drops a speak() issued too soon after cancel(): wait out the gap
      const wait = tts.cancelledAt + CANCEL_GAP_MS - performance.now();
      if (wait > 0) tts.restart = setTimeout(start, wait); else start();
    } catch (err) {
      console.error(err);
      recoverSpeech('error: ' + err.message);
    }
  }

  function setTts(on) {
    if (on && !synth && !nv.usable()) { toast('Read aloud needs browser voices or the natural voice server (python -m focal_voice)', 3200); on = false; }
    const was = S.playing;
    if (was) pause();
    settings.tts = on;
    tts.upm = 0;
    tts.upmMs = 0;
    tts.recoveries = [];
    tts.lastIssue = null;
    slog(on ? 'tts-on' : 'tts-off', {});
    saveSettings();
    applySettings();
    toast(on ? (useNatural() ? 'Read aloud on — natural voice' : 'Read aloud on — voices can trail the set pace; see “actual”') : 'Read aloud off', on ? 2000 : 900);
    if (was) play();
    updatePace();
  }

  /* ================================================== natural voice (Kokoro, local server)
   * The engine itself lives in js/natural.js. Here it's chosen, wired to the reader,
   * and given its share of the UI. 'auto' uses it whenever the server is running or
   * loading, and browser voices otherwise. */
  const nv = window.NaturalVoice.create({
    getBook: () => S.book,
    getSettings: () => settings,
    spokenForm: (w) => spokenForm(w),
    unitsOf: (w) => unitsOf(w),
    unitsPerWord: () => unitsPerWord(),
    SENTENCE_END, CLAUSE_END,
    save: () => saveSettings(),
    log: (type, data) => slog(type, data),
    onWord: (i) => { if (S.playing && i !== S.index) setIndex(i); },
    onEnd: () => { pause(); toast('End of book', 1800); },
    onState: () => { updateEngineUi(); updatePace(); },
    onError: (msg, fatal) => {
      if (msg === 'blocked') { pause(); toast('The browser blocked audio. Press play to allow it.', 3000); return; }
      if (!fatal) { toast(msg, 2200); return; }
      const was = S.playing;
      if (was) pause();
      slog('nv-fallback', { msg });
      // Natural voice is gone: carry on with browser voices if there are any, else silently.
      toast(msg + (synth ? ' Switched to browser voices.' : ' Read aloud is off.'), 5000);
      if (!synth) settings.tts = false;
      saveSettings();
      applySettings();
      populateVoices();
      updateEngineUi();
      if (was) play();
    },
  });

  /** Is the natural voice the read-aloud engine? (`ignoreTts`: regardless of read aloud being on) */
  function useNatural(ignoreTts) {
    if (!ignoreTts && !settings.tts) return false;
    if (!S.book && !ignoreTts) return false;
    return settings.engine !== 'browser' && nv.usable();
  }

  /* Natural voices that stayed clearest when sped up (word error at 600 and 750 wpm,
   * docs/clarity-tests.html). Voices that already speak quickly need less stretching. */
  const NV_CLEAR = ['am_eric', 'af_river', 'am_fenrir', 'am_puck', 'af_nova', 'am_echo', 'am_liam', 'am_onyx', 'af_kore'];
  const NV_UNCLEAR = ['af_nicole', 'af_bella'];

  function populateNaturalVoices() {
    const sel = $('optVoice');
    const NV = window.NaturalVoice;
    const vs = nv.info.voices.filter(NV.isEnglishVoice);
    sel.innerHTML = '';
    sel.add(new Option(`Automatic (${NV.voiceLabel(nv.info.default)})`, ''));
    const groups = { a: 'American English', b: 'British English' };
    for (const [prefix, label] of Object.entries(groups)) {
      const og = document.createElement('optgroup');
      og.label = label;
      for (const id of vs.filter((v) => v[0] === prefix)) {
        const tag = NV_CLEAR.includes(id) ? ' · clear at high speed' : NV_UNCLEAR.includes(id) ? ' · hard to follow fast' : '';
        og.appendChild(new Option(NV.voiceLabel(id) + tag, id));
      }
      if (og.children.length) sel.appendChild(og);
    }
    sel.value = vs.includes(settings.nvVoice) ? settings.nvVoice : '';
    const note = $('voiceNote');
    note.textContent = 'Natural voice. Changes take effect on the next sentence. For fast reading, Eric, River and Nova stay clearest.';
    note.hidden = false;
  }

  let lastEngineKey = '';
  function updateEngineUi() {
    const i = nv.info;
    const note = $('engineNote');
    const browserOk = !!synth;
    const NOTES = {
      ready: `Natural voice ready — Kokoro on ${i.device}${i.rtf ? `, ${i.rtf.toFixed(1)}× realtime` : ''}`,
      loading: 'Natural voice is loading on the server…',
      error: `Natural voice failed to load: ${i.error || 'unknown error'}`,
      offline: location.protocol === 'file:' || !/^http/.test(location.protocol)
        ? 'Natural voice server not found at 127.0.0.1:8765 — start it with: python -m focal_voice'
        : 'Natural voice server not running — start this page with: python -m focal_voice',
      unknown: 'Checking for the natural voice…',
    };
    let text = NOTES[i.status] || NOTES.unknown;
    if (settings.engine === 'browser') text = browserOk ? 'Using the browser’s built-in voices' : 'This browser has no built-in voices';
    else if (!nv.usable() && i.status !== 'unknown') text += browserOk ? ' · using browser voices for now' : '';
    note.textContent = text;
    note.title = i.machine ? `${i.machine} · ${i.threads} threads · word timings ${i.timings} · benchmark ${JSON.stringify(i.bench || {})}` : '';
    $('rowSync').hidden = !useNatural(true);
    const any = browserOk || nv.usable();
    $('optTts').disabled = !any;
    $('btnVoice').disabled = !any;
    // re-list voices when the engine in use changes (server came up / went away)
    const key = `${useNatural(true)}|${i.voices.length}`;
    if (key !== lastEngineKey) { lastEngineKey = key; populateVoices(); }
  }

  /* ---- media keys / system "Now Playing" (macOS Control Centre, Windows media overlay,
   * headphone buttons). The natural voice plays through an <audio> element, which
   * the OS treats as media, so give it a proper title and working controls. */
  const mediaSession = 'mediaSession' in navigator ? navigator.mediaSession : null;
  function updateMediaSession() {
    if (!mediaSession) return;
    if (!(S.book && settings.tts && useNatural())) { mediaSession.playbackState = 'none'; return; }
    const pos = chapterPosFor(S.index);
    const chapter = pos >= 0 ? S.tocSorted[pos].entry.label : '';
    try {
      mediaSession.metadata = new MediaMetadata({ title: chapter || S.book.title || 'Untitled', artist: S.book.author || '', album: S.book.title || '' });
    } catch (_) { /* MediaMetadata unsupported */ }
    mediaSession.playbackState = S.playing ? 'playing' : 'paused';
  }
  if (mediaSession) {
    const act = (name, fn) => { try { mediaSession.setActionHandler(name, fn); } catch (_) { /* unsupported action */ } };
    act('play', () => { if (!S.playing) play(); });
    act('pause', () => { if (S.playing) pause(); });
    act('previoustrack', () => S.book && prevSentence());
    act('nexttrack', () => S.book && nextSentence());
    act('seekbackward', () => S.book && go(S.index - 10));
    act('seekforward', () => S.book && go(S.index + 10));
  }

  /* ================================================== navigation */
  const isSentEnd = (j) => j < 0 || SENTENCE_END.test(S.book.words[j]) || (S.book.flags[j] & 1);
  function sentenceStart(i) { let j = i; while (j > 0 && !isSentEnd(j - 1)) j--; return j; }
  function prevSentence() {
    let s = sentenceStart(S.index);
    if (S.index - s < 2 && s > 0) s = sentenceStart(s - 1);
    go(s);
  }
  function nextSentence() {
    const n = S.book.words.length;
    let j = S.index;
    while (j < n - 1 && !isSentEnd(j)) j++;
    go(j + 1);
  }
  function paraStart(i) { let j = i; while (j > 0 && !(S.book.flags[j - 1] & 1)) j--; return j; }
  function prevParagraph() {
    let s = paraStart(S.index);
    if (S.index - s < 2 && s > 0) s = paraStart(s - 1);
    go(s);
  }
  function nextParagraph() {
    const n = S.book.words.length;
    let j = S.index;
    while (j < n - 1 && !(S.book.flags[j] & 1)) j++;
    go(j + 1);
  }

  function chapterPosFor(i) {
    const t = S.tocSorted;
    let lo = 0, hi = t.length - 1, ans = -1;
    while (lo <= hi) {
      const mid = (lo + hi) >> 1;
      if (t[mid].entry.wordIndex <= i) { ans = mid; lo = mid + 1; } else hi = mid - 1;
    }
    return ans;
  }
  function chapterStarts() {
    // unique word indices of chapter starts, ascending
    const out = [];
    for (const t of S.tocSorted) if (out[out.length - 1] !== t.entry.wordIndex) out.push(t.entry.wordIndex);
    return out;
  }
  function prevChapter() {
    const starts = chapterStarts();
    let k = -1;
    for (let j = 0; j < starts.length; j++) if (starts[j] <= S.index) k = j;
    if (k < 0) return go(0);
    if (S.index - starts[k] > 15 || k === 0) go(starts[k]);
    else go(starts[k - 1]);
  }
  function nextChapter() {
    const next = chapterStarts().find((s) => s > S.index);
    if (next !== undefined) go(next);
    else toast('Last chapter');
  }
  function chapterStart() {
    const pos = chapterPosFor(S.index);
    go(pos >= 0 ? S.tocSorted[pos].entry.wordIndex : 0);
  }

  /* ================================================== TOC */
  function renderToc() {
    const book = S.book;
    const n = book.words.length || 1;
    el.tocList.innerHTML = '';
    const frag = document.createDocumentFragment();
    book.toc.forEach((entry, i) => {
      const b = document.createElement('button');
      b.className = 'toc-item d' + Math.min(3, entry.depth);
      b.dataset.i = i;
      const lbl = document.createElement('span');
      lbl.className = 'lbl';
      lbl.textContent = entry.label;
      const pct = document.createElement('span');
      pct.className = 'pct';
      pct.textContent = Math.round((entry.wordIndex / n) * 100) + '%';
      b.append(lbl, pct);
      b.title = entry.label;
      entry.el = b;
      frag.appendChild(b);
    });
    el.tocList.appendChild(frag);

    S.tocSorted = book.toc.map((entry, i) => ({ entry, i })).sort((a, b) => a.entry.wordIndex - b.entry.wordIndex || a.i - b.i);
    buildPageToc();

    // chapter ticks on the progress bar (top-level entries only)
    el.ticks.innerHTML = '';
    const top = book.toc.filter((e) => e.depth === 0 && e.wordIndex > 0);
    if (top.length && top.length <= 150) {
      for (const e of top) {
        const t = document.createElement('i');
        t.style.left = (e.wordIndex / Math.max(1, n - 1)) * 100 + '%';
        el.ticks.appendChild(t);
      }
    }
  }

  function updateChapter() {
    const pos = chapterPosFor(S.index);
    if (pos === S.chapterPos) return;
    S.chapterPos = pos;
    const cur = pos >= 0 ? S.tocSorted[pos].entry : null;
    const curStart = cur ? cur.wordIndex : 0;
    for (const e of S.book.toc) {
      if (!e.el) continue;
      e.el.classList.toggle('current', e === cur);
      e.el.classList.toggle('read', e.wordIndex < curStart);
    }
    el.chapterTitle.textContent = cur ? cur.label : (S.book.author || '');
    if (cur && cur.el && app.classList.contains('toc-open')) cur.el.scrollIntoView({ block: 'nearest' });
  }

  /* ================================================== stats */
  function fmtTime(min) {
    if (min < 1) return '<1 min';
    const h = Math.floor(min / 60), m = Math.round(min % 60);
    return h ? `${h}h ${m}m` : `${m} min`;
  }
  function updateStats() {
    if (!S.book) return;
    const n = S.book.words.length;
    const pct = n > 1 ? (S.index / (n - 1)) * 100 : 0;
    const left = (n - S.index) / settings.wpm * avgMultiplier();
    let chap = '';
    const starts = chapterStarts();
    const next = starts.find((s) => s > S.index);
    if (starts.length > 1) chap = ` · ${fmtTime(((next ?? n) - S.index) / settings.wpm * avgMultiplier())} left in chapter`;
    el.stats.textContent = `${pct.toFixed(pct < 10 ? 1 : 0)}% · ${fmtTime(left)} left${chap}`;
    el.stats.title = `Word ${(S.index + 1).toLocaleString()} of ${n.toLocaleString()}`;
  }

  /* ================================================== page panel */
  const panel = {
    pageIdx: -1, renderedPage: -1, token: 0,
    renderTask: null, vp: null, pageEl: null, hls: [],
    viewBook: null,  // book currently open in the book view
    pdfFollow: true, // PDF: keep showing the page being read
  };

  // EPUB / text books: the original book, shown in its own frame (js/bookview.js)
  const bookView = window.BookView.create(el.panelBody, {
    sectionOf: (i) => sectionOf(i),
    onWord: (i) => go(i),
    onFollow: (following) => setFollowUi(following),
    onLocation: (i) => showPageLocation(i),
    onKey: (e) => onKey(e),
  });

  /** Page colours: 'auto' follows the app theme. */
  function pageLook() {
    let theme = settings.pageLook;
    if (!theme || theme === 'auto') {
      const dark = settings.theme ? settings.theme === 'dark' : matchMedia('(prefers-color-scheme: dark)').matches;
      theme = dark ? 'night' : 'paper';
    }
    return { theme, zoom: settings.pageZoom || 1 };
  }

  function resetPanel() {
    panel.pageIdx = -1; panel.renderedPage = -1; panel.token++;
    if (panel.renderTask) { try { panel.renderTask.cancel(); } catch (_) { /* already done */ } }
    panel.vp = null; panel.pageEl = null; panel.hls = [];
    bookView.close();
    panel.viewBook = null;
    panel.pdfFollow = true;
    setFollowUi(true);
    el.panelBody.innerHTML = '';
  }

  function updatePanel(force) {
    if (!settings.pageOpen || !S.book) return;
    const pdf = S.book.kind === 'pdf';
    $('pagePanel').classList.toggle('is-pdf', pdf);
    el.panelBody.classList.toggle('framed', !pdf);
    if (pdf) {
      if (!panel.pdfFollow) return; // browsing another page
      const pi = S.book.pageOfWord(S.index);
      if (force || pi !== panel.pageIdx) renderPdfPage(pi);
      else highlightPdf();
    } else {
      if (panel.viewBook !== S.book) {
        panel.viewBook = S.book;
        bookView.setLook(pageLook());
        bookView.open(S.book);
        force = true;
      }
      bookView.show(S.index, { smooth: S.playing, jump: force });
    }
  }

  /** Show / hide the "back to current word" control. */
  function setFollowUi(following) {
    $('btnBackToWord').hidden = following;
    $('btnFollow').classList.toggle('active', !following);
  }

  /** Scroll the page view back to the word being read, and keep following it. */
  function followCurrent() {
    if (!S.book || !settings.pageOpen) return;
    if (S.book.kind === 'pdf') {
      if (panel.pdfFollow && panel.hls[0]) { ensureVisible(panel.hls[0], true); return; }
      panel.pdfFollow = true;
      setFollowUi(true);
      updatePanel(true);
    } else if (bookView.following) bookView.show(S.index, { jump: true });
    else bookView.setFollow(true);
  }

  /** Reader navigation brings the page view back to the current word. */
  function resumePageFollow() {
    if (!S.book || !settings.pageOpen) return;
    if (S.book.kind === 'pdf') {
      if (!panel.pdfFollow) { panel.pdfFollow = true; setFollowUi(true); updatePanel(true); }
    } else if (!bookView.following) bookView.setFollow(true);
  }

  /* ---- chapter navigation inside the page view (moves the view, not the reader) */
  function buildPageToc() {
    const sel = $('pageToc');
    sel.replaceChildren();
    S.tocSorted.forEach(({ entry }, pos) => {
      const o = document.createElement('option');
      o.value = String(pos);
      o.textContent = '\u2003'.repeat(Math.min(entry.depth || 0, 4)) + entry.label;
      sel.appendChild(o);
    });
    sel.hidden = !S.tocSorted.length;
    $('btnPagePrev').hidden = $('btnPageNext').hidden = !S.tocSorted.length;
  }

  function showPageLocation(i) {
    const pos = chapterPosFor(i);
    const sel = $('pageToc');
    if (pos >= 0 && sel.value !== String(pos) && document.activeElement !== sel) sel.value = String(pos);
  }

  function pageViewIndex() {
    if (S.book.kind !== 'pdf') return bookView.visibleIndex();
    const pg = S.book.pages[panel.pageIdx];
    return pg ? pg.start : S.index;
  }

  function browseChapter(pos) {
    const t = S.tocSorted[pos];
    if (!t) return;
    const e = t.entry;
    if (S.book.kind === 'pdf') {
      panel.pdfFollow = false;
      setFollowUi(false);
      renderPdfPage(S.book.pageOfWord(e.wordIndex));
    } else {
      bookView.browseTo({ index: e.wordIndex, path: e.path, frag: e.frag });
    }
    $('pageToc').value = String(pos);
  }

  function browseStep(dir) {
    if (!S.book || !S.tocSorted.length) return;
    const base = pageViewIndex();
    const t = S.tocSorted;
    let pos = -1;
    if (dir > 0) pos = t.findIndex((x) => x.entry.wordIndex > base);
    else for (let j = t.length - 1; j >= 0; j--) if (t[j].entry.wordIndex < base) { pos = j; break; }
    if (pos < 0) { toast(dir > 0 ? 'Last chapter' : 'First chapter', 1200); return; }
    browseChapter(pos);
  }

  function setPageZoom(delta) {
    settings.pageZoom = Math.round(Math.min(2, Math.max(0.7, (settings.pageZoom || 1) + delta)) * 10) / 10;
    saveSettings();
    bookView.setLook(pageLook());
    toast(`Page text ${Math.round(settings.pageZoom * 100)}%`, 900);
  }

  const LOOK_NAMES = { auto: 'Match app theme', paper: 'Paper', sepia: 'Sepia', night: 'Night' };
  function cyclePageLook() {
    const order = ['auto', 'paper', 'sepia', 'night'];
    settings.pageLook = order[(order.indexOf(settings.pageLook || 'auto') + 1) % order.length];
    saveSettings();
    bookView.setLook(pageLook());
    updateLookButton();
    toast('Page colour: ' + LOOK_NAMES[settings.pageLook], 1200);
  }
  function updateLookButton() {
    $('btnPageLook').title = `Page colour: ${LOOK_NAMES[settings.pageLook || 'auto']}`;
  }

  function sectionOf(i) {
    const secs = S.book.sections;
    let lo = 0, hi = secs.length - 1;
    while (lo < hi) {
      const mid = (lo + hi + 1) >> 1;
      if (secs[mid].start <= i) lo = mid; else hi = mid - 1;
    }
    // skip empty sections that share a start index
    while (lo < secs.length - 1 && secs[lo].count === 0 && secs[lo + 1].start <= i) lo++;
    return lo;
  }

  function ensureVisible(target, smooth) {
    const body = el.panelBody;
    const br = body.getBoundingClientRect();
    const er = target.getBoundingClientRect();
    const margin = br.height * 0.18;
    if (er.top < br.top + margin || er.bottom > br.bottom - margin) {
      body.scrollTo({ top: body.scrollTop + (er.top - br.top) - br.height * 0.35, behavior: smooth ? 'smooth' : 'auto' });
    }
  }

  el.panelBody.addEventListener('click', (e) => {
    if (S.book && S.book.kind === 'pdf') pdfClick(e);
  });

  /* ---- fixed-layout pages (PDF) */
  async function renderPdfPage(pi) {
    const book = S.book;
    panel.pageIdx = pi;
    const token = ++panel.token;
    el.panelTitle.textContent = `Page ${pi + 1} of ${book.pages.length}`;
    if (book.pages[pi]) showPageLocation(book.pages[pi].start);
    let page;
    try { page = await book.pdf.getPage(pi + 1); } catch (e) { console.error(e); return; }
    if (token !== panel.token) return;
    const avail = Math.max(200, el.panelBody.clientWidth - 32);
    const base = page.getViewport({ scale: 1 });
    const vp = page.getViewport({ scale: avail / base.width });
    const dpr = Math.min(3, window.devicePixelRatio || 1);
    const canvas = document.createElement('canvas');
    canvas.width = Math.floor(vp.width * dpr);
    canvas.height = Math.floor(vp.height * dpr);
    if (panel.renderTask) { try { panel.renderTask.cancel(); } catch (_) { /* finished */ } }
    const task = page.render({
      canvasContext: canvas.getContext('2d'),
      viewport: vp,
      transform: dpr !== 1 ? [dpr, 0, 0, dpr, 0, 0] : null,
    });
    panel.renderTask = task;
    try { await task.promise; } catch (_) { return; } // cancelled
    if (token !== panel.token) return;
    const wrap = document.createElement('div');
    wrap.className = 'pdf-page';
    wrap.style.width = vp.width + 'px';
    wrap.style.height = vp.height + 'px';
    wrap.appendChild(canvas);
    el.panelBody.replaceChildren(wrap);
    el.panelBody.scrollTop = 0;
    panel.vp = vp;
    panel.pageEl = wrap;
    panel.hls = [];
    panel.renderedPage = pi;
    highlightPdf();
  }

  function highlightPdf() {
    const book = S.book;
    if (!panel.vp || panel.renderedPage !== book.pageOfWord(S.index)) return;
    const r = book.rects[S.index] || [];
    let k = 0;
    for (let j = 0; j + 3 < r.length; j += 4, k++) {
      const v = panel.vp.convertToViewportRectangle([r[j], r[j + 1], r[j + 2], r[j + 3]]);
      const x = Math.min(v[0], v[2]), y = Math.min(v[1], v[3]);
      const w = Math.abs(v[2] - v[0]), h = Math.abs(v[3] - v[1]);
      let d = panel.hls[k];
      if (!d) { d = document.createElement('div'); d.className = 'pdf-hl'; panel.pageEl.appendChild(d); panel.hls.push(d); }
      d.style.display = '';
      d.style.left = x - 2 + 'px';
      d.style.top = y - 1 + 'px';
      d.style.width = w + 4 + 'px';
      d.style.height = h + 2 + 'px';
    }
    for (; k < panel.hls.length; k++) panel.hls[k].style.display = 'none';
    if (panel.hls[0] && r.length) ensureVisible(panel.hls[0], S.playing);
  }

  function pdfClick(e) {
    if (!panel.vp || !panel.pageEl || !panel.pageEl.contains(e.target)) return;
    const book = S.book;
    const box = panel.pageEl.getBoundingClientRect();
    const [px, py] = panel.vp.convertToPdfPoint(e.clientX - box.left, e.clientY - box.top);
    const pg = book.pages[panel.renderedPage];
    let best = -1, bestD = Infinity;
    for (let i = pg.start; i < pg.start + pg.count; i++) {
      const r = book.rects[i];
      for (let j = 0; j + 3 < r.length; j += 4) {
        const dx = Math.max(r[j] - px, 0, px - r[j + 2]);
        const dy = Math.max(r[j + 1] - py, 0, py - r[j + 3]);
        const d = dx + dy * 3;
        if (d < bestD) { bestD = d; best = i; }
      }
    }
    if (best >= 0) go(best);
  }

  let resizeTimer = 0;
  new ResizeObserver(() => {
    if (!S.book || S.book.kind !== 'pdf' || !settings.pageOpen) return;
    clearTimeout(resizeTimer);
    resizeTimer = setTimeout(() => { if (panel.pageIdx >= 0) renderPdfPage(panel.pageIdx); }, 150);
  }).observe(el.panelBody);

  function setPageOpen(open) {
    if (!S.book) return;
    settings.pageOpen = open;
    saveSettings();
    applySettings();
    if (open) {
      panel.pdfFollow = true;
      setFollowUi(true);
      updatePanel(true);
    } else resetPanel();
    showWord();
  }

  function setTocOpen(open) {
    if (!S.book) return;
    settings.tocOpen = open;
    saveSettings();
    applySettings();
    if (open) {
      const cur = S.chapterPos >= 0 ? S.tocSorted[S.chapterPos].entry : null;
      if (cur && cur.el) setTimeout(() => cur.el.scrollIntoView({ block: 'center' }), 220);
    }
    setTimeout(showWord, 220); // re-fit after the drawer animates
  }

  /* ================================================== loading */
  function positionKey(name, size) { return `focal:pos:${name}:${size}`; }
  function savePosition() {
    if (!S.book || !S.key) return;
    S.lastSave = performance.now();
    store.set(S.key, { index: S.index, at: Date.now() });
  }

  function showLoading(text, frac) {
    $('loading').hidden = frac === null;
    if (text) $('loadingText').textContent = text;
    $('loadingBar').style.width = Math.round((frac || 0) * 100) + '%';
  }

  async function openFile(file) {
    if (!file) return;
    pause();
    showLoading(`Reading “${file.name}”…`, 0);
    try {
      const book = await window.Loaders.loadFile(file, (f) => showLoading(null, f));
      if (!book.words.length) throw new Error('No readable text was found in this file. (Scanned PDFs without a text layer are not supported.)');
      const id = libraryId(file);
      setBook(book, positionKey(file.name, file.size));
      S.libId = id;
      setView('reader');
      rememberBook(file, book, id); // save to the library in the background
    } catch (err) {
      console.error(err);
      toast('Could not open file: ' + (err && err.message ? err.message : err), 5000);
    } finally {
      showLoading(null, null);
    }
  }

  async function openSample() {
    pause();
    const book = await window.Loaders.loadText(window.SAMPLE_TEXT, 'Welcome to Focal Reader');
    book.author = 'Sample';
    setBook(book, 'focal:pos:__sample__');
    S.libId = null;
    setView('reader');
  }

  /* ================================================== home / library */
  const libraryId = (file) => `${file.name}:${file.size}`; // matches positionKey's suffix
  const posFor = (id) => store.get('focal:pos:' + id, null);
  const rtf = typeof Intl !== 'undefined' && Intl.RelativeTimeFormat ? new Intl.RelativeTimeFormat(undefined, { numeric: 'auto' }) : null;

  function ago(ts) {
    if (!ts) return '';
    const s = (ts - Date.now()) / 1000;
    const units = [['year', 31536000], ['month', 2592000], ['week', 604800], ['day', 86400], ['hour', 3600], ['minute', 60]];
    for (const [u, sec] of units) if (Math.abs(s) >= sec) return rtf ? rtf.format(Math.round(s / sec), u) : new Date(ts).toLocaleDateString();
    return 'just now';
  }

  /** Minutes to read `words` words at the current speed settings. */
  const readMinutes = (words) => (words / settings.wpm) * avgMultiplier();

  function setView(view) {
    S.view = view;
    app.classList.toggle('view-home', view === 'home');
    app.classList.toggle('view-reader', view === 'reader');
    if (view === 'home') {
      if (S.playing) pause();
      savePosition();
      el.bookTitle.textContent = 'Focal Reader';
      el.chapterTitle.textContent = 'Library';
      document.title = 'Focal Reader';
      renderHome();
    } else if (S.book) {
      el.bookTitle.textContent = S.book.title || 'Untitled';
      document.title = (S.book.title || 'Untitled') + ' · Focal Reader';
      S.chapterPos = -2;
      updateChapter();
      showWord();
      if (settings.pageOpen) updatePanel(true);
    }
  }

  /** Save the file + metadata so the book can be reopened from the home page. */
  async function rememberBook(file, book, id) {
    try {
      const prev = await window.Library.get(id);
      const now = Date.now();
      const meta = Object.assign({}, prev, {
        id,
        name: file.name,
        size: file.size,
        kind: book.kind === 'pdf' ? 'pdf' : /\.epub$/i.test(file.name) ? 'epub' : 'text',
        title: book.title || file.name,
        author: book.author || '',
        words: book.words.length,
        toc: book.tocIsPages ? [] : book.toc.slice(0, 500).map((t) => ({ l: t.label, w: t.wordIndex })),
        addedAt: (prev && prev.addedAt) || now,
        lastOpened: now,
      });
      if (!prev || !prev.stored) {
        try {
          await window.Library.putFile(id, file);
          meta.stored = true;
          window.Library.persist();
        } catch (err) {
          console.warn('Could not store book file', err);
          meta.stored = false;
          toast('Couldn’t keep a copy in your library (browser storage may be full). You can still read it now.', 4500);
        }
      }
      if (!prev || !prev.cover) meta.cover = await window.Library.makeCover(book);
      await window.Library.put(meta);
    } catch (err) {
      console.warn('Library unavailable', err);
    }
  }

  async function openFromLibrary(id) {
    if (S.book && S.libId === id) { setView('reader'); return; }
    let meta = null, file = null;
    try {
      meta = await window.Library.get(id);
      if (meta && meta.stored) file = await window.Library.getFile(id);
    } catch (err) { console.warn(err); }
    if (!file) {
      toast(`Choose “${meta ? meta.name : 'the file'}” again to keep reading — no copy was saved.`, 4000);
      el.fileInput.click();
      return;
    }
    await openFile(file instanceof File ? file : new File([file], meta.name, { type: file.type }));
  }

  async function removeBook(id) {
    let meta = null;
    try { meta = await window.Library.get(id); } catch (_) { /* gone already */ }
    const title = meta ? meta.title : id;
    if (!confirm(`Remove “${title}” from your library?\n\nThe saved copy and your reading position will be deleted.`)) return;
    try { await window.Library.remove(id); } catch (err) { console.warn(err); }
    try { localStorage.removeItem('focal:pos:' + id); } catch (_) { /* storage unavailable */ }
    if (S.libId === id) S.libId = null;
    renderHome();
  }

  function coverEl(meta) {
    const box = document.createElement('div');
    box.className = 'cover';
    if (meta.cover) {
      const img = document.createElement('img');
      img.src = meta.cover;
      img.alt = '';
      box.appendChild(img);
    } else {
      let h = 0;
      for (const ch of meta.title || '') h = (h * 31 + ch.charCodeAt(0)) % 360;
      box.classList.add('cover-ph');
      box.style.setProperty('--h', h);
      const t = document.createElement('span');
      t.textContent = meta.title || meta.name;
      box.appendChild(t);
    }
    return box;
  }

  function line(cls, text) {
    const d = document.createElement('div');
    d.className = cls;
    d.textContent = text;
    return d;
  }

  function bookCard(b) {
    const { m } = b;
    const card = document.createElement('article');
    card.className = 'book-card ' + b.state;
    const open = document.createElement('button');
    open.className = 'book-open';
    open.dataset.id = m.id;
    const info = document.createElement('div');
    info.className = 'book-info';
    info.appendChild(line('book-name', m.title || m.name));
    if (m.author) info.appendChild(line('book-author', m.author));
    const n = Math.max(1, m.words);
    const pct = Math.min(100, (b.index / Math.max(1, n - 1)) * 100);
    if (b.state === 'reading') {
      const ch = (m.toc || []).filter((t) => t.w <= b.index).pop();
      if (ch) info.appendChild(line('book-chapter', ch.l));
    }
    if (!m.stored) info.appendChild(line('badge', 'Choose the file again to read'));
    const meta = document.createElement('div');
    meta.className = 'book-meta';
    if (b.state !== 'new') {
      const bar = document.createElement('div');
      bar.className = 'book-bar';
      bar.innerHTML = `<i style="width:${pct.toFixed(1)}%"></i>`;
      meta.appendChild(bar);
    }
    const words = m.words.toLocaleString() + ' words';
    if (b.state === 'reading') {
      meta.insertAdjacentHTML('beforeend', `<span><b>${fmtTime(readMinutes(n - b.index))} left</b> · ${Math.floor(pct)}%</span><span>Read ${ago(b.pos.at)}</span>`);
    } else if (b.state === 'new') {
      meta.insertAdjacentHTML('beforeend', `<span><b>${fmtTime(readMinutes(n))}</b> to read</span><span>${words}</span>`);
    } else {
      meta.insertAdjacentHTML('beforeend', `<span><b>Finished</b> ${ago(b.pos && b.pos.at)}</span><span>${words} · ${fmtTime(readMinutes(n))}</span>`);
    }
    info.appendChild(meta);
    open.append(coverEl(m), info);
    open.title = b.state === 'done' ? 'Read again' : b.state === 'reading' ? 'Continue reading' : 'Start reading';
    const rm = document.createElement('button');
    rm.className = 'icon-btn small book-remove';
    rm.dataset.remove = m.id;
    rm.title = 'Remove from library';
    rm.setAttribute('aria-label', `Remove ${m.title || m.name} from library`);
    rm.innerHTML = '<svg viewBox="0 0 24 24"><path d="M6 6l12 12M18 6L6 18"/></svg>';
    card.append(open, rm);
    return card;
  }

  function shelf(title, summary, books) {
    const sec = document.createElement('section');
    sec.className = 'shelf';
    const h = document.createElement('h2');
    h.textContent = title;
    if (summary) { const s = document.createElement('small'); s.textContent = summary; h.appendChild(s); }
    const grid = document.createElement('div');
    grid.className = 'shelf-grid';
    for (const b of books) grid.appendChild(bookCard(b));
    sec.append(h, grid);
    return sec;
  }

  let homeToken = 0;
  async function renderHome() {
    const token = ++homeToken;
    let metas = [];
    let available = true;
    try { metas = (await window.Library.all()) || []; } catch (err) { available = false; console.warn(err); }
    if (token !== homeToken) return;

    const books = metas.map((m) => {
      const pos = posFor(m.id);
      const index = pos && pos.index < m.words ? pos.index : 0;
      const finished = m.words > 0 && (index >= m.words - 1 || index / m.words >= 0.995);
      return { m, pos, index, state: finished ? 'done' : index > 0 ? 'reading' : 'new' };
    });
    const at = (b) => (b.pos && b.pos.at) || b.m.lastOpened || b.m.addedAt || 0;
    const reading = books.filter((b) => b.state === 'reading').sort((a, b) => at(b) - at(a));
    const fresh = books.filter((b) => b.state === 'new').sort((a, b) => (b.m.addedAt || 0) - (a.m.addedAt || 0));
    const done = books.filter((b) => b.state === 'done').sort((a, b) => at(b) - at(a));

    $('homeEmpty').hidden = books.length > 0;
    $('homeHead').hidden = books.length === 0;
    const pace = `${settings.wpm} wpm${settings.smart && !settings.tts ? ' with smart pauses' : ''}`;
    $('homeSub').textContent = `${books.length} ${books.length === 1 ? 'book' : 'books'} · time estimates at ${pace}`;
    const resume = $('btnResume');
    resume.hidden = !S.book;
    if (S.book) resume.querySelector('span').textContent = `Back to “${S.book.title || 'Untitled'}”`;

    const out = [];
    if (reading.length) {
      const left = reading.reduce((sum, b) => sum + readMinutes(b.m.words - b.index), 0);
      out.push(shelf('Continue reading', `${fmtTime(left)} left in total`, reading));
    }
    if (fresh.length) out.push(shelf('Not started', `${fmtTime(fresh.reduce((sum, b) => sum + readMinutes(b.m.words), 0))} of reading`, fresh));
    if (done.length) out.push(shelf('Finished', `${done.length} ${done.length === 1 ? 'book' : 'books'}`, done));
    if (!available) out.push(line('home-note', 'Your browser is blocking storage for this page, so books can’t be saved to a library. You can still open and read files.'));
    $('homeSections').replaceChildren(...out);
  }

  $('homeSections').addEventListener('click', (e) => {
    const rm = e.target.closest('[data-remove]');
    if (rm) { removeBook(rm.dataset.remove); return; }
    const open = e.target.closest('.book-open');
    if (open) openFromLibrary(open.dataset.id);
  });

  function setBook(book, key) {
    if (S.book && S.book.pdf && S.book.pdf !== book.pdf) { try { S.book.pdf.destroy(); } catch (_) { /* ignore */ } }
    resetPanel();
    S.book = book;
    S.key = key;
    S.chapterPos = -2;
    el.bookTitle.textContent = book.title || 'Untitled';
    document.title = (book.title || 'Untitled') + ' · Focal Reader';
    el.progress.max = Math.max(0, book.words.length - 1);
    renderToc();
    applySettings();
    const saved = store.get(key, null);
    const start = saved && saved.index < book.words.length ? saved.index : 0;
    setIndex(start);
    updatePanel(true);
    if (start > 0) toast('Resumed where you left off', 1600);
  }

  /* ================================================== controls wiring */
  const on = (id, ev, fn) => $(id).addEventListener(ev, fn);
  on('btnPlay', 'click', toggle);
  on('btnPrevWord', 'click', () => go(S.index - 1));
  on('btnNextWord', 'click', () => go(S.index + 1));
  on('btnPrevSent', 'click', prevSentence);
  on('btnNextSent', 'click', nextSentence);
  on('btnPrevCh', 'click', prevChapter);
  on('btnNextCh', 'click', nextChapter);
  on('btnSlower', 'click', () => setWpm(settings.wpm - 25));
  on('btnFaster', 'click', () => setWpm(settings.wpm + 25));
  on('wpmRange', 'input', (e) => setWpm(+e.target.value));
  on('wpmInput', 'change', (e) => setWpm(+e.target.value || settings.wpm));
  on('progress', 'input', (e) => { go(+e.target.value); });
  on('progress', 'change', (e) => e.target.blur());
  on('wpmRange', 'change', (e) => e.target.blur());
  on('btnOpen', 'click', () => el.fileInput.click());
  on('btnOpen2', 'click', () => el.fileInput.click());
  on('btnOpenLib', 'click', () => el.fileInput.click());
  on('btnSampleLib', 'click', openSample);
  on('btnHome', 'click', () => setView('home'));
  on('btnResume', 'click', () => setView('reader'));
  on('btnSample', 'click', openSample);
  on('fileInput', 'change', (e) => { openFile(e.target.files[0]); e.target.value = ''; });
  on('btnPage', 'click', () => setPageOpen(!settings.pageOpen));
  on('btnPageClose', 'click', () => setPageOpen(false));
  on('btnFollow', 'click', followCurrent);
  on('btnBackToWord', 'click', followCurrent);
  on('btnPagePrev', 'click', () => browseStep(-1));
  on('btnPageNext', 'click', () => browseStep(1));
  on('pageToc', 'change', (e) => { browseChapter(+e.target.value); e.target.blur(); });
  on('btnPageSmaller', 'click', () => setPageZoom(-0.1));
  on('btnPageLarger', 'click', () => setPageZoom(0.1));
  on('btnPageLook', 'click', cyclePageLook);
  updateLookButton();
  matchMedia('(prefers-color-scheme: dark)').addEventListener('change', () => bookView.setLook(pageLook()));
  on('btnToc', 'click', () => setTocOpen(!settings.tocOpen));
  on('btnTocClose', 'click', () => setTocOpen(false));
  on('btnTheme', 'click', () => {
    const dark = settings.theme ? settings.theme === 'dark' : matchMedia('(prefers-color-scheme: dark)').matches;
    settings.theme = dark ? 'light' : 'dark';
    saveSettings();
    applySettings();
    bookView.setLook(pageLook());
  });
  on('btnHelp', 'click', () => { $('help').hidden = false; });
  on('btnHelpClose', 'click', () => { $('help').hidden = true; });
  $('help').addEventListener('click', (e) => { if (e.target.id === 'help') $('help').hidden = true; });
  on('btnSettings', 'click', (e) => { e.stopPropagation(); $('settings').hidden = !$('settings').hidden; });
  document.addEventListener('click', (e) => {
    const pop = $('settings');
    if (!pop.hidden && !pop.contains(e.target) && !e.target.closest('#btnSettings')) pop.hidden = true;
  });
  on('optSmart', 'change', (e) => {
    settings.smart = e.target.checked; saveSettings(); updateStats();
    if (S.playing && settings.tts && useNatural()) nv.start(S.index); // sentence gaps change
  });
  on('optRamp', 'change', (e) => { settings.ramp = e.target.checked; saveSettings(); });
  on('optAwake', 'change', (e) => { settings.keepAwake = e.target.checked; saveSettings(); updateWakeLock(); });
  if (!wakeSupported) {
    $('optAwake').disabled = true;
    $('optAwakeNote').textContent = 'Not supported in this browser';
  }
  on('optPivot', 'change', (e) => { settings.pivot = e.target.checked; saveSettings(); applySettings(); });
  on('optSize', 'input', (e) => { settings.size = +e.target.value; saveSettings(); applySettings(); showWord(); });
  on('optFont', 'change', (e) => { settings.font = e.target.value; saveSettings(); applySettings(); showWord(); });
  on('optTts', 'change', (e) => setTts(e.target.checked));
  on('btnSpeechLog', 'click', copySpeechLog);
  on('btnVoiceReset', 'click', resetVoice);
  on('btnVoice', 'click', () => setTts(!settings.tts));
  on('optEngine', 'change', (e) => {
    const was = S.playing;
    if (was) pause();
    settings.engine = e.target.value;
    saveSettings();
    nv.enable(); // choosing an engine again clears an earlier give-up
    slog('engine', { engine: settings.engine, resolved: useNatural() ? 'natural' : 'browser' });
    if (settings.engine === 'natural' && !nv.usable()) toast('The natural voice server isn’t running — start it with: python -m focal_voice', 4000);
    populateVoices();
    updateEngineUi();
    if (was) play(); else updatePace();
  });
  on('optSync', 'input', (e) => {
    settings.nvSync = +e.target.value;
    saveSettings();
    $('syncOut').textContent = (settings.nvSync > 0 ? '+' : '') + settings.nvSync + ' ms';
    setFill(e.target);
  });
  on('optVoice', 'change', (e) => {
    // the list shows natural voices whenever that engine is available, even with
    // read aloud off or no book open, so save the choice the same way
    if (useNatural(true)) {
      settings.nvVoice = e.target.value;
      saveSettings();
      nv.voiceChanged();
      if (S.playing && useNatural()) nv.start(S.index); else updatePace();
      return;
    }
    settings.voice = e.target.value;
    tts.upm = 0; // new voice: syncVoice() loads its own calibration on the next sentence
    tts.upmMs = 0;
    saveSettings();
    if (S.playing && settings.tts) restartSpeech(250); else updatePace();
  });
  on('optAutoPace', 'change', (e) => {
    settings.autoPace = e.target.checked;
    saveSettings();
    if (useNatural()) { nv.updateRate(); updatePace(); return; }
    if (S.playing && settings.tts) restartSpeech(250); else updatePace();
  });
  if (synth) {
    if (synth.addEventListener) synth.addEventListener('voiceschanged', populateVoices);
    else synth.onvoiceschanged = populateVoices;
  }
  populateVoices();
  updateEngineUi();
  nv.refresh();

  el.tocList.addEventListener('click', (e) => {
    const b = e.target.closest('.toc-item');
    if (!b) return;
    const entry = S.book.toc[+b.dataset.i];
    go(entry.wordIndex);
    if (window.innerWidth <= 900) setTocOpen(false);
  });

  // clicking the word itself toggles playback
  $('rsvp').addEventListener('click', toggle);

  // keep mouse clicks from leaving focus on buttons (so Space stays play/pause)
  document.addEventListener('mousedown', (e) => { if (e.target.closest('button')) e.preventDefault(); });

  /* ---- keyboard (also called for keys pressed inside the page view frame) */
  function onKey(e) {
    const t = e.target;
    if (t.matches && t.matches('input[type="number"], input[type="text"], select, textarea')) {
      if (e.key === 'Escape' || e.key === 'Enter') t.blur();
      return;
    }
    if (e.metaKey || e.ctrlKey || e.altKey) return;
    const help = $('help');
    if (e.key === 'Escape') {
      if (!help.hidden) help.hidden = true;
      else if (!$('settings').hidden) $('settings').hidden = true;
      else if (window.innerWidth <= 900 && settings.tocOpen) setTocOpen(false);
      return;
    }
    if (e.key === '?') { help.hidden = !help.hidden; e.preventDefault(); return; }
    if (!help.hidden) return;
    const k = e.key.length === 1 ? e.key.toLowerCase() : e.key;
    if (k === 'o') { el.fileInput.click(); e.preventDefault(); return; }
    if (k === 'h') { // home ↔ current book
      if (S.view === 'reader') setView('home'); else if (S.book) setView('reader');
      e.preventDefault();
      return;
    }
    if (!S.book || S.view !== 'reader') return;
    if ((k === ' ' || k === 'Enter') && t.matches && t.matches('button, input[type="checkbox"]')) return; // native activation
    let handled = true;
    switch (k) {
      case ' ': toggle(); break;
      case 'ArrowUp': setWpm(settings.wpm + (e.shiftKey ? 100 : 25), true); break;
      case 'ArrowDown': setWpm(settings.wpm - (e.shiftKey ? 100 : 25), true); break;
      case 'ArrowLeft': e.shiftKey ? prevSentence() : go(S.index - 1); break;
      case 'ArrowRight': e.shiftKey ? nextSentence() : go(S.index + 1); break;
      case ',': case '<': prevParagraph(); break;
      case '.': case '>': nextParagraph(); break;
      case '[': case '{': prevChapter(); break;
      case ']': case '}': nextChapter(); break;
      case 'Home': chapterStart(); break;
      case 'End': go(S.book.words.length - 1); break;
      case 'r': go(S.index - 10); break;
      case 't': setTocOpen(!settings.tocOpen); break;
      case 'p': setPageOpen(!settings.pageOpen); break;
      case 'v': setTts(!settings.tts); break;
      case 'f': toggleFullscreen(); break;
      case '-': case '_': settings.size = Math.max(28, settings.size - 4); saveSettings(); applySettings(); showWord(); toast(settings.size + 'px'); break;
      case '=': case '+': settings.size = Math.min(120, settings.size + 4); saveSettings(); applySettings(); showWord(); toast(settings.size + 'px'); break;
      default:
        if (/^[1-9]$/.test(k)) setWpm(+k * 100, true);
        else handled = false;
    }
    if (handled) e.preventDefault();
  }
  document.addEventListener('keydown', onKey);

  function toggleFullscreen() {
    if (document.fullscreenElement) document.exitFullscreen();
    else if (root.requestFullscreen) root.requestFullscreen().catch(() => app.classList.toggle('focus-mode'));
  }
  document.addEventListener('fullscreenchange', () => {
    app.classList.toggle('focus-mode', !!document.fullscreenElement);
    setTimeout(() => { showWord(); if (S.book && S.book.kind === 'pdf' && panel.pageIdx >= 0) renderPdfPage(panel.pageIdx); }, 100);
  });

  /* ---- panel resizer */
  (function () {
    const rz = $('resizer');
    let dragging = false;
    rz.addEventListener('pointerdown', (e) => { dragging = true; rz.classList.add('dragging'); rz.setPointerCapture(e.pointerId); });
    rz.addEventListener('pointermove', (e) => {
      if (!dragging) return;
      const main = document.querySelector('.main').getBoundingClientRect();
      const w = Math.max(260, Math.min(main.right - e.clientX, main.width - 340));
      settings.panelW = Math.round(w);
      root.style.setProperty('--panel-w', settings.panelW + 'px');
      showWord();
    });
    const end = () => {
      if (!dragging) return;
      dragging = false;
      rz.classList.remove('dragging');
      saveSettings();
    };
    rz.addEventListener('pointerup', end);
    rz.addEventListener('pointercancel', end);
  })();

  /* ---- drag & drop */
  let dragDepth = 0;
  window.addEventListener('dragenter', (e) => { if (e.dataTransfer && [...e.dataTransfer.types].includes('Files')) { dragDepth++; $('drop').hidden = false; e.preventDefault(); } });
  window.addEventListener('dragover', (e) => e.preventDefault());
  window.addEventListener('dragleave', () => { dragDepth = Math.max(0, dragDepth - 1); if (!dragDepth) $('drop').hidden = true; });
  window.addEventListener('drop', (e) => {
    e.preventDefault();
    dragDepth = 0;
    $('drop').hidden = true;
    const f = e.dataTransfer && e.dataTransfer.files[0];
    if (f) openFile(f);
  });

  window.addEventListener('resize', () => showWord());
  // silent RSVP pauses in a background tab; read-aloud keeps going so you can listen
  document.addEventListener('visibilitychange', () => {
    updateWakeLock(); // re-take the lock when coming back to the tab
    if (!document.hidden) return;
    if (S.playing && !settings.tts) pause(); else savePosition();
  });
  window.addEventListener('beforeunload', () => { savePosition(); stopSpeech(); nv.stop(); });

  applySettings();
  setView('home');

  // test hook
  window.__focal = { speechReport, S, settings, tts, nv, wake, setView, renderHome, openFile, go, play, pause, setPageOpen, setTocOpen, panel };
})();
