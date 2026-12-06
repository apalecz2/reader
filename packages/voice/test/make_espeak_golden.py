"""Golden Kokoro phonemes from the Python prototype's pipeline (kokoro_onnx tokenizer,
real espeak-ng), for checking the browser espeak build end to end:

    python3 packages/voice/test/make_espeak_golden.py
"""
import json
import re
from pathlib import Path

import kokoro_onnx.tokenizer as tk

ROOT = Path(__file__).resolve().parents[3]
text = (ROOT / "prototypes" / "README.md").read_text() + (ROOT / "prototypes" / "focal_voice" / "README.md").read_text()
text = re.sub(r"`[^`]*`|\([^)]*://[^)]*\)|[#*|]", " ", text)
words = sorted({w for w in text.split() if re.search(r"[A-Za-z0-9]", w) and len(w) < 30})[:600]
sents = [s.strip() for s in re.split(r"(?<=[.!?])\s+", " ".join(text.split())) if 20 < len(s) < 300][:60]
sents += ["In 1990, Dr. Smith paid $3.50 for 12 apples at 4:30 p.m. on Main St., i.e. a bargain.",
          '"Hello," she said (quietly) — and left…', "It’s the 21st of March; don't panic!"]
tok = tk.Tokenizer()
cases = [{"text": t, "lang": lang, "out": tok.phonemize(t, lang)} for lang in ("en-us", "en-gb") for t in words + sents]
(Path(__file__).parent / "fixtures" / "espeak-golden.json").write_text(json.dumps(cases, ensure_ascii=False, indent=0))
print(len(cases), "cases")
