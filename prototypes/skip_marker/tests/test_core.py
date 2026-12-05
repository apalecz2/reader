"""Unit tests that need no network: rules, validation, and every processor driven by a scripted model.

    python -m unittest discover -s skip_marker/tests -t .     (from prototypes/)
"""

from __future__ import annotations

import json
import unittest

from skip_marker.ai import rules
from skip_marker.ai.base import ModelError, Reply, RunContext, ToolCall
from skip_marker.ai.doc import Doc, Proposal
from skip_marker.ai.processors import JsonProcessor, Reviewer, ToolProcessor, Voting, windows
from skip_marker.ai.validate import Invalid, merge, resolve
from skip_marker.eval.synth import make

ALL = ["header_footer", "page_number", "url", "footnote_marker", "footnote_body", "caption", "toc", "front_matter"]


def synth() -> tuple[Doc, list[dict]]:
    data, gold = make()
    return Doc.from_json(data), gold


class Scripted:
    """A fake ChatModel that replays canned replies and records what it was sent."""

    name = "fake"

    def __init__(self, replies, tools=True):
        self.replies = list(replies)
        self.sent = []
        self.supports_tools = tools
        self.supports_schema = True

    def chat(self, messages, tools=None, json_schema=None, temperature=None, ctx=None):
        self.sent.append([dict(m) for m in messages])
        r = self.replies.pop(0) if self.replies else Reply(tool_calls=[ToolCall("x", "done", {})])
        if callable(r):
            r = r(messages)
        if isinstance(r, Exception):
            raise r
        if json_schema is not None and r.data is None:
            r.data = json.loads(r.text)
        return r


def find(doc: Doc, text: str):
    return next(b for b in doc.blocks if text in b.text)


class RulesTest(unittest.TestCase):
    def test_rules_find_headers_numbers_urls_markers(self):
        doc, gold = synth()
        found = rules.run(doc, {"categories": ALL})
        got = {(p.w0, p.w1, p.category) for p in found}
        for g in gold:
            if g["category"] in ("header_footer", "page_number", "url", "footnote_marker"):
                self.assertIn((g["w0"], g["w1"], g["category"]), got, g)
        # body text is never touched by rules
        body = {(g["w0"], g["w1"]) for g in gold}
        for p in found:
            self.assertIn((p.w0, p.w1), body, doc.text_of(p.w0, p.w1))

    def test_rules_respect_categories(self):
        doc, _ = synth()
        self.assertEqual({p.category for p in rules.run(doc, {"categories": ["page_number"]})}, {"page_number"})


class ValidateTest(unittest.TestCase):
    def setUp(self):
        self.doc, _ = synth()
        self.allowed = set(ALL)

    def test_block_range_and_words(self):
        b = find(self.doc, "https://example.org")
        p = resolve(self.doc, {"from": b.id, "words": [len(b.words) - 4, len(b.words) - 4],
                               "category": "url", "reason": "x"}, self.allowed, "t")
        self.assertEqual(self.doc.text_of(p.w0, p.w1), "https://example.org/mill-history")

    def test_errors_are_specific(self):
        with self.assertRaisesRegex(Invalid, "does not exist"):
            resolve(self.doc, {"from": 99999, "category": "url"}, self.allowed, "t")
        with self.assertRaisesRegex(Invalid, "not enabled"):
            resolve(self.doc, {"from": 1, "category": "index"}, self.allowed, "t")
        with self.assertRaisesRegex(Invalid, "has .* words"):
            resolve(self.doc, {"from": 1, "words": [0, 500], "category": "url"}, self.allowed, "t")
        with self.assertRaisesRegex(Invalid, "at most"):
            resolve(self.doc, {"from": 3, "to": 40, "category": "url"}, self.allowed, "t")

    def test_merge_dedupes(self):
        a = Proposal(10, 20, "url", "r", "rule")
        b = Proposal(10, 20, "url", "r", "ai", 0.95)
        c = Proposal(12, 15, "url", "r", "ai")
        out = merge([a, b, c])
        self.assertEqual(len(out), 1)
        self.assertEqual(out[0].sources, ["rule", "ai"])
        self.assertAlmostEqual(out[0].confidence, 0.95)


class JsonProcessorTest(unittest.TestCase):
    def test_marks_resolved_invalid_repaired(self):
        doc, _ = synth()
        cap = find(doc, "Figure 2")
        foot = find(doc, "rebuilt twice")
        first = Reply(text=json.dumps({"marks": [
            {"from": cap.id, "to": cap.id, "category": "caption", "reason": "figure caption", "confidence": 0.9},
            {"from": 4242, "to": 4242, "category": "footnote_body", "reason": "bad id", "confidence": 0.5},
        ]}))
        fixed = Reply(text=json.dumps({"marks": [
            {"from": foot.id, "to": foot.id, "category": "footnote_body", "reason": "footnote", "confidence": 0.8}]}))
        model = Scripted([first, fixed])
        props = JsonProcessor(model).propose(doc, {"categories": ALL}, RunContext(), [])
        self.assertEqual({p.category for p in props}, {"caption", "footnote_body"})
        self.assertIn("does not exist", model.sent[1][-1]["content"])  # the repair prompt names the error

    def test_known_marks_shown_as_covered(self):
        doc, _ = synth()
        known = rules.run(doc, {"categories": ["page_number"]})
        model = Scripted([Reply(text='{"marks": []}')])
        JsonProcessor(model).propose(doc, {"categories": ALL}, RunContext(), known)
        self.assertIn("⟨skip:page_number⟩", model.sent[0][1]["content"])

    def test_windows_cover_every_block(self):
        doc, _ = synth()
        wins = windows(doc, 2000)
        self.assertGreater(len(wins), 1)
        self.assertEqual({b.id for w in wins for b in w}, set(doc.by_id))


class ToolProcessorTest(unittest.TestCase):
    def test_tool_loop_validates_and_finishes(self):
        doc, _ = synth()
        cap = find(doc, "Figure 2")

        def first(messages):
            ids = [int(x[1:]) for x in messages[1]["content"].split() if x.startswith("#") and x[1:].isdigit()]
            if cap.id not in ids:
                return Reply(tool_calls=[ToolCall("d", "done", {})])
            return Reply(tool_calls=[
                ToolCall("1", "mark_skip", {"from": cap.id, "category": "caption", "reason": "caption"}),
                ToolCall("2", "mark_skip", {"from": cap.id, "category": "nonsense", "reason": "x"}),
                ToolCall("3", "search", {"pattern": "(unclosed"}),
                ToolCall("4", "view_blocks", {"from": cap.id}),
            ])

        replies = [first] * 1 + [Reply(tool_calls=[ToolCall("5", "done", {})])]
        model = Scripted(replies * 30)
        events = []
        props = ToolProcessor(model, window_chars=3000).propose(doc, {"categories": ALL}, RunContext(on_event=events.append), [])
        self.assertEqual([(p.category, p.first_block) for p in props], [("caption", cap.id)])
        tool_msgs = [m for convo in model.sent for m in convo if m["role"] == "tool"]
        self.assertTrue(any("not enabled" in m["content"] for m in tool_msgs))
        self.assertTrue(any("bad arguments" in m["content"] for m in tool_msgs))
        self.assertTrue(any(e["type"] == "proposals" and e["marks"] for e in events))

    def test_nudges_once_when_model_only_talks(self):
        doc, _ = synth()
        model = Scripted([Reply(text="Looks fine."), Reply(text="Still fine.")] * 40)
        ToolProcessor(model, window_chars=10**6).propose(doc, {"categories": ALL}, RunContext(), [])
        self.assertIn("Use the tools", model.sent[1][-1]["content"])
        self.assertEqual(len(model.sent), 2)

    def test_rejects_models_without_tools(self):
        with self.assertRaises(ValueError):
            ToolProcessor(Scripted([], tools=False))


class ReviewerVotingTest(unittest.TestCase):
    def test_reviewer_sets_verdicts(self):
        doc, _ = synth()
        cap = find(doc, "Figure 2")
        p = Proposal(cap.w0, cap.w1, "caption", "c", "fake", first_block=cap.id, last_block=cap.id)
        model = Scripted([lambda m: Reply(text=json.dumps({"reviews": [{"id": p.id, "verdict": "disagree", "note": "n"}]}))])
        Reviewer(model).review(doc, {"categories": ALL}, [p], RunContext())
        self.assertEqual(p.review["verdict"], "disagree")
        self.assertIn("⟦Figure 2", model.sent[0][1]["content"])

    def test_voting_keeps_majority(self):
        doc, _ = synth()
        a, b = find(doc, "Figure 2"), find(doc, "rebuilt twice")

        def reply(*blocks):
            return Reply(text=json.dumps({"marks": [{"from": x.id, "to": x.id, "category": c, "reason": "r",
                                                     "confidence": 1.0} for x, c in blocks]}))
        model = Scripted([reply((a, "caption"), (b, "footnote_body")), reply((a, "caption")), reply((a, "caption"))])
        props = Voting(JsonProcessor(model, repair=False), 3).propose(doc, {"categories": ALL}, RunContext(), [])
        self.assertEqual([p.category for p in props], ["caption"])

    def test_fatal_errors_propagate(self):
        doc, _ = synth()
        err = ModelError("401")
        err.fatal = True
        with self.assertRaises(ModelError):
            JsonProcessor(Scripted([err])).propose(doc, {"categories": ALL}, RunContext(), [])


if __name__ == "__main__":
    unittest.main()


class AnthropicConvertTest(unittest.TestCase):
    def test_tool_results_grouped_in_one_user_message(self):
        from skip_marker.ai.models.anthropic_api import AnthropicAPI
        msgs = [
            {"role": "user", "content": "go"},
            {"role": "assistant", "content": "", "tool_calls": [ToolCall("a", "mark_skip", {"from": 1}), ToolCall("b", "done", {})]},
            {"role": "tool", "tool_call_id": "a", "content": "ok"},
            {"role": "tool", "tool_call_id": "b", "content": "Error: x", "is_error": True},
            {"role": "user", "content": "next"},
        ]
        out = AnthropicAPI._convert(msgs)
        self.assertEqual([m["role"] for m in out], ["user", "assistant", "user"])
        self.assertEqual([b["type"] for b in out[2]["content"]], ["tool_result", "tool_result", "text"])
        self.assertTrue(out[2]["content"][1]["is_error"])
        self.assertEqual(out[1]["content"][0]["type"], "tool_use")
