"""Golden outputs of focal_voice's Tts.synth_segment with a fake model and fake espeak.

Checks the TS port (packages/voice/src/kokoro/core.ts): long-run splitting, sentence
vs per-word phonemes, trimming, the onset lead and silent words. The fakes are simple
enough to reproduce exactly in the test:

    python3 packages/voice/test/make_core_golden.py
"""
import json
import sys
from pathlib import Path

import numpy as np

ROOT = Path(__file__).resolve().parents[3]
sys.path.insert(0, str(ROOT / "prototypes"))
import kokoro_onnx.tokenizer as tk  # noqa: E402
from phonemizer.backend.espeak.wrapper import EspeakWrapper  # noqa: E402
from focal_voice import tts as tts_mod  # noqa: E402


def fake_espeak(self, text, tie=False):
    return " ".join(("ˈ" if k == 0 else "") + "_".join(w.lower()) + "_" for k, w in enumerate(text.split()))


EspeakWrapper.text_to_phonemes = fake_espeak


def fake_run(kok, phon, voice, speed):
    """Frames per token from the character; audio silent in the pads, 0.3 elsewhere."""
    dur = [3.0] + [max(1.0, round((2 + ord(c) % 4) / speed)) for c in phon] + [3.0]
    n = int(sum(dur)) * 600
    audio = np.full(n, 0.3, dtype=np.float32)
    audio[: int(dur[0]) * 600] = 0
    audio[n - int(dur[-1]) * 600:] = 0
    return audio, np.array(dur)


class FakeKokoro:
    def __init__(self):
        self.tokenizer = tk.Tokenizer()


t = tts_mod.Tts.__new__(tts_mod.Tts)
t._kokoro = FakeKokoro()
t.timed = True
t._ph_cache = {}
t.lang = "en-us"
t.provider = "cpu"
t._cpu_kokoro = None
t.accel_failures = 0
t._run = fake_run

CASES = [
    (["Short", "line."], 1.0, 0),
    (["The", "quick", "brown", "fox", "jumps", "over", "the", "lazy", "dog."], 1.3, 200),
    (["", "Hello,", "", "world!", ""], 1.0, 120),
    (["(see", "page", "four)"], 0.8, 0),
    (["“Yes”", "or", "“no”"], 1.5, 450),
    (["123", "abc", "—", "x"], 1.0, 0),
    (["", ""], 1.0, 300),
    ([("word" + "abcdefghij"[k % 10]) for k in range(130)], 1.2, 50),
]
out = []
for words, speed, gap in CASES:
    seg = t.synth_segment(words, "af_heart", speed, gap)
    out.append({"words": words, "speed": speed, "gap": gap, "starts": [round(x, 6) for x in seg.starts],
                "speech_s": round(seg.speech_s, 6), "samples": int(seg.audio.size)})
path = Path(__file__).parent / "fixtures" / "core-golden.json"
path.write_text(json.dumps(out, ensure_ascii=False, indent=0))
print(f"wrote {len(out)} cases to {path}")
