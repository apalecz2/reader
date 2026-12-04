"""Turn raw document text into speakable sentences and render-sized chunks."""

from __future__ import annotations

import re
from dataclasses import dataclass

# Tokens ending in '.' that are not sentence ends.
_ABBREV = {
    "mr", "mrs", "ms", "dr", "prof", "sr", "jr", "st", "vs", "etc", "inc", "ltd",
    "co", "fig", "eq", "no", "vol", "al", "approx", "dept", "est", "e.g", "i.e",
    "cf", "ca", "u.s", "u.k",
}

_MAX_SENTENCE = 280  # Kokoro prosody degrades on very long inputs


@dataclass
class Sentence:
    text: str
    para_end: bool  # last sentence of a paragraph -> longer pause


def clean_markdown(raw: str) -> list[str]:
    """Return paragraphs of plain prose."""
    raw = raw.replace("\r\n", "\n").replace("\r", "\n")
    raw = re.sub(r"```.*?```", "\n\n", raw, flags=re.S)  # code blocks are unreadable aloud
    raw = re.sub(r"-\n(?=[a-z])", "", raw)  # de-hyphenate line wraps (PDF paste)
    paras: list[str] = []
    buf: list[str] = []

    def flush() -> None:
        if buf:
            paras.append(" ".join(buf))
            buf.clear()

    for line in raw.split("\n"):
        s = line.strip()
        if not s:
            flush()
            continue
        heading = re.match(r"^#{1,6}\s+(.*)", s)
        bullet = re.match(r"^(?:[-*+•]|\d+[.)])\s+(.*)", s)
        if heading or bullet:
            flush()
            item = (heading or bullet).group(1)
            if item and item[-1] not in ".!?:;":
                item += "."
            paras.append(item)
            continue
        buf.append(s)
    flush()

    out = []
    for p in paras:
        p = re.sub(r"!\[[^\]]*\]\([^)]*\)", "", p)  # images
        p = re.sub(r"\[([^\]]+)\]\([^)]*\)", r"\1", p)  # links -> label
        p = re.sub(r"https?://\S+", "link", p)
        p = re.sub(r"[*_`~]+", "", p)
        p = re.sub(r"\[\d+(?:[,\s-]+\d+)*\]", "", p)  # citation markers [1], [2,3]
        p = re.sub(r"\s+", " ", p).strip()
        if p and re.search(r"[A-Za-z0-9]", p):
            out.append(p)
    return out


def _split_para(p: str) -> list[str]:
    parts: list[str] = []
    start = 0
    for m in re.finditer(r"[.!?]+[\"')\]]*\s+(?=[\"'(\[]?[A-Z0-9])", p):
        end = m.end()
        head = p[start:end].strip()
        last = re.findall(r"([A-Za-z.]+)[.!?]+[\"')\]]*\s*$", head)
        if last and last[-1].lower().rstrip(".") in _ABBREV:
            continue
        parts.append(head)
        start = end
    tail = p[start:].strip()
    if tail:
        parts.append(tail)

    # Break up monster sentences at clause boundaries.
    final: list[str] = []
    for s in parts:
        while len(s) > _MAX_SENTENCE:
            cut = max(
                (m.end() for m in re.finditer(r"[,;:]\s+|\s+[-–—]\s+", s[:_MAX_SENTENCE])),
                default=0,
            )
            if cut < 60:
                cut = s.rfind(" ", 0, _MAX_SENTENCE)
            if cut <= 0:
                cut = _MAX_SENTENCE
            final.append(s[:cut].strip())
            s = s[cut:].strip()
        if s:
            final.append(s)
    return final


def split_sentences(raw: str) -> list[Sentence]:
    result: list[Sentence] = []
    for para in clean_markdown(raw):
        sents = _split_para(para)
        for i, s in enumerate(sents):
            result.append(Sentence(s, para_end=(i == len(sents) - 1)))
    return result


def make_chunks(sentences: list[Sentence], first_words: int = 12, target_words: int = 45) -> list[list[int]]:
    """Group sentence indices into chunks. The first is small for fast start;
    later ones are bigger so the browser does fewer, longer gapless plays."""
    chunks: list[list[int]] = []
    cur: list[int] = []
    words = 0
    limit = first_words
    for i, s in enumerate(sentences):
        cur.append(i)
        words += len(s.text.split())
        if words >= limit:
            chunks.append(cur)
            cur, words, limit = [], 0, target_words
    if cur:
        chunks.append(cur)
    return chunks
