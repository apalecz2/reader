"""The processing pipeline, and a command line for running it without the UI.

    python -m skip_marker.process book.blocks.json --provider claude-cli --review claude-cli-haiku
    python -m skip_marker.process book.blocks.json --rules-only -o book.skipmap.json

Pipeline: rules → AI processor (told about rule marks) → merge → optional reviewer.
"""

from __future__ import annotations

import argparse
import json
import sys
import time

from . import config
from .ai import rules
from .ai.base import RunContext
from .ai.doc import Doc, Proposal
from .ai.processors import Reviewer
from .ai.prompts import CATEGORIES, DEFAULT_INSTRUCTIONS, DEFAULT_ON
from .ai.validate import merge


def known_from_client(doc: Doc, marks: list[dict]) -> list[Proposal]:
    out = []
    for m in marks or []:
        try:
            out.append(Proposal(int(m["w0"]), int(m["w1"]), m.get("category", "other"), m.get("reason", ""),
                                m.get("source", "earlier")))
        except (KeyError, TypeError, ValueError):
            continue
    return out


def run_pipeline(doc: Doc, prefs: dict, ctx: RunContext, provider: str | None = None,
                 reviewer: str | None = None, votes: int = 1, use_rules: bool = True,
                 known: list[Proposal] | None = None, review_rules: bool = False) -> list[Proposal]:
    known = list(known or [])
    out: list[Proposal] = []
    started = time.time()
    if use_rules:
        found = rules.run(doc, prefs)
        ctx.log(f"rules: {len(found)} marks")
        ctx.emit("proposals", marks=[p.to_json(doc) for p in found])
        out += found
    if provider:
        prof = config.profiles()[provider]
        proc = config.build_processor(prof, votes)
        ctx.log(f"AI: {provider} ({prof.get('type')}, {prof.get('model')}, strategy {prof.get('strategy', 'json')})"
                + (f", {votes} votes" if votes > 1 else ""))
        out += proc.propose(doc, prefs, ctx, merge(known + out))
    out = merge(out)
    if reviewer:
        rprof = config.profiles()[reviewer]
        ctx.log(f"reviewing with {reviewer}")
        Reviewer(config.build_model(rprof), include_rules=review_rules).review(doc, prefs, out, ctx)
    ctx.log(f"finished in {time.time() - started:.1f}s, {len(out)} marks")
    return out


def main() -> None:
    config.load_env()
    ap = argparse.ArgumentParser(prog="skip_marker.process", description=__doc__,
                                 formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("blocks", help="blocks JSON exported from the UI (Export → Blocks)")
    ap.add_argument("--provider", help="profile name from providers.json")
    ap.add_argument("--review", help="profile name for the reviewer")
    ap.add_argument("--review-rules", action="store_true", help="also review rule marks")
    ap.add_argument("--votes", type=int, default=1)
    ap.add_argument("--rules-only", action="store_true")
    ap.add_argument("--no-rules", action="store_true")
    ap.add_argument("--categories", default=",".join(DEFAULT_ON), help=f"any of: {','.join(CATEGORIES)}")
    ap.add_argument("--instructions", default=DEFAULT_INSTRUCTIONS, help="free-text: what else to skip")
    ap.add_argument("-o", "--out", help="write proposals JSON here (default: stdout)")
    ap.add_argument("--quiet", action="store_true")
    a = ap.parse_args()

    doc = Doc.load(a.blocks)
    prefs = {"categories": a.categories.split(","), "instructions": a.instructions}

    def show(e):
        if not a.quiet and e["type"] in ("log", "progress"):
            print(f"[{e['type']}] {e.get('msg', '')}", file=sys.stderr)

    ctx = RunContext(on_event=show)
    props = run_pipeline(doc, prefs, ctx, provider=None if a.rules_only else a.provider, reviewer=a.review,
                         votes=a.votes, use_rules=not a.no_rules, review_rules=a.review_rules)
    result = {"fingerprint": doc.fingerprint, "prefs": prefs, "usage": ctx.usage,
              "marks": [p.to_json(doc) for p in props]}
    text = json.dumps(result, indent=1, ensure_ascii=False)
    if a.out:
        open(a.out, "w").write(text)
        print(f"{len(props)} marks → {a.out}", file=sys.stderr)
    else:
        print(text)


if __name__ == "__main__":
    main()
