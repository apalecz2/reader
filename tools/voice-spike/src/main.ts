/* Voice spike, browser side: runs the timed Kokoro model in onnxruntime-web on the
 * exact tokens the native prototype used, and compares speed, durations and word
 * timings. Also checks espeak-ng (WASM) phonemes against the Python phonemizer.
 *
 * URL params: ep=webgpu|wasm  model=fp32|q8|q8c|fp16  threads=N  cases=N (limit)
 * Results land in window.__results (the runner collects them). */
import * as ort from 'onnxruntime-web/all';
import { phonemize } from 'phonemizer';

const DURATION = '/encoder/Clip_output_0';
const out = document.getElementById('out')!;
const log = (s: string) => { out.textContent += s + '\n'; console.log(s); };

interface Pass { phon: string; tokens: number[]; dur: number[]; samples: number; ms: number }
interface Case {
  voice: string; speed: number; text: string; words: string[];
  per_word_phonemes: string[]; sentence_phonemes: string; passes: Pass[];
  starts: number[]; speech_s: number; synth_ms: number; model_ms: number;
}
interface Ref { meta: { vocab: Record<string, number>; frame_samples: number; sample_rate: number; onset_lead_s: number; device: string }; cases: Case[] }

const params = new URLSearchParams(location.search);
const EP = params.get('ep') || 'webgpu';
const MODEL = params.get('model') || 'fp32';
const THREADS = +(params.get('threads') || navigator.hardwareConcurrency || 4);
const LIMIT = +(params.get('cases') || 0);
const ONLY_PHONEMES = params.has('phonemes');

/* ---------------------------------------------------------------- timing maths (port of focal_voice/tts.py) */
const SR = 24000, FRAME = 600;

function trimHead(a: Float32Array, thresh = 0.012, keepMs = 25): { head: number; length: number } {
  let first = -1, last = -1;
  for (let i = 0; i < a.length; i++) if (Math.abs(a[i]) > thresh) { if (first < 0) first = i; last = i; }
  if (first < 0) return { head: 0, length: 0 };
  const keep = (SR * keepMs) / 1000 | 0;
  const head = Math.max(0, first - keep);
  return { head, length: Math.min(a.length, last + keep) - head };
}

/** Word start times from per-token durations, exactly as _synth_exact does. */
function wordStarts(phon: string, dur: number[], counts: number[], audio: Float32Array, speed: number, lead: number): number[] {
  const wordTok: number[] = [];
  let prevSpace = true;
  for (let j = 0; j < phon.length; j++) {
    if (phon[j] === ' ') prevSpace = true;
    else if (prevSpace) { wordTok.push(j); prevSpace = false; }
  }
  const cum = [0];
  for (const d of dur) cum.push(cum[cum.length - 1] + d);
  const { head, length } = trimHead(audio);
  const leadS = (lead * SR) / speed;
  const starts: (number | null)[] = [];
  let pw = 0;
  for (const c of counts) {
    if (c && pw < wordTok.length) {
      const frame = cum[wordTok[pw] + 1];
      starts.push(Math.max(0, Math.min(length, frame * FRAME - head - leadS)) / SR);
    } else starts.push(null);
    pw += c;
  }
  let nxt = length / SR;
  for (let k = starts.length - 1; k >= 0; k--) { if (starts[k] === null) starts[k] = nxt; nxt = starts[k]!; }
  for (let k = 1; k < starts.length; k++) starts[k] = Math.max(starts[k]!, starts[k - 1]!);
  return starts as number[];
}

/* ---------------------------------------------------------------- phonemes */
const PUNCT = /(\s*[;:,.!?¡¿—…"«»“”()\[\]{}]+\s*)+/g;

/** espeak-ng WASM, with punctuation kept the way Python's preserve_punctuation does. */
async function phonemizeKeepPunct(text: string, lang: string): Promise<string> {
  const parts: string[] = [];
  let last = 0;
  for (const m of text.matchAll(PUNCT)) {
    if (m.index! > last) parts.push((await phonemize(text.slice(last, m.index), lang)).join(' '));
    parts.push(m[0]);
    last = m.index! + m[0].length;
  }
  if (last < text.length) parts.push((await phonemize(text.slice(last), lang)).join(' '));
  return parts.join('').replace(/\s+/g, ' ').trim();
}

const known = (s: string, vocab: Record<string, number>) => [...s].filter((c) => c in vocab).join('');

async function phonemeParity(ref: Ref) {
  const vocab = ref.meta.vocab;
  const seen = new Set<string>();
  let words = 0, wordsEqual = 0, sentences = 0, sentencesEqual = 0;
  const diffs: { word: string; py: string; js: string }[] = [];
  const t0 = performance.now();
  for (const c of ref.cases) {
    const lang = c.voice.startsWith('b') ? 'en-gb' : 'en-us';
    const key = lang + c.text;
    if (seen.has(key)) continue;
    seen.add(key);
    const sentence = known(await phonemizeKeepPunct(c.text, lang), vocab);
    sentences++;
    if (sentence === c.sentence_phonemes) sentencesEqual++;
    else diffs.push({ word: '(sentence) ' + c.text.slice(0, 40), py: c.sentence_phonemes, js: sentence });
    for (let k = 0; k < c.words.length; k++) {
      const js = known(await phonemizeKeepPunct(c.words[k], lang), vocab);
      words++;
      if (js === c.per_word_phonemes[k]) wordsEqual++;
      else diffs.push({ word: c.words[k], py: c.per_word_phonemes[k], js });
    }
  }
  const ms = performance.now() - t0;
  return { sentences, sentencesEqual, words, wordsEqual, msTotal: Math.round(ms), diffs: diffs.slice(0, 40) };
}

/* ---------------------------------------------------------------- model runs */
async function main() {
  const ref: Ref = await (await fetch('/ref/reference.json')).json();
  const results: any = { ep: EP, model: MODEL, threads: THREADS, ua: navigator.userAgent, crossOriginIsolated, refDevice: ref.meta.device };

  results.phonemes = await phonemeParity(ref);
  log(`phonemes: sentences ${results.phonemes.sentencesEqual}/${results.phonemes.sentences}, words ${results.phonemes.wordsEqual}/${results.phonemes.words} identical (${results.phonemes.msTotal} ms)`);
  if (ONLY_PHONEMES) { (window as any).__results = results; log('done'); return; }

  if (EP === 'webgpu') {
    const gpu = (navigator as any).gpu;
    const adapter = gpu && await gpu.requestAdapter();
    results.adapter = adapter ? (adapter.info ? { vendor: adapter.info.vendor, architecture: adapter.info.architecture, description: adapter.info.description } : 'yes') : null;
    if (!adapter) { results.error = 'WebGPU unavailable in this browser'; (window as any).__results = results; log(results.error); log('done'); return; }
  }
  ort.env.wasm.wasmPaths = '/ort/';
  ort.env.wasm.numThreads = THREADS;
  ort.env.logLevel = 'error';

  const styles = new Map<string, Float32Array>();
  for (const v of new Set(ref.cases.map((c) => c.voice))) {
    styles.set(v, new Float32Array(await (await fetch(`/ref/${v}.f32`)).arrayBuffer()));
  }

  const tLoad = performance.now();
  const modelBuf = await (await fetch(`/models/kokoro-timed-${MODEL}.onnx`)).arrayBuffer();
  results.download_ms = Math.round(performance.now() - tLoad);
  results.model_mb = +(modelBuf.byteLength / 1e6).toFixed(1);
  const tSess = performance.now();
  let session: ort.InferenceSession;
  try {
    session = await ort.InferenceSession.create(modelBuf, { executionProviders: [EP], graphOptimizationLevel: 'all' });
  } catch (e) {
    results.error = 'session: ' + String((e as Error).message || e).slice(0, 400);
    (window as any).__results = results; log(results.error); log('done'); return;
  }
  results.session_ms = Math.round(performance.now() - tSess);
  log(`session ${EP}/${MODEL}: ${results.session_ms} ms (download ${results.download_ms} ms, ${results.model_mb} MB)`);
  const tokName = session.inputNames.includes('input_ids') ? 'input_ids' : 'tokens';

  async function run(p: Pass, voice: string, speed: number) {
    const ids = BigInt64Array.from([0, ...p.tokens, 0].map(BigInt));
    const st = styles.get(voice)!;
    const row = p.tokens.length - 1;
    const feeds: Record<string, ort.Tensor> = {
      [tokName]: new ort.Tensor('int64', ids, [1, ids.length]),
      style: new ort.Tensor('float32', st.slice(row * 256, row * 256 + 256), [1, 256]),
      speed: new ort.Tensor('float32', Float32Array.from([speed]), [1]),
    };
    const t0 = performance.now();
    const o = await session.run(feeds);
    const ms = performance.now() - t0;
    const audio = o[session.outputNames[0]].data as Float32Array;
    const durRaw = o[DURATION].data as ArrayLike<number | bigint>;
    const dur = Array.from(durRaw, (x) => Math.round(Number(x)));
    return { ms, audio, dur };
  }

  // warm-up: first runs compile shaders / allocate
  const warm = ref.cases[1];
  const tWarm = performance.now();
  try {
    await run(warm.passes[0], warm.voice, warm.speed);
    await run(ref.cases[3].passes[0], ref.cases[3].voice, ref.cases[3].speed);
  } catch (e) {
    results.error = 'run: ' + String((e as Error).message || e).slice(0, 400);
    (window as any).__results = results; log(results.error); log('done'); return;
  }
  results.warmup_ms = Math.round(performance.now() - tWarm);

  const cases = LIMIT ? ref.cases.slice(0, LIMIT) : ref.cases;
  results.cases = [];
  for (const c of cases) {
    let ms = 0, samples = 0, framesEqual = 0, frames = 0, maxFrameDiff = 0;
    const starts: number[] = [];
    let offset = 0, error: string | null = null;
    const counts = c.per_word_phonemes.map((p) => p.split(' ').filter(Boolean).length);
    let cw = 0;
    for (const p of c.passes) {
      try {
        const r = await run(p, c.voice, c.speed);
        ms += r.ms;
        samples += r.audio.length;
        for (let k = 0; k < p.dur.length; k++) {
          frames++;
          if (r.dur[k] === p.dur[k]) framesEqual++;
          maxFrameDiff = Math.max(maxFrameDiff, Math.abs((r.dur[k] ?? 0) - p.dur[k]));
        }
        // word counts covered by this pass (passes split at word boundaries)
        const passWords = p.phon.split(' ').filter(Boolean).length;
        const sub: number[] = [];
        let acc = 0;
        while (cw < counts.length && acc < passWords) { sub.push(counts[cw]); acc += counts[cw]; cw++; }
        while (cw < counts.length && counts[cw] === 0) { sub.push(0); cw++; }
        const s = wordStarts(p.phon, r.dur, sub, r.audio, c.speed, 0.045);
        starts.push(...s.map((x) => x + offset));
        offset += trimHead(r.audio).length / SR;
      } catch (e) { error = String((e as Error).message || e).slice(0, 200); break; }
    }
    const errs = c.starts.slice(0, starts.length).map((x, k) => Math.abs(x - starts[k]) * 1000).sort((a, b) => a - b);
    const audioS = c.speech_s;
    const row = {
      voice: c.voice, speed: c.speed, words: c.words.length, audio_s: audioS,
      ms: Math.round(ms), native_ms: Math.round(c.model_ms), rtf: +(audioS / (ms / 1000)).toFixed(2), native_rtf: +(audioS / (c.model_ms / 1000)).toFixed(2),
      framesEqual, frames, maxFrameDiff,
      startErrMedianMs: errs.length ? +errs[errs.length >> 1].toFixed(1) : null,
      startErrMaxMs: errs.length ? +errs[errs.length - 1].toFixed(1) : null,
      wordsTimed: starts.length, error,
    };
    results.cases.push(row);
    log(`${c.voice} x${c.speed} ${String(c.words.length).padStart(3)}w: ${row.ms} ms (${row.rtf}x rt, native ${row.native_rtf}x) frames ${framesEqual}/${frames} start err med ${row.startErrMedianMs} ms max ${row.startErrMaxMs} ms${error ? ' ERROR ' + error : ''}`);
  }
  const ok = results.cases.filter((r: any) => !r.error);
  const sum = (f: (r: any) => number) => ok.reduce((a: number, r: any) => a + f(r), 0);
  results.summary = {
    rtf: +(sum((r) => r.audio_s) / (sum((r) => r.ms) / 1000)).toFixed(2),
    native_rtf: +(sum((r) => r.audio_s) / (sum((r) => r.native_ms) / 1000)).toFixed(2),
    frames_equal_pct: +((100 * sum((r) => r.framesEqual)) / Math.max(1, sum((r) => r.frames))).toFixed(1),
    worst_start_err_ms: Math.max(0, ...ok.map((r: any) => r.startErrMaxMs ?? 0)),
    failed_cases: results.cases.length - ok.length,
  };
  log('summary ' + JSON.stringify(results.summary));
  (window as any).__results = results;
  log('done');
}

main().catch((e) => { (window as any).__results = { error: String(e?.stack || e) }; log('FATAL ' + e); log('done'); });
