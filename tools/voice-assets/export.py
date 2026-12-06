"""Export the files the browser voice engine (kokoro-web) downloads.

    python3 tools/voice-assets/export.py [--out DIR]

Writes into tools/voice-assets/out/ (gitignored) by default:
  kokoro-timed-fp32.onnx   the Kokoro model with the duration output (word timings);
                           made with focal_voice.timed_model if it doesn't exist yet
  voices/voices.json       {"voices": [...], "default": "af_heart"}
  voices/<id>.f32          each English voice's style table (510 x 256 float32)

The web app serves this folder at /models/ in development (vite.config.ts). In
production, host it anywhere and point VITE_VOICE_MODELS_URL at it. Only the fp32 model
is exported: the voice spike found the int8 variants break word timing.
"""
from __future__ import annotations

import argparse
import json
import shutil
import sys
from pathlib import Path

import numpy as np

ROOT = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(ROOT / "prototypes"))

from focal_voice import timed_model, tts  # noqa: E402

ENGLISH = ("af_", "am_", "bf_", "bm_")


def main() -> None:
    ap = argparse.ArgumentParser()
    ap.add_argument("--out", default=str(Path(__file__).resolve().parent / "out"))
    ap.add_argument("--copy", action="store_true", help="copy the model instead of linking it")
    args = ap.parse_args()
    out = Path(args.out)
    (out / "voices").mkdir(parents=True, exist_ok=True)

    models = tts.find_models(None)
    base = models / tts.MODEL_FILE
    voices_file = models / tts.VOICES_FILE
    if not base.is_file() or not voices_file.is_file():
        sys.exit(f"Kokoro files not found in {models}. Run: python3 -m focal_voice.download_models (from prototypes/)")

    timed = timed_model.ensure(base, tts.MODELS_DIR)
    if timed is None:
        sys.exit("could not make the timed model (see the log above)")
    dst = out / "kokoro-timed-fp32.onnx"
    if dst.is_symlink() or dst.exists():
        dst.unlink()
    if args.copy:
        shutil.copyfile(timed, dst)
    else:
        dst.symlink_to(timed.resolve())

    table = np.load(voices_file)
    ids = sorted(k for k in table.files if k.startswith(ENGLISH))
    for vid in ids:
        np.asarray(table[vid], dtype=np.float32).reshape(510, 256).tofile(out / "voices" / f"{vid}.f32")
    (out / "voices" / "voices.json").write_text(json.dumps({"voices": ids, "default": "af_heart"}))
    print(f"exported model + {len(ids)} voices to {out}")


if __name__ == "__main__":
    main()
