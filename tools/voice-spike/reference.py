"""Reference run of the prototype voice engine (focal_voice) for the browser spike.

For each test sentence it records what the native engine does: the phonemes it
speaks, the token ids fed to the model, the per-token frame durations the timed model
returns, the word start times, the audio length and the synthesis time. The browser
spike then runs the same tokens through onnxruntime-web and compares.

Run from the repo root with the interpreter that runs focal_voice:
    python3 tools/voice-spike/reference.py
Outputs tools/voice-spike/public/ref/: reference.json and <voice>.f32 style tables.
"""
from __future__ import annotations

import json
import platform
import sys
import time
from pathlib import Path

import numpy as np

ROOT = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(ROOT / "prototypes"))

from focal_voice import tts as tts_mod  # noqa: E402

OUT = Path(__file__).resolve().parent / "public" / "ref"
VOICES = ["af_heart", "am_eric"]
SPEEDS = [1.0, 1.3]

SENTENCES = [
    "Short line.",
    "The quick brown fox jumps over the lazy dog.",
    "Reading faster is mostly about removing the pauses between words, not about skipping them.",
    "When you read a printed page, your eyes do not glide smoothly across the lines; they jump, pause for a fraction of a second, and then leap again.",
    "In 1990, Dr. Smith paid $3.50 for 12 apples at 4:30 p.m. on Main St., i.e. a bargain.",
    "It was the best of times, it was the worst of times, it was the age of wisdom, it was the age of foolishness, it was the epoch of belief, it was the epoch of incredulity, it was the season of Light, it was the season of Darkness.",
    "Those jumps and searches cost time, and they cost attention, because every saccade is a small decision about where to look next, and every return sweep is a chance to lose your place and reread a line you already finished.",
    "Comprehension at speed depends on the listener having time to process what was said: pauses between clauses give the mind room to integrate meaning, which is why removing them entirely makes fast speech harder, not easier, to follow.",
]


def main() -> None:
    OUT.mkdir(parents=True, exist_ok=True)
    t = tts_mod.Tts(tts_mod.find_models(None))
    t.load(VOICES[0])
    kok = t._kokoro
    vocab = kok.tokenizer.vocab

    # record each forward pass made by _synth_exact
    calls: list[dict] = []
    real_run = t._run

    def spy(k, phon, voice, speed):
        t0 = time.perf_counter()
        audio, dur = real_run(k, phon, voice, speed)
        calls.append({"phon": phon, "ms": (time.perf_counter() - t0) * 1000, "samples": int(audio.size), "dur": [int(x) for x in np.rint(dur)]})
        return audio, dur

    t._run = spy  # type: ignore[method-assign]

    cases = []
    for voice in VOICES:
        for speed in SPEEDS:
            for text in SENTENCES:
                words = text.split()
                spoken = [w for w in words]
                # warm the per-word phoneme cache so timing measures synthesis, as in reading
                for w in spoken:
                    t._phonemes_of(w, t.lang_for(voice))
                calls.clear()
                t0 = time.perf_counter()
                seg = t.synth_segment(spoken, voice, speed, gap_ms=0)
                total_ms = (time.perf_counter() - t0) * 1000
                per_word = [t._known(t._phonemes_of(w, t.lang_for(voice))) for w in spoken]
                cases.append({
                    "voice": voice, "speed": speed, "text": text, "words": words,
                    "per_word_phonemes": per_word,
                    "sentence_phonemes": t._known(kok.tokenizer.phonemize(" ".join(spoken), t.lang_for(voice))),
                    "passes": [{**c, "tokens": [vocab[ch] for ch in c["phon"]]} for c in calls],
                    "starts": [round(x, 4) for x in seg.starts],
                    "speech_s": round(seg.speech_s, 4),
                    "synth_ms": round(total_ms, 1),
                    "model_ms": round(sum(c["ms"] for c in calls), 1),
                })
                print(f"{voice} x{speed} {len(words):3d} words: {seg.speech_s:5.2f}s audio in {total_ms:6.0f} ms "
                      f"({seg.speech_s * 1000 / total_ms:4.1f}x realtime)")

    for voice in VOICES:
        np.asarray(kok.voices[voice], dtype=np.float32).tofile(OUT / f"{voice}.f32")

    import onnxruntime as ort
    meta = {
        "machine": f"{platform.platform()} {platform.processor()}",
        "provider": t.provider, "device": t.device, "threads": t.threads, "ort": ort.__version__,
        "frame_samples": 600, "sample_rate": 24000, "onset_lead_s": tts_mod.ONSET_LEAD_S,
        "vocab": vocab,
    }
    (OUT / "reference.json").write_text(json.dumps({"meta": meta, "cases": cases}, ensure_ascii=False))
    print(f"wrote {OUT / 'reference.json'} ({len(cases)} cases) on {t.device}")


if __name__ == "__main__":
    main()
