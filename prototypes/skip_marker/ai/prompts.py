"""Category definitions, prompts, and the compact block rendering every model sees."""

from __future__ import annotations

from .doc import Block, Doc

# id -> (label, definition given to the model). The UI reads labels from /api/categories.
CATEGORIES: dict[str, tuple[str, str]] = {
    "header_footer": ("Running headers & footers",
                      "Book or chapter title, author name, etc. repeated at the top or bottom of pages."),
    "page_number": ("Page numbers", "Printed page numbers, alone or as 'Page 12', '12 of 300', roman numerals."),
    "url": ("URLs & links", "Web addresses, email addresses, DOIs, and blocks that are only a link."),
    "footnote_marker": ("Footnote markers", "Superscript note numbers or symbols inside running text."),
    "footnote_body": ("Footnote & endnote text", "The text of footnotes at page bottoms, or endnote sections."),
    "caption": ("Figure & table captions", "Captions and labels for images, figures, tables, and charts."),
    "toc": ("Table of contents", "Contents lists, lists of figures/tables, chapter outlines with page numbers."),
    "index": ("Index", "Back-of-book index entries."),
    "front_matter": ("Copyright & publisher pages",
                     "Copyright notice, ISBN, printing history, publisher info, 'also by' lists."),
    "citation": ("Citations & references", "Bracketed references like (Smith, 2004) or bibliography entries."),
    "code": ("Code listings", "Source code blocks and command-line listings."),
    "table": ("Tables", "Tabular data that does not read well aloud."),
    "other": ("Other (your instructions)", "Anything matching the user's own instructions below."),
    # Reworded, not skipped: marks in these categories carry `say`, the spoken form.
    "glued_marker": ("Markers stuck to words",
                     "A note number or symbol glued to a word, like 'end.12' or 'gods∗'. Say the word alone: 'end.'"),
    "numbering": ("Chapter & reference numbers",
                  "Roman-numeral labels and references to this book's own parts that read badly aloud, like "
                  "'IV 13' or 'I 29, 18'. Say them as a narrator would, using the book's own names for its parts: "
                  "'Book 1, discourse 29, 18'. Leave references to other works (e.g. 'Annals VI 22') as printed."),
    "abbreviation": ("Abbreviations", "Abbreviations and symbols a narrator would expand: 'c.' → 'circa', "
                     "'i.e.' → 'that is', '§' → 'section'."),
    "reword": ("Your rewording", "A spoken form you typed yourself."),
}

# Categories whose marks are spoken differently instead of skipped.
REPLACE = {"glued_marker", "numbering", "abbreviation", "reword"}
USER_ONLY = {"reword"}  # never offered to models

# Tuned on a 100k-word Penguin Classics EPUB (see README, "Recommended settings"): every category that is
# reference apparatus rather than reading text, plus a nudge for back matter no category names exactly.
DEFAULT_ON = ["header_footer", "page_number", "url", "footnote_marker", "footnote_body", "caption", "toc",
              "index", "front_matter", "citation", "glued_marker", "numbering", "abbreviation"]
DEFAULT_INSTRUCTIONS = "back matter for reference: glossary, further reading / bibliography, notes"

LEGEND = """Each line is one block of the book:
  #<id> [<tags>] <text>
Tags: p<N> page (or section) N · y<top>-<bottom> position on the page, 0 = top, 1 = bottom ·
s<size> font size relative to body text · r<N> the same text (digits ignored) appears on N pages ·
h heading · li list item · fig caption · link only a link · pre preformatted/code · cell table cell ·
ctx=<…> HTML context · (Nw) block has N words.
A block shown as "#12 ⟨skip:page_number⟩ …" is already marked: don't mark it again.
Long blocks are shortened with " … " in the middle."""

RULES = """How to mark:
- Mark only text in the enabled categories listed below. Never mark ordinary body text, chapter titles,
  section headings, dialogue, epigraphs, or block quotes unless the user's instructions ask for it.
- If unsure, don't mark it (or give a low confidence).
- Use from/to for an inclusive range of consecutive block ids (to = from for a single block).
- To mark only part of one block, set words to [first, last]: 0-based positions of space-separated words in
  that block's text, inclusive. Only do this when the whole block text is shown (not shortened).
- Keep each reason under 12 words.

Rewording (only for the categories marked "reword" below): instead of skipping, give "say", how the words
should be spoken. Mark only the few words that change (use words), never a whole sentence. In "say" use only
words from the passage, number words, and the book's own names for its parts (from its headings). Never
paraphrase, translate, summarize, or add anything. Leave text alone if a narrator would read it as printed."""


def enabled_text(prefs: dict) -> str:
    cats = [c for c in prefs.get("categories", DEFAULT_ON) if c in CATEGORIES and c not in USER_ONLY]
    lines = [f"- {c}{' (reword: give say)' if c in REPLACE else ''}: {CATEGORIES[c][1]}" for c in cats if c != "other"]
    custom = (prefs.get("instructions") or "").strip()
    if custom:
        lines.append(f"- other: the user's own instructions: \"{custom}\"")
    return "Enabled categories:\n" + ("\n".join(lines) if lines else "(none)")


def allowed_categories(prefs: dict) -> set[str]:
    cats = {c for c in prefs.get("categories", DEFAULT_ON) if c in CATEGORIES and c not in USER_ONLY}
    if (prefs.get("instructions") or "").strip():
        cats.add("other")
    return cats


def system_prompt(prefs: dict) -> str:
    return ("You prepare books for listening and speed reading. You decide which text the reader should SKIP: "
            "material that is not part of the flowing text a person would read aloud, following the user's "
            "preferences. You only point at text by block id; you never rewrite it.\n\n"
            f"{LEGEND}\n\n{RULES}\n\n{enabled_text(prefs)}")


def tags(b: Block, kind: str) -> str:
    t = []
    if b.page is not None:
        t.append(f"p{b.page}")
    if b.y is not None:
        t.append(f"y{b.y:.2f}-{(b.y2 if b.y2 is not None else b.y):.2f}".replace("0.", "."))
    if b.size is not None and abs(b.size - 1) >= 0.08:
        t.append(f"s{b.size:.2f}")
    if b.repeats > 1:
        t.append(f"r{b.repeats}")
    if b.kind not in ("p", "line"):
        t.append(b.kind)
    if b.ctx:
        t.append(f"ctx={b.ctx}")
    return " ".join(t)


def shorten(text: str, limit: int) -> str:
    if limit <= 0 or len(text) <= limit:
        return text
    head = int(limit * 0.65)
    return text[:head].rstrip() + " … " + text[-(limit - head):].lstrip()


def render_block(b: Block, kind: str, limit: int = 220, marked: str | None = None) -> str:
    text = shorten(b.text, 60 if marked else limit)
    note = f" ⟨skip:{marked}⟩" if marked else ""
    wc = f" ({b.n_words}w)" if len(b.text) > (60 if marked else limit) else ""
    return f"#{b.id} [{tags(b, kind)}]{note}{wc} {text}"


def render(doc: Doc, blocks: list[Block], limit: int = 220, covered: dict[int, str] | None = None) -> str:
    covered = covered or {}
    return "\n".join(render_block(b, doc.kind, limit, covered.get(b.id)) for b in blocks)


def doc_summary(doc: Doc, top: int = 12) -> str:
    """Short whole-book context for windowed processing: size and the most repeated lines."""
    seen: dict[str, tuple[int, Block]] = {}
    for b in doc.blocks:
        if b.repeats >= 3 and len(b.text) < 120:
            key = "".join("#" if c.isdigit() else c for c in b.text.lower())
            if key not in seen:
                seen[key] = (b.repeats, b)
    rep = sorted(seen.values(), key=lambda x: -x[0])[:top]
    unit = "pages" if doc.kind == "pdf" else "sections"
    lines = [f"Book: \"{doc.title}\", {doc.pages} {unit}, {len(doc.blocks)} blocks, {doc.n_words} words."]
    if rep:
        lines.append("Most repeated short lines (likely running headers/footers):")
        lines += [f"  r{n}: {b.text[:80]}" for n, b in rep]
    return "\n".join(lines)


# ---------------------------------------------------------------- JSON schemas

def marks_schema(categories: set[str]) -> dict:
    return {
        "type": "object",
        "properties": {
            "marks": {
                "type": "array",
                "items": {
                    "type": "object",
                    "properties": {
                        "from": {"type": "integer", "description": "first block id"},
                        "to": {"type": "integer", "description": "last block id (inclusive)"},
                        "words": {"type": "array", "items": {"type": "integer"},
                                  "description": "optional [first, last] word positions inside a single block"},
                        "category": {"type": "string", "enum": sorted(categories)},
                        "say": {"type": "string",
                                "description": "only for reword categories: how the marked words are spoken"},
                        "reason": {"type": "string"},
                        "confidence": {"type": "number"},
                    },
                    "required": ["from", "to", "category", "reason", "confidence"],
                    "additionalProperties": False,
                },
            }
        },
        "required": ["marks"],
        "additionalProperties": False,
    }


REVIEW_SCHEMA = {
    "type": "object",
    "properties": {
        "reviews": {
            "type": "array",
            "items": {
                "type": "object",
                "properties": {
                    "id": {"type": "string"},
                    "verdict": {"type": "string", "enum": ["agree", "disagree"]},
                    "note": {"type": "string"},
                },
                "required": ["id", "verdict", "note"],
                "additionalProperties": False,
            },
        }
    },
    "required": ["reviews"],
    "additionalProperties": False,
}


def reviewer_system(prefs: dict) -> str:
    return ("You are a strict second reviewer. Another assistant proposed text to SKIP, or to speak differently "
            "(proposals with 'say'), when a book is read aloud. For each proposal decide:\n"
            "- agree: the marked text really belongs to the stated category and the user enabled it; for 'say', "
            "the spoken form means exactly the same as the printed text.\n"
            "- disagree: it is real reading content, the category is wrong, the range cuts into body text, "
            "or it doesn't match the user's preferences.\n"
            "Judge only from the shown text and context. Keep notes under 15 words.\n\n"
            f"{LEGEND}\n\n{enabled_text(prefs)}")
