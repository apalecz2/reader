"""Spoken-form replacements: rules, the no-new-words guard, and models proposing rewordings."""

from __future__ import annotations

import json
import unittest

from skip_marker.ai import rules, spoken
from skip_marker.ai.base import Reply, RunContext, ToolCall
from skip_marker.ai.doc import Doc
from skip_marker.ai.processors import JsonProcessor, ToolProcessor
from skip_marker.ai.validate import Invalid, resolve
from skip_marker.tests.test_core import Scripted

TEXT = [
    ("h", "BOOK IV"),
    ("h", "IV 13 To those who lightly share personal information"),
    ("p", "As Arrian notes (c. AD 86-160), the lectures were transcribed, i.e. taken down live, and compare I 29, 18."),
    ("p", "He blames the gods∗ for his ailments, and that is the end.12 Then the next sentence begins."),
    ("p", "See p. 45 and fig. 3; also the year 1990s and Ps.23 stay as they are."),
    ("p", "Zeno (c.334–c.262) wrote, see III.11 and c.300 too."),
]
CATS = ["glued_marker", "numbering", "abbreviation", "url"]


def make_doc() -> Doc:
    blocks, w = [], 0
    for i, (kind, text) in enumerate(TEXT, 1):
        n = len(text.split(" "))
        blocks.append({"id": i, "w0": w, "w1": w + n, "text": text, "kind": kind, "page": 1})
        w += n
    return Doc.from_json({"kind": "html", "title": "t", "fingerprint": "f", "nWords": w, "pages": 1, "blocks": blocks})


def says(doc, props):
    return {doc.text_of(p.w0, p.w1): p.say for p in props if p.say is not None}


class RulesTest(unittest.TestCase):
    def test_glued_markers_and_abbreviations(self):
        doc = make_doc()
        got = says(doc, rules.run(doc, {"categories": CATS}))
        self.assertEqual(got["gods∗"], "gods")
        self.assertEqual(got["end.12"], "end.")
        self.assertEqual(got["(c."], "(circa")
        self.assertEqual(got["AD"], "A.D.")
        self.assertEqual(got["i.e."], "that is")
        self.assertEqual(got["p."], "page")
        self.assertEqual(got["fig."], "figure")
        self.assertEqual(got["(c.334–c.262)"], "(circa 334–circa 262)")
        self.assertEqual(got["c.300"], "circa 300")
        for untouched in ("1990s", "Ps.23", "IV", "13", "III.11"):
            self.assertNotIn(untouched, got)

    def test_numbered_headings_follow_part_heading(self):
        doc = Doc.from_json({"kind": "html", "title": "The Discourses", "fingerprint": "f", "nWords": 12, "pages": 1,
                             "blocks": [{"id": 1, "w0": 0, "w1": 2, "text": "BOOK II", "kind": "h"},
                                        {"id": 2, "w0": 2, "w1": 6, "text": "II 7 On fear", "kind": "h"},
                                        {"id": 3, "w0": 6, "w1": 9, "text": "III 2 Elsewhere", "kind": "h"},
                                        {"id": 4, "w0": 9, "w1": 12, "text": "II 8 Courage", "kind": "p"}]})
        got = says(doc, rules.run(doc, {"categories": ["numbering"]}))
        self.assertEqual(got, {"II 7": "Book 2, discourse 7"})  # mismatched numeral and non-heading untouched

    def test_categories_off_means_no_rewording(self):
        doc = make_doc()
        self.assertFalse([p for p in rules.run(doc, {"categories": ["url"]}) if p.say is not None])


class GuardTest(unittest.TestCase):
    def setUp(self):
        self.doc = make_doc()

    def resolve(self, **raw):
        return resolve(self.doc, {"reason": "r", **raw}, set(CATS), "m")

    def test_numbering_with_book_terms(self):
        p = self.resolve(**{"from": 2, "words": [0, 1], "category": "numbering", "say": "Book 4, 13"})
        self.assertEqual((self.doc.text_of(p.w0, p.w1), p.say), ("IV 13", "Book 4, 13"))
        p = self.resolve(**{"from": 3, "words": [16, 18], "category": "numbering", "say": "book one, twenty-nine, section 18."})
        self.assertEqual(self.doc.text_of(p.w0, p.w1), "I 29, 18.")

    def test_rejects_new_words_and_numbers(self):
        with self.assertRaisesRegex(Invalid, "not in the text: Epictetus"):
            self.resolve(**{"from": 2, "words": [0, 1], "category": "numbering", "say": "Epictetus book 4"})
        with self.assertRaisesRegex(Invalid, "numbers that are not in the original: 14"):
            self.resolve(**{"from": 2, "words": [0, 1], "category": "numbering", "say": "Book 4, 14"})
        with self.assertRaisesRegex(Invalid, "need 'say'"):
            self.resolve(**{"from": 2, "words": [0, 1], "category": "numbering"})
        with self.assertRaisesRegex(Invalid, "only for reword"):
            self.resolve(**{"from": 2, "category": "url", "say": "x"})
        with self.assertRaisesRegex(Invalid, "at most 8 words"):
            self.resolve(**{"from": 3, "category": "numbering", "say": "as"})
        with self.assertRaisesRegex(Invalid, "same as the printed"):
            self.resolve(**{"from": 2, "words": [0, 1], "category": "numbering", "say": "IV 13"})

    def test_roman_values(self):
        self.assertEqual([spoken.roman_value(s) for s in ("I", "IV", "XIV", "XL", "IIII", "Ivy")], [1, 4, 14, 40, None, None])


class ModelTest(unittest.TestCase):
    def test_json_processor_rewording(self):
        doc = make_doc()
        reply = Reply(text=json.dumps({"marks": [
            {"from": 2, "to": 2, "words": [0, 1], "category": "numbering", "say": "Book 4, discourse 13",
             "reason": "chapter label", "confidence": 0.9}]}))
        bad_then_none = Reply(text='{"marks": []}')
        model = Scripted([reply, bad_then_none])
        props = JsonProcessor(model).propose(doc, {"categories": CATS}, RunContext(), [])
        # "discourse" is allowed even though this book doesn't use it: it is on the expansion list
        self.assertEqual([p.say for p in props], ["Book 4, discourse 13"])
        self.assertIn("reword: give say", model.sent[0][0]["content"])

    def test_tool_reword_validated(self):
        doc = make_doc()
        model = Scripted([
            Reply(tool_calls=[
                ToolCall("1", "reword", {"block": 2, "words": [0, 1], "say": "Book 4, 13", "category": "numbering", "reason": "r"}),
                ToolCall("2", "reword", {"block": 2, "words": [0, 1], "say": "Book four by Epictetus", "category": "numbering", "reason": "r"}),
                ToolCall("3", "mark_skip", {"from": 2, "category": "numbering", "reason": "r"}),
            ]),
            Reply(tool_calls=[ToolCall("4", "done", {})]),
        ])
        props = ToolProcessor(model, window_chars=10**6).propose(doc, {"categories": CATS}, RunContext(), [])
        self.assertEqual([p.say for p in props], ["Book 4, 13"])
        results = [m["content"] for m in model.sent[1] if m["role"] == "tool"]
        self.assertIn("Epictetus", results[1])
        self.assertIn("call reword", results[2])


if __name__ == "__main__":
    unittest.main()
