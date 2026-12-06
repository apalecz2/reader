"""Score providers against hand-labelled books.

    python -m skip_marker.eval                                   # rules only, every fixture
    python -m skip_marker.eval --provider claude-cli-haiku --provider gemini-flash-lite --review claude-cli-haiku

A fixture is eval/fixtures/<name>.blocks.json (Export → Blocks in the UI) plus <name>.gold.json:
{"marks": [{"w0", "w1", "category"}], "ignore": [{"w0", "w1"}]} (ignore = judgement calls, not scored). The easiest way to make gold labels: review a book fully
in the UI, export the skip map, and run `python -m skip_marker.eval.gold book.skipmap.json`.

Scores are per word: recall = gold skip words that were marked, precision = marked words that
are gold skip words. Per category, recall uses the gold category and precision the proposed one.
"""

from __future__ import annotations

import argparse
import json
import sys
import time
from collections import defaultdict
from pathlib import Path

from .. import config
from ..ai.base import RunContext
from ..ai.doc import Doc
from ..ai.prompts import CATEGORIES
from ..process import run_pipeline

FIXTURES = Path(__file__).resolve().parent / "fixtures"


def words_of(marks) -> dict[int, str]:
    out: dict[int, str] = {}
    for m in marks:
        for w in range(m["w0"], m["w1"]):
            out.setdefault(w, m["category"])
    return out


def score(pred: list[dict], gold: list[dict], ignore: list[dict] | None = None) -> dict:
    p, g = words_of(pred), words_of(gold)
    for r in ignore or []:  # judgement calls: neither rewarded nor penalised
        for w in range(r["w0"], r["w1"]):
            p.pop(w, None)
            g.pop(w, None)
    tp = len(p.keys() & g.keys())
    res = {"precision": tp / len(p) if p else 1.0, "recall": tp / len(g) if g else 1.0,
           "marked": len(p), "gold": len(g), "cats": {}}
    gold_by = defaultdict(set)
    pred_by = defaultdict(set)
    for w, c in g.items():
        gold_by[c].add(w)
    for w, c in p.items():
        pred_by[c].add(w)
    for c in sorted(set(gold_by) | set(pred_by)):
        gw, pw = gold_by[c], pred_by[c]
        res["cats"][c] = {"recall": len(gw & p.keys()) / len(gw) if gw else None,
                          "precision": len(pw & g.keys()) / len(pw) if pw else None,
                          "gold": len(gw), "marked": len(pw)}
    return res


def fmt(x) -> str:
    return "  –  " if x is None else f"{x * 100:4.0f}%"


def main() -> None:
    config.load_env()
    ap = argparse.ArgumentParser(prog="skip_marker.eval", description=__doc__,
                                 formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("--provider", action="append", default=[], help="profile to test (repeatable)")
    ap.add_argument("--review", help="reviewer profile; disputed marks count as not marked")
    ap.add_argument("--votes", type=int, default=1)
    ap.add_argument("--fixture", action="append", help="fixture name (default: all)")
    ap.add_argument("--no-rules", action="store_true", help="AI only, to see what the model finds by itself")
    ap.add_argument("--fixtures", help="fixture directory (default: eval/fixtures)")
    ap.add_argument("--categories", help="comma list; overrides the fixture's prefs")
    ap.add_argument("--instructions", help="free text; overrides the fixture's prefs ('' for none)")
    ap.add_argument("--json", help="write full results here")
    a = ap.parse_args()

    fixtures = Path(a.fixtures) if a.fixtures else FIXTURES
    names = a.fixture or sorted(p.name[:-len(".blocks.json")] for p in fixtures.glob("*.blocks.json"))
    runs = [None] + a.provider if not a.no_rules else a.provider
    results = []
    for name in names:
        doc = Doc.load(fixtures / f"{name}.blocks.json")
        gold_file = json.loads((fixtures / f"{name}.gold.json").read_text())
        gold, ignore = gold_file["marks"], gold_file.get("ignore", [])
        cats = sorted({g["category"] for g in gold})
        prefs = dict(gold_file.get("prefs") or {"categories": cats})
        if a.categories is not None:
            prefs["categories"] = a.categories.split(",")
        if a.instructions is not None:
            prefs["instructions"] = a.instructions
        print(f"\n{name}: {len(doc.blocks)} blocks, {doc.n_words} words, {len(gold)} gold marks ({', '.join(cats)})")
        for prov in runs:
            label = (prov or "rules only") + (f" + review {a.review}" if a.review and prov else "")
            ctx = RunContext(on_event=lambda e: e["type"] == "log" and print(f"    · {e['msg']}", file=sys.stderr))
            t = time.time()
            try:
                props = run_pipeline(doc, prefs, ctx, provider=prov, reviewer=a.review if prov else None,
                                     votes=a.votes, use_rules=not a.no_rules)
            except Exception as e:  # keep going with the other providers
                print(f"  {label}: FAILED: {e}")
                continue
            secs = time.time() - t
            pred = [{"w0": p.w0, "w1": p.w1, "category": p.category} for p in props
                    if p.say is None and not (p.review and p.review.get("verdict") == "disagree")]
            rewords = sum(1 for p in props if p.say is not None)
            s = score(pred, gold, ignore)
            disputed = sum(1 for p in props if p.review and p.review.get("verdict") == "disagree")
            print(f"  {label:<38} precision {fmt(s['precision'])}  recall {fmt(s['recall'])}  "
                  f"{len(props) - rewords} skips, {rewords} rewordings{f' ({disputed} disputed)' if disputed else ''}  {secs:5.1f}s  "
                  f"{ctx.usage['calls']} calls  ~${ctx.usage['cost_usd']:.4f}")
            for c, v in s["cats"].items():
                print(f"      {CATEGORIES.get(c, (c,))[0]:<30} recall {fmt(v['recall'])}  precision {fmt(v['precision'])}")
            results.append({"fixture": name, "provider": prov, "review": a.review, "seconds": secs,
                            "usage": ctx.usage, "score": s})
    if a.json:
        Path(a.json).write_text(json.dumps(results, indent=1))


if __name__ == "__main__":
    main()
