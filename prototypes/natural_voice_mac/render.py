"""Synthesize a chunk of sentences into one WAV with exact per-sentence timings."""

from __future__ import annotations

import io
import time
import wave
from dataclasses import dataclass

import numpy as np

from natural_voice_mac.text import Sentence
from natural_voice_mac.tts import SAMPLE_RATE, Tts


@dataclass
class Rendered:
    wav: bytes
    timings: list[tuple[float, float]]  # (start_s, end_s) per sentence, media time
    synth_ms: float
    audio_s: float


def trim_silence(a: np.ndarray, thresh: float = 0.012, keep_ms: int = 25) -> np.ndarray:
    if a.size == 0:
        return a
    idx = np.flatnonzero(np.abs(a) > thresh)
    if idx.size == 0:
        return a[:0]
    keep = SAMPLE_RATE * keep_ms // 1000
    return a[max(0, idx[0] - keep): idx[-1] + keep]


def to_wav(a: np.ndarray) -> bytes:
    pcm = (np.clip(a, -1.0, 1.0) * 32767).astype("<i2")
    buf = io.BytesIO()
    with wave.open(buf, "wb") as w:
        w.setnchannels(1)
        w.setsampwidth(2)
        w.setframerate(SAMPLE_RATE)
        w.writeframes(pcm.tobytes())
    return buf.getvalue()


def render_chunk(
    tts: Tts, sentences: list[Sentence], voice: str, speed: float, pause_ms: int
) -> Rendered:
    t0 = time.perf_counter()
    parts: list[np.ndarray] = []
    timings: list[tuple[float, float]] = []
    pos = 0
    for s in sentences:
        a = trim_silence(tts.synthesize_sync(s.text, voice, speed))
        gap_ms = pause_ms * (2.2 if s.para_end else 1.0)
        gap = np.zeros(int(SAMPLE_RATE * gap_ms / 1000), dtype=np.float32)
        timings.append((pos / SAMPLE_RATE, (pos + a.size) / SAMPLE_RATE))
        parts.extend([a, gap])
        pos += a.size + gap.size
    audio = np.concatenate(parts) if parts else np.zeros(0, dtype=np.float32)
    return Rendered(
        wav=to_wav(audio),
        timings=timings,
        synth_ms=(time.perf_counter() - t0) * 1000,
        audio_s=audio.size / SAMPLE_RATE,
    )
