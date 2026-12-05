"""Kokoro-82M on ONNX Runtime with CoreML (Apple Silicon).

Stateless with respect to voice/speed: both are passed per call, so concurrent
settings never mutate shared config.
"""

from __future__ import annotations

import logging
import time
from pathlib import Path

import numpy as np

from natural_voice_mac import runtime

log = logging.getLogger(__name__)

SAMPLE_RATE = 24000  # Kokoro's fixed output rate
MODELS_DIR = Path(__file__).resolve().parent / "models"
MODEL_FILE = "kokoro-v1.0.onnx"
VOICES_FILE = "voices-v1.0.bin"


class Tts:
    def __init__(
        self,
        models_dir: Path | str = MODELS_DIR,
        prefer_gpu: bool = True,
        cpu_threads: int = 4,
        lang: str = "en-us",
    ) -> None:
        self.models_dir = Path(models_dir)
        self.prefer_gpu = prefer_gpu
        self.cpu_threads = cpu_threads
        self.lang = lang
        self._kokoro = None
        self.device = "unloaded"

    def load(self) -> None:
        from kokoro_onnx import Kokoro

        model, voices = self.models_dir / MODEL_FILE, self.models_dir / VOICES_FILE
        missing = [p for p in (model, voices) if not p.is_file()]
        if missing:
            raise FileNotFoundError(
                "Kokoro model files are missing:\n  "
                + "\n  ".join(str(p) for p in missing)
                + "\n\nRun: python -m natural_voice_mac.download_models"
            )

        providers = runtime.resolve_providers(self.prefer_gpu)
        import onnxruntime as ort

        opts = ort.SessionOptions()
        opts.log_severity_level = 3
        # CPU thread config — applies to ops that fall back from CoreML.
        opts.intra_op_num_threads = self.cpu_threads
        opts.inter_op_num_threads = 1
        opts.graph_optimization_level = ort.GraphOptimizationLevel.ORT_ENABLE_ALL

        t0 = time.perf_counter()
        session = ort.InferenceSession(str(model), opts, providers=providers)
        self._kokoro = Kokoro.from_session(session, str(voices))

        # Identify active provider for display.
        active = session.get_providers()[0]
        if active.startswith("CoreML"):
            self.device = "CoreML"
        elif active.startswith("CUDA"):
            self.device = "GPU"
        else:
            self.device = "CPU"
        log.info("TTS ready: Kokoro-82M on %s (%.1fs)", self.device, time.perf_counter() - t0)

    def voices(self) -> list[str]:
        return sorted(self._kokoro.get_voices()) if self._kokoro else []

    def synthesize_sync(self, text: str, voice: str, speed: float = 1.0) -> np.ndarray:
        if self._kokoro is None:
            raise RuntimeError("Tts.load() has not been called")
        text = text.strip()
        if not text:
            return np.zeros(0, dtype=np.float32)
        audio, sr = self._kokoro.create(text, voice=voice, speed=speed, lang=self.lang)
        if sr != SAMPLE_RATE:
            raise RuntimeError(f"unexpected TTS sample rate {sr}")
        return np.ascontiguousarray(audio, dtype=np.float32)
