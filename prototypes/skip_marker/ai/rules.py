"""Deterministic pre-pass: cheap, fast, and can't hallucinate.

Catches running headers/footers, page numbers, URLs and PDF superscript note markers.
The AI processors are told about these marks so they don't redo them.
"""

from __future__ import annotations

import re

from . import spoken
from .doc import Doc, Proposal

SOURCE = "rule"
BAND = 0.09                       # top/bottom fraction of the page treated as header/footer area

ROMAN = r"[ivxlcdm]{1,7}"
PAGE_RE = re.compile(rf"^(?:page\s+)?(?:\d{{1,4}}|{ROMAN})(?:\s*(?:of|/)\s*\d{{1,4}})?$|^[-–—]\s*\d{{1,4}}\s*[-–—]$", re.I)
URL_RE = re.compile(
    r"^[(\[<\"'“]*(?:https?://|ftp://|www\.|doi:|mailto:)\S+$"
    r"|^[(\[<\"'“]*[\w.+-]+@[\w-]+\.[\w.-]+[)\]>\"'”.,;:]*$"
    r"|^[(\[<\"'“]*(?:[\w-]+\.)+(?:com|org|net|edu|gov|io|co|uk|de|info|ly|me)(?:/\S*)?[)\]>\"'”.,;:]*$",
    re.I,
)
NOTE_RE = re.compile(r"^(?:\d{1,3}|[*†‡§¶]{1,3})$")


def norm(text: str) -> str:
    return re.sub(r"\s+", " ", re.sub(r"\d+", "#", text.lower())).strip()


def in_band(b) -> bool:
    return b.y is not None and (b.y < BAND or (b.y2 if b.y2 is not None else b.y) > 1 - BAND)


def run(doc: Doc, prefs: dict) -> list[Proposal]:
    cats = set(prefs.get("categories", []))
    out: list[Proposal] = []
    min_rep = max(3, int(doc.pages * 0.15)) if doc.kind == "pdf" else 3

    for b in doc.blocks:
        text = b.text.strip()
        if not text:
            continue
        short = len(text) <= 120 and b.n_words <= 16

        if "page_number" in cats and short and PAGE_RE.match(text) and (doc.kind != "pdf" or in_band(b) or b.n_words == 1):
            out.append(Proposal(b.w0, b.w1, "page_number", "Page number", SOURCE, 0.95 if in_band(b) else 0.7, b.id, b.id))
            continue

        if "header_footer" in cats and short and doc.kind == "pdf" and in_band(b) and b.repeats >= min_rep:
            out.append(Proposal(b.w0, b.w1, "header_footer",
                                f"Repeated on {b.repeats} pages at page {'top' if b.y < 0.5 else 'bottom'}",
                                SOURCE, 0.9, b.id, b.id))
            continue

        if "url" in cats:
            ws = b.words
            k = 0
            while k < len(ws):
                if URL_RE.match(ws[k]):
                    j = k
                    while j + 1 < len(ws) and URL_RE.match(ws[j + 1]):
                        j += 1
                    whole = k == 0 and j == len(ws) - 1
                    out.append(Proposal(b.w0 + k, b.w0 + j + 1, "url", "Link" if whole else "Web address in text",
                                        SOURCE, 0.9, b.id, b.id))
                    k = j + 1
                else:
                    k += 1
    if "footnote_marker" in cats and doc.small:
        out += pdf_note_markers(doc, doc.small)
    marked = {(p.w0, p.w1) for p in out}
    out += [p for p in spoken.run(doc, prefs) if (p.w0, p.w1) not in marked]
    return out


def pdf_note_markers(doc: Doc, word_heights: dict[int, float]) -> list[Proposal]:
    """Superscript markers need per-word sizes, which only the browser has; it sends them as hints."""
    out = []
    for w, rel in word_heights.items():
        b = doc.block_at(w)
        if not b:
            continue
        tok = b.words[w - b.w0]
        if NOTE_RE.match(tok) and rel < 0.8:
            out.append(Proposal(w, w + 1, "footnote_marker", "Small raised note number", SOURCE, 0.75, b.id, b.id))
    return out
