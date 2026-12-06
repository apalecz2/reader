"""Spoken-form replacements: words that should be *read differently*, not skipped.

A replacement covers words [w0, w1) and gives `say`, what the reader speaks instead. The page and
the RSVP word still show the original; only speech changes. (A skip is a replacement with nothing
to say, which is how the reader treats both.)

Two sources:
- rules (here): glued note markers ("end.12" → "end.", "gods∗" → "gods"), a fixed table of
  abbreviations ("i.e." → "that is", "c. AD 86" → "circa A.D. 86"), and numbered headings under a
  part heading ("IV 13 On fear" under "BOOK IV" → "Book 4, discourse 13").
- models: anything that needs context, chiefly references in running text ("cf. I 29, 18").

Models are not allowed to write freely. check_say() rejects a replacement that brings in words
which are neither in the original passage, nor number words, nor expansions from a short list,
nor structural names the book itself uses in its headings ("Book", "Chapter", "Discourse"…).
"""

from __future__ import annotations

import re

from .doc import Block, Doc, Proposal

SOURCE = "rule"
MAX_WORDS = 8          # words a single replacement may cover
MAX_SAY_WORDS = 16

# ------------------------------------------------------------------ vocabulary a replacement may add

NUMBER_WORDS = set("""zero oh one two three four five six seven eight nine ten eleven twelve thirteen fourteen fifteen
sixteen seventeen eighteen nineteen twenty thirty forty fifty sixty seventy eighty ninety hundred thousand million
first second third fourth fifth sixth seventh eighth ninth tenth eleventh twelfth thirteenth twentieth hundredth
point and""".split())

EXPANSION_WORDS = set("""circa about that is for example compare see namely et cetera etcetera and following
section sections chapter chapters book books part parts volume volumes page pages line lines verse verses note notes
number numbers paragraph paragraphs figure figures table tables fragment fragments letter letters discourse discourses
to through versus the of a b c d e anno domini before christ common era saint doctor mister ibidem same place
""".split())

# ------------------------------------------------------------------ roman numerals

ROMAN_RE = re.compile(r"^(?=[IVXLC])(C{0,3})(XC|XL|L?X{0,3})(IX|IV|V?I{0,3})$")
_RV = {"I": 1, "V": 5, "X": 10, "L": 50, "C": 100}


def roman_value(s: str) -> int | None:
    if not s or not ROMAN_RE.match(s):
        return None
    total = 0
    for i, ch in enumerate(s):
        v = _RV[ch]
        total += -v if i + 1 < len(s) and _RV[s[i + 1]] > v else v
    return total


# ------------------------------------------------------------------ the guard

_WORD = re.compile(r"[A-Za-zÀ-ɏ]+")
_DIGITS = re.compile(r"\d+")


def _stem(w: str) -> str:
    w = w.lower().strip("’'")
    return w[:-1] if len(w) > 3 and w.endswith("s") else w


def structural_words(doc: Doc) -> set[str]:
    """Names the book uses for its own divisions, taken from its headings ("BOOK I", "THE DISCOURSES")."""
    cached = getattr(doc, "_structural", None)
    if cached is not None:
        return cached
    out: set[str] = set()
    for b in doc.blocks:
        if b.kind == "h" and b.n_words <= 6:
            out |= {_stem(w) for w in _WORD.findall(b.text)}
    doc._structural = out
    return out


def check_say(doc: Doc, block: Block, original: str, say: str) -> str | None:
    """Return an error message if `say` adds content that isn't in the book, else None."""
    if not say.strip():
        return "say is empty; to drop the words, mark them with a skip category instead"
    if len(say.split()) > MAX_SAY_WORDS:
        return f"say may have at most {MAX_SAY_WORDS} words"
    allowed = {_stem(w) for w in _WORD.findall(block.text)} | structural_words(doc)
    allowed |= {_stem(w) for w in NUMBER_WORDS | EXPANSION_WORDS}
    new = sorted({w for w in _WORD.findall(say) if _stem(w) not in allowed and len(w) > 1})
    if new:
        return (f"say adds words that are not in the text: {', '.join(new)}. Use only words from the passage, "
                "number words, or the book's own names for its parts")
    nums = set(_DIGITS.findall(block.text))
    nums |= {str(v) for w in original.split() if (v := roman_value(w.strip(".,;:()[]’”")))}
    bad = sorted(set(_DIGITS.findall(say)) - nums, key=int)
    if bad:
        return f"say has numbers that are not in the original: {', '.join(bad)}"
    return None


# ------------------------------------------------------------------ rules

NOT_GLUED = {"p", "pp", "fig", "no", "vol", "ch", "cf", "ps", "v", "vv", "art", "sec", "ed", "op", "nos", "fn"}
GLUED_RE = re.compile(
    r"^(?P<base>.*[A-Za-zÀ-ɏ][A-Za-zÀ-ɏ’'\-]*[.,;:!?’”\"')\]]*?)"
    r"(?P<mark>[∗*†‡]+|(?<=[.,;:!?’”\"')\]])\d{1,3})$")

LEAD = re.compile(r"^[(\[“‘\"']+")
TRAIL = re.compile(r"[,;:)\]”’\"']+$")

# token → spoken. Entries with a condition apply only when the next/previous token qualifies.
ABBREV = {
    "i.e.": "that is", "e.g.": "for example", "cf.": "compare", "etc.": "et cetera", "viz.": "namely",
    "ibid.": "ibidem", "ff.": "and following", "§": "section", "§§": "sections", "&": "and",
}
BEFORE_NUMBER = {"c.": "circa", "ca.": "circa", "p.": "page", "pp.": "pages", "ch.": "chapter", "chap.": "chapter",
                 "vol.": "volume", "no.": "number", "No.": "number", "fig.": "figure", "Fig.": "figure"}
ERA = {"AD": "A.D.", "ad": "A.D.", "BC": "B.C.", "bc": "B.C."}

CIRCA_GLUED = re.compile(r"(?<![A-Za-z])ca?\.(?=\d)")   # "c.284", "c.152–c.129"


def _glued_ok(base: str) -> bool:
    """A real word with a marker stuck on ("end." in "end.12"), not "c.284", "III.11" or "p.12"."""
    if any(ch.isdigit() for ch in base):
        return False
    last = re.findall(r"[A-Za-zÀ-ɏ’'\-]+", base)[-1].strip("’'-")
    if len(last) < 2 or last.lower() in NOT_GLUED or roman_value(last):
        return False
    return True


_NUM = re.compile(r"^[(\[]?\d{1,4}(?:[-–]\d{1,4})?[)\],.;:]{0,2}$")


def _split(tok: str) -> tuple[str, str, str]:
    lead = LEAD.match(tok)
    lead_s = lead.group(0) if lead else ""
    rest = tok[len(lead_s):]
    trail = TRAIL.search(rest)
    trail_s = trail.group(0) if trail else ""
    return lead_s, rest[: len(rest) - len(trail_s)], trail_s


UNITS = ["discourse", "chapter", "letter", "essay", "sermon", "lecture", "dialogue", "fragment", "section",
         "canto", "poem", "meditation", "epistle"]
PART_HEAD = re.compile(r"^(?P<name>book|part|volume)\s+(?P<num>[IVXLC]+|\d+)\.?$", re.I)
NUM_HEAD = re.compile(r"^(?P<roman>[IVXLC]+)[ .](?P<n>\d{1,3})\.?$")


def _unit_name(doc: Doc) -> str | None:
    """What the book calls its numbered pieces, from its title or headings ("Discourses" → "discourse")."""
    texts = [getattr(doc, "title", "") or ""] + [b.text for b in doc.blocks if b.kind == "h" and b.n_words <= 6]
    for t in texts:
        for w in _WORD.findall(t.lower()):
            if _stem(w) in UNITS:
                return _stem(w)
    return None


def heading_numbers(doc: Doc) -> list[Proposal]:
    """Headings like "IV 13 On fear" under "BOOK IV" read as the pronoun "I"/"four thirteen":
    say "Book 4, discourse 13". Only when the roman numeral matches the enclosing part heading."""
    out: list[Proposal] = []
    part: tuple[str, int] | None = None
    unit = None
    for b in doc.blocks:
        if b.kind != "h":
            continue
        m = PART_HEAD.match(b.text.strip())
        if m:
            num = m.group("num")
            part = (m.group("name").capitalize(), int(num) if num.isdigit() else roman_value(num.upper()) or 0)
            continue
        ws = b.words
        if part is None or len(ws) < 2:
            continue
        m = NUM_HEAD.match(f"{ws[0]} {ws[1]}")
        if not m or roman_value(m.group("roman")) != part[1]:
            continue
        if unit is None:
            unit = _unit_name(doc) or ""
        say = f"{part[0]} {part[1]}, {unit + ' ' if unit else ''}{int(m.group('n'))}"
        out.append(Proposal(b.w0, b.w0 + 2, "numbering", "Numbered heading read as words", SOURCE, 0.85,
                            b.id, b.id, say=say))
    return out


def run(doc: Doc, prefs: dict) -> list[Proposal]:
    cats = set(prefs.get("categories", []))
    out: list[Proposal] = heading_numbers(doc) if "numbering" in cats else []
    for b in doc.blocks:
        ws = b.words
        for k, tok in enumerate(ws):
            w = b.w0 + k
            if "glued_marker" in cats:
                m = GLUED_RE.match(tok)
                if m and _glued_ok(m.group("base")):
                    base = m.group("base")
                    out.append(Proposal(w, w + 1, "glued_marker", f"Note marker '{m.group('mark')}' stuck to a word",
                                        SOURCE, 0.85, b.id, b.id, say=base))
                    continue
            if "abbreviation" not in cats:
                continue
            lead, core, trail = _split(tok)
            nxt = ws[k + 1] if k + 1 < len(ws) else ""
            prv = ws[k - 1] if k > 0 else ""
            say = None
            if core in ABBREV:
                say = ABBREV[core]
            elif CIRCA_GLUED.search(core):
                say = CIRCA_GLUED.sub("circa ", core)
            elif core in BEFORE_NUMBER and (_NUM.match(nxt) or _split(nxt)[1] in ERA):
                say = BEFORE_NUMBER[core]
            elif core in ERA and (_NUM.match(nxt) or _NUM.match(prv)):
                say = ERA[core]
            if say and say != core:
                out.append(Proposal(w, w + 1, "abbreviation", f"'{core}' read aloud", SOURCE, 0.9, b.id, b.id,
                                    say=lead + say + trail))
    return out
