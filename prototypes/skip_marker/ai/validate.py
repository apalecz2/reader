"""Turn what a model said into real word ranges, or into an error the model can act on."""

from __future__ import annotations

from .doc import Doc, Proposal

# Marks in these categories may legitimately span many blocks (a whole index or endnote section).
BIG = {"index", "toc", "front_matter", "footnote_body", "code", "table", "citation", "other"}
MAX_WORDS_SMALL = 300
MAX_WORDS_BIG = 20000


class Invalid(ValueError):
    pass


def _int(v, name):
    if isinstance(v, bool) or not isinstance(v, (int, float, str)):
        raise Invalid(f"'{name}' must be an integer")
    try:
        return int(v)
    except ValueError:
        raise Invalid(f"'{name}' must be an integer, got {v!r}") from None


def resolve(doc: Doc, raw: dict, allowed: set[str], source: str) -> Proposal:
    """raw = {from, to?, words?, category, reason, confidence?}. Raises Invalid with a fixable message."""
    if not isinstance(raw, dict):
        raise Invalid("each mark must be an object")
    if "from" not in raw and "block" in raw:
        raw = {**raw, "from": raw["block"]}
    if "from" not in raw:
        raise Invalid("missing 'from' (first block id)")
    a = _int(raw["from"], "from")
    b = _int(raw.get("to", a) if raw.get("to") is not None else a, "to")
    if a > b:
        a, b = b, a
    cat = raw.get("category")
    if cat not in allowed:
        raise Invalid(f"category {cat!r} is not enabled; use one of: {', '.join(sorted(allowed))}")
    for bid in (a, b):
        if bid not in doc.by_id:
            raise Invalid(f"block #{bid} does not exist (blocks are #{doc.blocks[0].id}–#{doc.blocks[-1].id})")
    first, last = doc.by_id[a], doc.by_id[b]
    w0, w1 = first.w0, last.w1
    words = raw.get("words")
    if words:
        if a != b:
            raise Invalid("'words' only works when from == to (one block)")
        if not isinstance(words, (list, tuple)) or len(words) != 2:
            raise Invalid("'words' must be [first, last]")
        i, j = _int(words[0], "words[0]"), _int(words[1], "words[1]")
        if i > j:
            i, j = j, i
        n = first.n_words
        if i < 0 or j >= n:
            raise Invalid(f"block #{a} has {n} words (positions 0–{n - 1}); got [{i}, {j}]")
        w0, w1 = first.w0 + i, first.w0 + j + 1
    limit = MAX_WORDS_BIG if cat in BIG else MAX_WORDS_SMALL
    if w1 - w0 > limit:
        raise Invalid(f"mark covers {w1 - w0} words; {cat} marks may cover at most {limit}. "
                      "Mark smaller ranges, or check the category.")
    if w1 <= w0:
        raise Invalid(f"block #{a} has no words")
    try:
        conf = float(raw.get("confidence", 0.8))
    except (TypeError, ValueError):
        conf = 0.8
    reason = str(raw.get("reason") or "").strip()[:200] or cat
    return Proposal(w0, w1, cat, reason, source, max(0.0, min(1.0, conf)), first.id, last.id)


def resolve_all(doc: Doc, raws: list, allowed: set[str], source: str) -> tuple[list[Proposal], list[str]]:
    props, errors = [], []
    for k, raw in enumerate(raws or []):
        try:
            props.append(resolve(doc, raw, allowed, source))
        except Invalid as e:
            errors.append(f"mark {k + 1} ({_brief(raw)}): {e}")
    return props, errors


def _brief(raw) -> str:
    if not isinstance(raw, dict):
        return "?"
    return f"from={raw.get('from')} to={raw.get('to')} category={raw.get('category')}"


def merge(props: list[Proposal]) -> list[Proposal]:
    """Collapse duplicates: identical ranges, or a range inside another of the same category."""
    props = sorted(props, key=lambda p: (p.w0, -(p.w1 - p.w0)))
    out: list[Proposal] = []
    for p in props:
        dup = None
        for q in reversed(out[-20:]):
            if q.w1 <= p.w0 and q.w0 < p.w0 - 5000:
                break
            same = q.w0 == p.w0 and q.w1 == p.w1
            inside = q.category == p.category and q.w0 <= p.w0 and p.w1 <= q.w1
            if same or inside:
                dup = q
                break
        if dup:
            for s in p.sources:
                if s not in dup.sources:
                    dup.sources.append(s)
            dup.confidence = max(dup.confidence, p.confidence)
        else:
            out.append(p)
    return out
