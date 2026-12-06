"""Golden outputs from the Python prototype (prototypes/skip_marker) for the TS port.

    python3 packages/ai/test/make_golden.py     (from the repo root)

Writes packages/ai/test/fixtures/golden.json: rules, prompts, rendering, windows,
validation results and errors, merge, check_say, ids and scores, all computed by the
prototype on its own fixtures.
"""

from __future__ import annotations

import json
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parents[3]
sys.path.insert(0, str(ROOT / "prototypes"))

from skip_marker.ai import prompts, rules, spoken  # noqa: E402
from skip_marker.ai.doc import Doc, Proposal  # noqa: E402
from skip_marker.ai.processors import Reviewer, covered_blocks, windows  # noqa: E402
from skip_marker.ai.validate import Invalid, merge, resolve  # noqa: E402
from skip_marker.eval.__main__ import score  # noqa: E402

FIX = ROOT / "prototypes/skip_marker/eval/fixtures"
synthetic = json.loads((FIX / "synthetic.blocks.json").read_text())
gold = json.loads((FIX / "synthetic.gold.json").read_text())

TEXT = [
    ("h", "BOOK IV"),
    ("h", "IV 13 To those who lightly share personal information"),
    ("p", "As Arrian notes (c. AD 86-160), the lectures were transcribed, i.e. taken down live, and compare I 29, 18."),
    ("p", "He blames the gods∗ for his ailments, and that is the end.12 Then the next sentence begins."),
    ("p", "See p. 45 and fig. 3; also the year 1990s and Ps.23 stay as they are."),
    ("p", "Zeno (c.334–c.262) wrote, see III.11 and c.300 too. Visit www.example.com or mail a.b@example.org §§ 4 & 5"),
    ("p", "Page 12"),
    ("p", "xiv"),
]


def spoken_doc() -> dict:
    blocks, w = [], 0
    for i, (kind, text) in enumerate(TEXT, 1):
        n = len(text.split(" "))
        blocks.append({"id": i, "w0": w, "w1": w + n, "text": text, "kind": kind, "page": 1})
        w += n
    return {"kind": "html", "title": "The Discourses", "fingerprint": "f", "nWords": w, "pages": 1, "blocks": blocks}


ALL = list(prompts.CATEGORIES)
PREFS = [
    {"categories": prompts.DEFAULT_ON, "instructions": prompts.DEFAULT_INSTRUCTIONS},
    {"categories": ["page_number", "url"]},
    {"categories": [], "instructions": ""},
    {"categories": ALL, "instructions": "skip the dedication"},
]


def props_json(doc, props):
    return [p.to_json(doc) for p in props]


def resolve_case(doc, raw, allowed):
    try:
        return {"ok": resolve(doc, raw, allowed, "t").to_json(doc)}
    except Invalid as e:
        return {"error": str(e)}


out: dict = {"docs": {"synthetic": synthetic, "spoken": spoken_doc()}, "cases": {}}
for name in ("synthetic", "spoken"):
    doc = Doc.from_json(out["docs"][name])
    c: dict = {}
    c["rules"] = [props_json(doc, rules.run(doc, p)) for p in PREFS]
    known = rules.run(doc, PREFS[0])
    cov = covered_blocks(doc, known)
    c["render220"] = prompts.render(doc, doc.blocks, 220, cov)
    c["render60"] = prompts.render(doc, doc.blocks, 60)
    c["render0"] = prompts.render(doc, doc.blocks, 0)
    c["summary"] = prompts.doc_summary(doc)
    c["windows"] = {str(n): [[b.id for b in w] for w in windows(doc, n)] for n in (500, 2000, 12000, 10**7)}
    c["review_show"] = [Reviewer._show(doc, p) for p in known[:12]]
    if len(doc.blocks) > 20:
        big = Proposal(doc.blocks[3].w0, doc.blocks[15].w1, "toc", "r", "x", first_block=4, last_block=16)
        c["review_show"].append(Reviewer._show(doc, big))
    out["cases"][name] = c

out["prompts"] = {
    "system": [prompts.system_prompt(p) for p in PREFS],
    "reviewer": [prompts.reviewer_system(p) for p in PREFS],
    "allowed": [sorted(prompts.allowed_categories(p)) for p in PREFS],
    "schema": prompts.marks_schema(prompts.allowed_categories(PREFS[0])),
    "review_schema": prompts.REVIEW_SCHEMA,
}

# validation
sdoc = Doc.from_json(synthetic)
pdoc = Doc.from_json(out["docs"]["spoken"])
allowed = set(ALL) - {"reword"}
url_block = next(b for b in sdoc.blocks if "https://example.org" in b.text)
raws_s = [
    {"from": url_block.id, "words": [len(url_block.words) - 4, len(url_block.words) - 4], "category": "url", "reason": "x"},
    {"from": 99999, "category": "url"},
    {"from": 1, "category": "nonsense"},
    {"from": 1, "words": [0, 500], "category": "url"},
    {"from": 3, "to": 40, "category": "url"},
    {"from": 3, "to": 40, "category": "toc", "reason": "  contents  ", "confidence": 1.7},
    {"from": 9, "to": 5, "category": "caption", "confidence": "0.4"},
    {"from": "7", "category": "caption", "confidence": None},
    {"from": True, "category": "caption"},
    {"from": 7.9, "category": "caption"},
    {"from": "x", "category": "caption"},
    {"category": "caption"},
    {"block": 8, "category": "caption"},
    {"from": 4, "to": 5, "words": [0, 1], "category": "toc"},
    {"from": 4, "words": [3], "category": "toc"},
    {"from": 4, "words": [2, 0], "category": "toc", "reason": "r" * 300},
    {"from": 4, "category": "toc", "say": "x"},
    {"from": 4, "category": "toc", "say": ""},
    "not a dict",
]
raws_p = [
    {"from": 2, "words": [0, 1], "category": "numbering", "say": "Book 4, 13"},
    {"from": 3, "words": [16, 18], "category": "numbering", "say": "book one, twenty-nine, section 18."},
    {"from": 2, "words": [0, 1], "category": "numbering", "say": "Epictetus book 4"},
    {"from": 2, "words": [0, 1], "category": "numbering", "say": "Book 4, 14"},
    {"from": 2, "words": [0, 1], "category": "numbering"},
    {"from": 2, "category": "url", "say": "x"},
    {"from": 3, "category": "numbering", "say": "as"},
    {"from": 2, "words": [0, 1], "category": "numbering", "say": "IV 13"},
    {"from": 2, "to": 3, "category": "numbering", "say": "x"},
    {"from": 2, "words": [0, 1], "category": "numbering", "say": "   "},
    {"from": 2, "words": [0, 1], "category": "numbering", "say": " ".join(["four"] * 17)},
    {"from": 4, "words": [3, 3], "category": "glued_marker", "say": "gods"},
    {"from": 4, "words": [3, 3], "category": "glued_marker", "say": "  gods  "},
    {"from": 3, "words": [3, 4], "category": "abbreviation", "say": "(circa A.D."},
]
out["resolve"] = {
    "synthetic": [resolve_case(sdoc, r, allowed) for r in raws_s],
    "spoken": [resolve_case(pdoc, r, allowed) for r in raws_p],
    "raws_synthetic": raws_s, "raws_spoken": raws_p,
}

# merge
def P(w0, w1, cat, src="ai", conf=0.8, say=None):
    return Proposal(w0, w1, cat, "r", src, conf, say=say)

merge_in = [P(10, 20, "url", "rule"), P(10, 20, "url", "ai", 0.95), P(12, 15, "url", "ai"), P(12, 15, "toc"),
            P(30, 31, "abbreviation", "rule", 0.9, "circa"), P(30, 31, "glued_marker", "ai", 0.5, "x"),
            P(30, 31, "page_number"), P(5, 50, "toc", "a"), P(6, 7, "toc", "b"), P(6, 7, "toc", "c", 0.99, "say")]
out["merge"] = {
    "in": [{"w0": p.w0, "w1": p.w1, "category": p.category, "source": p.source, "confidence": p.confidence, "say": p.say} for p in merge_in],
    "out": [{"id": p.id, "sources": p.sources, "confidence": p.confidence, "w0": p.w0, "w1": p.w1, "say": p.say} for p in merge(merge_in)],
}

out["ids"] = {f"{a}:{b}:{c}": Proposal(a, b, c, "", "").id for a, b, c in
              [(0, 1, "url"), (123, 456, "page_number"), (99999, 100000, "front_matter"), (5, 6, "glued_marker")]}
out["roman"] = {s: spoken.roman_value(s) for s in ("I", "IV", "XIV", "XL", "IIII", "Ivy", "", "MC", "XC", "CCCXC", "iv")}

pred = [{"w0": p.w0, "w1": p.w1, "category": p.category} for p in rules.run(sdoc, {"categories": ALL}) if p.say is None]
out["score"] = {"pred": pred, "gold": gold["marks"], "result": score(pred, gold["marks"]),
                "ignore": [{"w0": 0, "w1": 40}], "result_ignore": score(pred, gold["marks"], [{"w0": 0, "w1": 40}])}

dest = Path(__file__).resolve().parent / "fixtures" / "golden.json"
dest.write_text(json.dumps(out, ensure_ascii=False, indent=1))
print(f"wrote {dest}")
