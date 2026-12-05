"""Kokoro-82M on ONNX Runtime, tuned for the machine, with per-word timings.

Provider choice. The "best" accelerator on paper isn't always fastest for Kokoro: its
input length changes with every sentence, and some providers (CoreML in particular)
split such graphs into many CPU/accelerator partitions. So on first run each candidate
from `platform_opt.candidates()` is timed on sentences of lengths it hasn't seen
during warm-up, and the fastest wins. The result is cached next to the models,
keyed by machine, onnxruntime version and model file, so later starts skip the
benchmark. `--provider` overrides it and `--rebench` repeats it.

Word timings. The bundled Kokoro export reports no durations, so word positions are
estimated: the sentence's phonemes are split per word and the speech time is shared
out in proportion to each word's phoneme count, with extra weight for punctuation.
Pauses the voice actually made (quiet runs in the audio) are then matched to the
words that end in punctuation and used as fixed anchors, so the estimate is re-based
at every comma and full stop.
"""

from __future__ import annotations

import importlib.metadata
import json
import logging
import re
import time
from dataclasses import dataclass
from pathlib import Path

import numpy as np

from focal_voice import platform_opt

log = logging.getLogger(__name__)

SAMPLE_RATE = 24000  # Kokoro's fixed output rate
PKG_DIR = Path(__file__).resolve().parent
MODELS_DIR = PKG_DIR / "models"
MODEL_FILE = "kokoro-v1.0.onnx"
VOICES_FILE = "voices-v1.0.bin"
# The older prototypes download the same files; reuse them instead of fetching 350 MB again.
MODEL_SEARCH = [MODELS_DIR, PKG_DIR.parent / "natural_voice_mac" / "models", PKG_DIR.parent / "natural_voice" / "models"]
CHOICE_FILE = "provider-choice.json"

BENCH_WARM = "Warming up the voice."
BENCH_TIMED = [
    "The quick brown fox jumps over the lazy dog, then naps in the afternoon sun.",
    "Reading faster is mostly about removing the pauses between words, not about skipping them.",
    "Short line.",
]


def find_models(explicit: str | None) -> Path:
    if explicit:
        return Path(explicit)
    for d in MODEL_SEARCH:
        if (d / MODEL_FILE).is_file() and (d / VOICES_FILE).is_file():
            return d
    return MODELS_DIR


@dataclass
class Segment:
    audio: np.ndarray        # float32 mono at SAMPLE_RATE, includes the trailing gap
    starts: list[float]      # start time (s) of each input word; skipped words share the next start
    speech_s: float          # where speech ends (the gap follows)
    synth_ms: float

    @property
    def audio_s(self) -> float:
        return self.audio.size / SAMPLE_RATE


class Tts:
    def __init__(self, models_dir: Path, force_provider: str | None = None, threads: int | None = None,
                 rebench: bool = False, lang: str = "en-us") -> None:
        self.models_dir = Path(models_dir)
        self.cache_dir = MODELS_DIR  # our own folder, even when the models are borrowed
        self.force = force_provider
        self.rebench = rebench
        self.lang = lang
        self.machine = platform_opt.detect()
        self.threads = threads or platform_opt.cpu_threads(self.machine)
        self._kokoro = None
        self.provider = "unloaded"
        self.device = "unloaded"
        self.bench: dict[str, float] = {}   # provider -> realtime multiple measured
        self.load_s = 0.0
        self.accel_failures = 0             # synth errors on the accelerator (then retried on CPU)
        self._cpu_kokoro = None             # lazily created CPU twin for those retries
        self._voices_path: Path | None = None
        self._model_path: Path | None = None

    # ------------------------------------------------------------ loading
    def _check_files(self) -> tuple[Path, Path]:
        model, voices = self.models_dir / MODEL_FILE, self.models_dir / VOICES_FILE
        missing = [p for p in (model, voices) if not p.is_file()]
        if missing:
            raise FileNotFoundError(
                "Kokoro model files are missing:\n  " + "\n  ".join(str(p) for p in missing)
                + "\n\nRun: python -m focal_voice.download_models"
            )
        return model, voices

    def _session(self, cand: platform_opt.Candidate, model: Path):
        import onnxruntime as ort

        opts = ort.SessionOptions()
        opts.log_severity_level = 3
        opts.intra_op_num_threads = self.threads
        opts.inter_op_num_threads = 1
        opts.graph_optimization_level = ort.GraphOptimizationLevel.ORT_ENABLE_ALL
        if cand.sequential:
            opts.enable_mem_pattern = False
            opts.execution_mode = ort.ExecutionMode.ORT_SEQUENTIAL
        last: Exception | None = None
        for providers in [cand.providers, *cand.fallbacks]:
            try:
                sess = ort.InferenceSession(str(model), opts, providers=providers)
            except Exception as e:  # unknown provider option on this ORT build, driver issue…
                log.debug("provider %s rejected %r: %s", cand.name, providers[0], e)
                last = e
                continue
            if cand.name != "cpu" and sess.get_providers()[0] == "CPUExecutionProvider":
                last = RuntimeError(f"{cand.name} silently fell back to CPU")
                continue
            return sess
        raise last or RuntimeError(f"could not create a {cand.name} session")

    def _choice_key(self, model: Path) -> str:
        import onnxruntime as ort

        try:
            kv = importlib.metadata.version("kokoro-onnx")
        except importlib.metadata.PackageNotFoundError:
            kv = "?"
        return f"{self.machine.fingerprint}|ort {ort.__version__}|kokoro {kv}|{model.stat().st_size}|t{self.threads}"

    def _read_choice(self, key: str) -> dict | None:
        try:
            data = json.loads((self.cache_dir / CHOICE_FILE).read_text())
            return data if data.get("key") == key else None
        except (OSError, ValueError):
            return None

    def _write_choice(self, key: str, name: str) -> None:
        try:
            self.cache_dir.mkdir(parents=True, exist_ok=True)
            (self.cache_dir / CHOICE_FILE).write_text(json.dumps(
                {"key": key, "provider": name, "bench": self.bench, "at": time.strftime("%Y-%m-%d %H:%M")}, indent=1))
        except OSError as e:
            log.warning("could not cache provider choice: %s", e)

    def _benchmark(self, kokoro, voice: str) -> float:
        """Realtime multiple on sentences of lengths not seen in warm-up."""
        kokoro.create(BENCH_WARM, voice=voice, speed=1.0, lang=self.lang)
        audio_s = synth_s = 0.0
        for text in BENCH_TIMED:
            t0 = time.perf_counter()
            a, _ = kokoro.create(text, voice=voice, speed=1.0, lang=self.lang)
            synth_s += time.perf_counter() - t0
            audio_s += len(a) / SAMPLE_RATE
        return audio_s / max(synth_s, 1e-6)

    def load(self, voice: str) -> None:
        from kokoro_onnx import Kokoro

        model, voices = self._check_files()
        self._model_path, self._voices_path = model, voices
        # phonemizer warns on every espeak word-count mismatch; we handle those ourselves
        logging.getLogger("phonemizer").setLevel(logging.ERROR)
        t_all = time.perf_counter()
        cands = platform_opt.candidates(self.machine, self.force, self.cache_dir)
        key = self._choice_key(model)
        cached = None if (self.rebench or self.force) else self._read_choice(key)
        if cached:
            self.bench = cached.get("bench", {})
            preferred = [c for c in cands if c.name == cached["provider"]]
            cands = preferred + [c for c in cands if c.name != cached["provider"]]
            log.info("using cached provider choice: %s", cached["provider"])
            to_bench = 0
        else:
            to_bench = len(cands) if len(cands) > 1 else 0
            if to_bench:
                log.info("first run on this machine: timing %s to pick the fastest (one-off)",
                         ", ".join(c.name for c in cands))

        best = None  # (rtf, cand, kokoro)
        for i, cand in enumerate(cands):
            t0 = time.perf_counter()
            try:
                sess = self._session(cand, model)
                kok = Kokoro.from_session(sess, str(voices))
                if voice not in kok.get_voices():
                    raise SystemExit(f"unknown voice {voice!r}; choose from: {', '.join(sorted(kok.get_voices()))}")
            except SystemExit:
                raise
            except Exception as e:
                log.warning("%s unavailable: %s", cand.name, e)
                continue
            log.info("%s session ready in %.1fs", cand.name, time.perf_counter() - t0)
            if not to_bench:
                best = (0.0, cand, kok)
                break
            try:
                rtf = self._benchmark(kok, voice)
            except Exception as e:
                log.warning("%s failed the benchmark: %s", cand.name, e)
                continue
            self.bench[cand.name] = round(rtf, 1)
            log.info("  %s: %.1fx realtime", cand.name, rtf)
            if best is None or rtf > best[0]:
                best = (rtf, cand, kok)  # keep the winner; the loser is freed below
            del sess, kok
        if best is None:
            raise RuntimeError("no ONNX Runtime provider could run Kokoro")
        _, cand, self._kokoro = best
        self.provider = cand.name
        self.device = cand.device
        if to_bench:
            self._write_choice(key, cand.name)
        # Warm the chosen session on a couple of lengths so the first real sentence is quick.
        for text in ("Ready.", "The first sentence after loading should not have to wait."):
            self._kokoro.create(text, voice=voice, speed=1.0, lang=self.lang)
        self.load_s = time.perf_counter() - t_all
        log.info("TTS ready: Kokoro-82M on %s (%.1fs)", self.device, self.load_s)

    def voices(self) -> list[str]:
        return sorted(self._kokoro.get_voices()) if self._kokoro else []

    # ------------------------------------------------------------ synthesis
    def lang_for(self, voice: str) -> str:
        """Kokoro voice ids start with a language letter: a = American, b = British."""
        return "en-gb" if voice.startswith("b") else self.lang

    def synth_segment(self, words: list[str], voice: str, speed: float, gap_ms: float) -> Segment:
        """Speak `words` (already in spoken form; '' = silent) as one utterance."""
        if self._kokoro is None:
            raise RuntimeError("Tts.load() has not been called")
        t0 = time.perf_counter()
        idx = [k for k, w in enumerate(words) if w.strip()]
        spoken = [words[k].strip() for k in idx]
        gap = np.zeros(int(SAMPLE_RATE * max(0.0, gap_ms) / 1000), dtype=np.float32)
        if not spoken:
            return Segment(gap, [0.0] * len(words), 0.0, 0.0)

        tok = self._kokoro.tokenizer
        text = " ".join(spoken)
        lang = self.lang_for(voice)
        phonemes = tok.phonemize(text, lang)
        audio, sr = self._create(phonemes, voice, float(speed), lang)
        if sr != SAMPLE_RATE:
            raise RuntimeError(f"unexpected TTS sample rate {sr}")
        audio = np.ascontiguousarray(audio, dtype=np.float32)
        audio = _trim(audio)
        speech_s = audio.size / SAMPLE_RATE

        weights = self._word_weights(spoken, phonemes, lang)
        starts_spoken = _place_words(audio, weights, [_ends_clause(w) for w in spoken])

        # Spread back over all words: a silent word starts with the next spoken one.
        starts = [0.0] * len(words)
        nxt = speech_s
        si = len(spoken) - 1
        for k in range(len(words) - 1, -1, -1):
            if si >= 0 and idx[si] == k:
                nxt = starts_spoken[si]
                si -= 1
            starts[k] = nxt
        return Segment(np.concatenate([audio, gap]), starts, speech_s, (time.perf_counter() - t0) * 1000)

    def _create(self, phonemes: str, voice: str, speed: float, lang: str):
        """Synthesize, retrying on the CPU if the accelerator fails on this input.

        Some providers reject particular input lengths at run time (CoreML can't run
        Kokoro's iSTFT when a slice comes out empty). One bad sentence must not stop
        reading, so it is redone on a CPU session; after repeated failures the CPU
        session takes over for good."""
        if self.provider == "cpu" or self._cpu_kokoro is not None and self.accel_failures >= 3:
            kok = self._cpu_kokoro or self._kokoro
            return kok.create(phonemes, voice=voice, speed=speed, lang=lang, is_phonemes=True)
        try:
            return self._kokoro.create(phonemes, voice=voice, speed=speed, lang=lang, is_phonemes=True)
        except Exception as e:
            self.accel_failures += 1
            log.warning("%s failed on a sentence (%s); redoing it on the CPU", self.provider, str(e).splitlines()[0][:160])
            if self._cpu_kokoro is None:
                from kokoro_onnx import Kokoro

                cpu = platform_opt.Candidate("cpu", "CPU", ["CPUExecutionProvider"])
                self._cpu_kokoro = Kokoro.from_session(self._session(cpu, self._model_path), str(self._voices_path))
            if self.accel_failures >= 3:
                log.warning("switching to the CPU for the rest of this session")
                self.device = f"CPU ({self.threads} threads, {self.provider} failed)"
            return self._cpu_kokoro.create(phonemes, voice=voice, speed=speed, lang=lang, is_phonemes=True)

    def _word_weights(self, spoken: list[str], phonemes: str, lang: str) -> list[float]:
        pw = phonemes.split()
        if len(pw) != len(spoken):
            # espeak merged or split words (numbers, abbreviations): phonemize one by one.
            try:
                pw = [self._kokoro.tokenizer.phonemize(w, lang) or w for w in spoken]
            except Exception:
                pw = None
        if not pw:
            return [max(1.0, _syllables(w) * 2.6) for w in spoken]
        return [_phoneme_weight(p, last=(k == len(pw) - 1)) for k, p in enumerate(pw)]


# ---------------------------------------------------------------- timing helpers
_PUNCT_W = {",": 2.5, ";": 3.0, ":": 3.0, "—": 3.0, "–": 2.5, "…": 3.5, ".": 3.5, "!": 3.5, "?": 3.5}
_MARKS = re.compile(r"[ˈˌː\s]")


def _phoneme_weight(p: str, last: bool) -> float:
    core = [c for c in _MARKS.sub("", p) if c not in _PUNCT_W and c not in "\"'()“”‘’«»"]
    w = float(max(1, len(core)))
    if not last:
        w += sum(_PUNCT_W.get(c, 0.0) for c in p)
    return w


def _syllables(w: str) -> int:
    groups = re.findall(r"[aeiouy]+", w.lower())
    return max(1, len(groups)) + len(re.findall(r"\d", w))


_CLAUSE_END = re.compile(r"[,;:.!?…—–][\"'”’»)\]]*$")


def _ends_clause(w: str) -> bool:
    return bool(_CLAUSE_END.search(w))


def _trim(a: np.ndarray, thresh: float = 0.012, keep_ms: int = 25) -> np.ndarray:
    if a.size == 0:
        return a
    nz = np.flatnonzero(np.abs(a) > thresh)
    if nz.size == 0:
        return a[:0]
    keep = SAMPLE_RATE * keep_ms // 1000
    return a[max(0, nz[0] - keep): nz[-1] + keep]


def _quiet_runs(a: np.ndarray, frame_ms: int = 10, min_ms: int = 60) -> list[tuple[float, float]]:
    """(start_s, end_s) of quiet stretches inside the audio (pauses the voice made)."""
    f = SAMPLE_RATE * frame_ms // 1000
    n = a.size // f
    if n < 3:
        return []
    rms = np.sqrt(np.mean(a[: n * f].reshape(n, f) ** 2, axis=1))
    loud = float(np.percentile(rms, 90)) or 1.0
    quiet = rms < max(0.004, 0.08 * loud)
    runs = []
    k = 0
    while k < n:
        if quiet[k]:
            j = k
            while j < n and quiet[j]:
                j += 1
            if k > 0 and j < n and (j - k) * frame_ms >= min_ms:  # internal only
                runs.append((k * frame_ms / 1000, j * frame_ms / 1000))
            k = j
        else:
            k += 1
    return runs


def _place_words(audio: np.ndarray, weights: list[float], punct: list[bool]) -> list[float]:
    """Start time of each word: proportional to weight, anchored at real pauses."""
    n = len(weights)
    dur = audio.size / SAMPLE_RATE
    total = sum(weights) or 1.0
    cum = np.concatenate([[0.0], np.cumsum(weights)]) / total
    est = cum * dur  # est[k] = start of word k (k = n -> end)

    anchors = {0: 0.0, n: dur}
    runs = _quiet_runs(audio)
    used: set[int] = set()
    reach = max(0.25, 0.15 * dur)
    for k in range(n - 1):
        if not punct[k] or not runs:
            continue
        b = est[k + 1]
        best = min((r for r in enumerate(runs) if r[0] not in used),
                   key=lambda r: abs((r[1][0] + r[1][1]) / 2 - b), default=None)
        if best is None:
            continue
        ri, (rs, re_) = best
        if abs((rs + re_) / 2 - b) <= reach:
            anchors[k + 1] = re_  # next word starts when the pause ends
            used.add(ri)

    # Anchors must increase; drop any that cross (a mis-match).
    keys = sorted(anchors)
    clean = {0: 0.0}
    for k in keys[1:]:
        if anchors[k] > clean[max(clean)] or k == n:
            clean[k] = max(anchors[k], clean[max(clean)])
    keys = sorted(clean)

    starts = [0.0] * n
    for a, b in zip(keys, keys[1:]):
        ta, tb = clean[a], clean[b]
        wsum = sum(weights[a:b]) or 1.0
        t = ta
        for k in range(a, b):
            starts[k] = t
            t += (tb - ta) * weights[k] / wsum
    return starts
