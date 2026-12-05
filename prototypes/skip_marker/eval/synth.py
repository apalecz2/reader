"""Synthetic book in blocks form, with gold labels, for tests and quick evals without a browser.

    python -m skip_marker.eval.synth  → writes eval/fixtures/synthetic.blocks.json + .gold.json

It imitates a PDF: running header and footer on every page, page numbers, a URL inside a
paragraph, a link-only line, a superscript note marker, footnote text at a page bottom, a
figure caption, a contents page and a copyright page.
"""

from __future__ import annotations

import json
import random
from pathlib import Path

HERE = Path(__file__).resolve().parent / "fixtures"

BODY = ("The river ran slow and brown past the mill where Anna had worked for eleven summers . "
        "She knew every board of the floor and every sound the wheel made when the water rose . "
        "That morning the sound was wrong , a hollow knock under the usual rush , and she stopped to listen .").split()


def make(pages: int = 12, seed: int = 7) -> tuple[dict, list[dict]]:
    rnd = random.Random(seed)
    blocks: list[dict] = []
    gold: list[dict] = []
    w = 0

    def add(text: str, page: int, y: float, y2: float, size: float = 1.0, kind: str = "p", skip: str | None = None,
            part: tuple[int, int] | None = None, part_cat: str | None = None):
        nonlocal w
        n = len(text.split(" "))
        b = {"id": len(blocks) + 1, "w0": w, "w1": w + n, "text": text, "kind": kind, "page": page,
             "y": y, "y2": y2, "size": size}
        blocks.append(b)
        if skip:
            gold.append({"w0": w, "w1": w + n, "category": skip})
        if part:
            gold.append({"w0": w + part[0], "w1": w + part[1], "category": part_cat})
        w += n
        return b

    def para(k: int) -> str:
        return " ".join(BODY[(k * 7 + i) % len(BODY)] for i in range(rnd.randint(25, 45)))

    # page 1: title + copyright
    add("The Mill at Harrow Creek", 1, 0.2, 0.25, 2.2, "line")
    add("Copyright © 2021 by Jane Example . All rights reserved . ISBN 978-0-00-000000-0 . "
        "Printed in the United States of America . First edition .", 1, 0.8, 0.86, 0.8, "p", skip="front_matter")
    # page 2: contents
    add("Contents", 2, 0.1, 0.13, 1.6, "line")
    for i, name in enumerate(["The Wheel", "High Water", "The Ledger", "Morning"], 1):
        add(f"{i} . {name} {3 + i * 3}", 2, 0.2 + i * 0.04, 0.23 + i * 0.04, 1.0, "line", skip="toc")

    for p in range(3, pages + 1):
        add("THE MILL AT HARROW CREEK", p, 0.04, 0.06, 0.8, "line", skip="header_footer")
        if p == 3:
            add("Chapter One : The Wheel", p, 0.15, 0.19, 1.6, "line")
        text = para(p)
        if p == 4:
            text += " See https://example.org/mill-history for photographs ."
            n = len(text.split(" "))
            add(text, p, 0.2, 0.45, part=(n - 4, n - 3), part_cat="url")
        elif p == 5:
            words = text.split(" ")
            words.insert(10, "3")
            add(" ".join(words), p, 0.2, 0.45, part=(10, 11), part_cat="footnote_marker")
        else:
            add(text, p, 0.2, 0.45)
        if p == 6:
            add("Figure 2 . The mill wheel in 1902 , looking north .", p, 0.62, 0.65, 0.85, "fig", skip="caption")
        add(para(p + 50), p, 0.5, 0.8)
        if p == 5:
            add("3 . The mill was rebuilt twice after floods , in 1887 and 1911 .", p, 0.84, 0.87, 0.75, "line",
                skip="footnote_body")
        if p == 7:
            add("www.harrowcreek-archive.net", p, 0.88, 0.9, 0.9, "line", skip="url")
        add(str(p), p, 0.94, 0.96, 0.8, "line", skip="page_number")

    # repeats (digits ignored), as the browser computes them
    seen: dict[str, set] = {}
    for b in blocks:
        if len(b["text"]) <= 120:
            seen.setdefault(_norm(b["text"]), set()).add(b["page"])
    for b in blocks:
        b["repeats"] = len(seen.get(_norm(b["text"]), {b["page"]})) if len(b["text"]) <= 120 else 1
    small = {str(g["w0"]): 0.6 for g in gold if g["category"] == "footnote_marker"}
    doc = {"version": 1, "kind": "pdf", "title": "The Mill at Harrow Creek (synthetic)", "fingerprint": "synthetic-v1",
           "nWords": w, "pages": pages, "blocks": blocks, "small": small}
    return doc, gold


def _norm(t: str) -> str:
    import re
    return re.sub(r"\s+", " ", re.sub(r"\d+", "#", t.lower())).strip()


def main() -> None:
    doc, gold = make()
    HERE.mkdir(exist_ok=True)
    (HERE / "synthetic.blocks.json").write_text(json.dumps(doc, indent=1))
    (HERE / "synthetic.gold.json").write_text(json.dumps({"fingerprint": doc["fingerprint"], "marks": gold}, indent=1))
    print(f"{len(doc['blocks'])} blocks, {len(gold)} gold marks → {HERE}")


if __name__ == "__main__":
    main()
