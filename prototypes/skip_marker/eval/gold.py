"""Turn a fully reviewed skip map into gold labels for an eval fixture.

    python -m skip_marker.eval.gold book.skipmap.json book.blocks.json --name mybook

Accepted (and manual) marks become the gold set; rejected marks are dropped.
"""

from __future__ import annotations

import argparse
import json
import shutil
from pathlib import Path

FIXTURES = Path(__file__).resolve().parent / "fixtures"


def main() -> None:
    ap = argparse.ArgumentParser(prog="skip_marker.eval.gold")
    ap.add_argument("skipmap")
    ap.add_argument("blocks")
    ap.add_argument("--name", required=True)
    a = ap.parse_args()
    sm = json.loads(Path(a.skipmap).read_text())
    blocks = json.loads(Path(a.blocks).read_text())
    if sm.get("docFingerprint") != blocks.get("fingerprint"):
        raise SystemExit("the skip map and blocks come from different files")
    if any(m["status"] == "pending" for m in sm["marks"]):
        print("warning: some marks are still pending; they are left out of the gold set")
    gold = [{"w0": m["w0"], "w1": m["w1"], "category": m["category"]} for m in sm["marks"] if m["status"] == "accepted"]
    FIXTURES.mkdir(exist_ok=True)
    shutil.copy(a.blocks, FIXTURES / f"{a.name}.blocks.json")
    (FIXTURES / f"{a.name}.gold.json").write_text(json.dumps({"fingerprint": blocks["fingerprint"],
                                                              "prefs": sm.get("prefs"), "marks": gold}, indent=1))
    print(f"{len(gold)} gold marks → {FIXTURES / a.name}.*")


if __name__ == "__main__":
    main()
