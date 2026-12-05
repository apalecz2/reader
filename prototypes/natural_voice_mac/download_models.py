"""Fetch the Kokoro model files (~350 MB) into natural_voice_mac/models. Standard library only.

    python -m natural_voice_mac.download_models [--force]
"""

from __future__ import annotations

import argparse
import sys
import urllib.request

from natural_voice_mac.tts import MODELS_DIR

RELEASE = "https://github.com/thewh1teagle/kokoro-onnx/releases/download/model-files-v1.0"
FILES = ["kokoro-v1.0.onnx", "voices-v1.0.bin"]


def main() -> None:
    ap = argparse.ArgumentParser(prog="natural_voice_mac.download_models")
    ap.add_argument("--force", action="store_true")
    args = ap.parse_args()
    MODELS_DIR.mkdir(parents=True, exist_ok=True)
    for name in FILES:
        dest = MODELS_DIR / name
        if dest.is_file() and dest.stat().st_size > 0 and not args.force:
            print(f"have {name} ({dest.stat().st_size / 1e6:.0f} MB)")
            continue
        tmp = dest.with_suffix(dest.suffix + ".part")

        def hook(blocks: int, bsize: int, total: int, _n=name) -> None:
            done = blocks * bsize
            pct = f"{min(100, done * 100 // total)}%" if total > 0 else f"{done / 1e6:.0f} MB"
            sys.stdout.write(f"\r{_n}: {pct}   ")
            sys.stdout.flush()

        urllib.request.urlretrieve(f"{RELEASE}/{name}", tmp, hook)
        tmp.replace(dest)
        print(f"\rdownloaded {name} ({dest.stat().st_size / 1e6:.0f} MB)")


if __name__ == "__main__":
    main()
