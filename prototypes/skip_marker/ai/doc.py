"""The document model shared by every processor.

The browser parses the book (same code as the reader, so word indices match) and
sends a list of *blocks*: paragraphs/headings for EPUB, merged lines for PDF. A
block covers words [w0, w1) of the reading stream, and its text is exactly those
words joined by single spaces, so "word k of block b" is unambiguous.

Processors never return text, only block ids and word offsets. Everything they
propose is resolved back to word ranges here, so nothing can be invented.
"""

from __future__ import annotations

import bisect
import hashlib
import json
from dataclasses import dataclass, field
from pathlib import Path


@dataclass
class Block:
    id: int
    w0: int
    w1: int
    text: str
    kind: str = "p"            # p | h | li | line | fig | link | pre | cell
    page: int | None = None    # PDF page (1-based) or section index (1-based) for EPUB
    y: float | None = None     # PDF: top of block, 0 = page top, 1 = bottom
    y2: float | None = None    # PDF: bottom of block
    size: float | None = None  # font size relative to body text
    ctx: str = ""              # EPUB: short HTML context, e.g. "aside[footnote] > p.note"
    repeats: int = 1           # pages/sections the same text (digits ignored) appears on

    @property
    def n_words(self) -> int:
        return self.w1 - self.w0

    @property
    def words(self) -> list[str]:
        return self.text.split(" ") if self.text else []


@dataclass
class Doc:
    kind: str                  # "pdf" | "html"
    title: str
    fingerprint: str
    n_words: int
    pages: int
    blocks: list[Block]
    small: dict[int, float] = field(default_factory=dict)   # PDF: word index -> height relative to its line
    by_id: dict[int, Block] = field(default_factory=dict)
    _starts: list[int] = field(default_factory=list)

    def __post_init__(self) -> None:
        self.blocks.sort(key=lambda b: b.w0)
        self.by_id = {b.id: b for b in self.blocks}
        self._starts = [b.w0 for b in self.blocks]

    @classmethod
    def from_json(cls, data: dict) -> "Doc":
        fields = Block.__dataclass_fields__
        blocks = [Block(**{k: v for k, v in b.items() if k in fields}) for b in data["blocks"]]
        return cls(
            kind=data.get("kind", "html"), title=data.get("title", ""),
            fingerprint=data.get("fingerprint", ""), n_words=int(data.get("nWords", blocks[-1].w1 if blocks else 0)),
            pages=int(data.get("pages", 0)), blocks=blocks,
            small={int(k): float(v) for k, v in (data.get("small") or {}).items()},
        )

    @classmethod
    def load(cls, path: str | Path) -> "Doc":
        return cls.from_json(json.loads(Path(path).read_text()))

    def block_at(self, w: int) -> Block | None:
        i = bisect.bisect_right(self._starts, w) - 1
        if i < 0:
            return None
        b = self.blocks[i]
        return b if b.w0 <= w < b.w1 else None

    def index_of(self, block_id: int) -> int:
        return self._starts.index(self.by_id[block_id].w0)

    def blocks_between(self, w0: int, w1: int) -> list[Block]:
        i = max(0, bisect.bisect_right(self._starts, w0) - 1)
        out = []
        while i < len(self.blocks) and self.blocks[i].w0 < w1:
            if self.blocks[i].w1 > w0:
                out.append(self.blocks[i])
            i += 1
        return out

    def text_of(self, w0: int, w1: int) -> str:
        parts = []
        for b in self.blocks_between(w0, w1):
            ws = b.words
            parts.append(" ".join(ws[max(0, w0 - b.w0): w1 - b.w0]))
        return " ".join(p for p in parts if p)


@dataclass
class Proposal:
    """One suggestion for words [w0, w1) of the reading stream: skip them, or (with `say`) speak them differently."""

    w0: int
    w1: int
    category: str
    reason: str
    source: str
    confidence: float = 0.8
    first_block: int | None = None
    last_block: int | None = None
    review: dict | None = None
    sources: list[str] = field(default_factory=list)
    say: str | None = None     # spoken form; None = skip

    def __post_init__(self) -> None:
        if not self.sources:
            self.sources = [self.source]

    @property
    def id(self) -> str:
        h = hashlib.sha1(f"{self.w0}:{self.w1}:{self.category}".encode()).hexdigest()[:10]
        return f"m_{h}"

    def to_json(self, doc: Doc | None = None) -> dict:
        out = {
            "id": self.id, "w0": self.w0, "w1": self.w1, "category": self.category,
            "reason": self.reason, "source": "+".join(self.sources), "confidence": round(self.confidence, 2),
            "blocks": [self.first_block, self.last_block],
        }
        if self.review:
            out["review"] = self.review
        if self.say is not None:
            out["say"] = self.say
        if doc is not None:
            out["text"] = doc.text_of(self.w0, self.w1)[:160]
        return out
