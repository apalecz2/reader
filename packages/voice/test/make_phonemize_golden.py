"""Golden outputs of kokoro_onnx's phonemize pipeline with espeak replaced by a fake.

The fake is deterministic and context-sensitive (the first word of each utterance gets
a stress mark), so the TS port of phonemizer's punctuation handling, including chunks
phonemized in context, can be checked without espeak itself:

    python3 packages/voice/test/make_phonemize_golden.py
"""
import json
from pathlib import Path

import kokoro_onnx.tokenizer as tk
from phonemizer.backend.espeak.wrapper import EspeakWrapper


def fake(self, text, tie=False):
    words = text.split()
    return " ".join(("ˈ" if k == 0 else "") + "_".join(w.lower()) + "_" for k, w in enumerate(words))


EspeakWrapper.text_to_phonemes = fake

TEXTS = [
    "Short line.", "The quick brown fox jumps over the lazy dog.",
    "In 1990, Dr. Smith paid $3.50 for 12 apples at 4:30 p.m. on Main St., i.e. a bargain.",
    '"Hello," she said.', "(see page four)", "Wait—what?!", "…and then", "“Yes” or “no”",
    'He said "go (now) quickly" and left.', "19,99 euro", "a,b c.d", "1,000,000 people",
    "  spaced   out  ", "e.g. this", "U.S.A.", "end.", "«bonjour» mon ami", "[note] text {x}",
    "one; two: three! four? five", "¿Qué? ¡Sí!", "it's John's", "no punctuation here",
    '"', "...", "word", "them.", "When", '"quoted"', "(a) (b)", "x — y", "3.14159 and .5 and 5.",
]
tok = tk.Tokenizer()
out = []
for lang in ("en-us", "en-gb"):
    for t in TEXTS:
        out.append({"text": t, "lang": lang, "out": tok.phonemize(t, lang)})
vocab = sorted(tok.vocab)
path = Path(__file__).parent / "fixtures" / "phonemize-golden.json"
path.write_text(json.dumps({"vocab": vocab, "cases": out}, ensure_ascii=False, indent=0))
print(f"wrote {len(out)} cases to {path}")
