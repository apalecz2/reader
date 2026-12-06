"""Strategies for turning a book into skip proposals.

JsonProcessor   The model reads blocks and returns one JSON list of marks. With a large
                window (the default for claude -p and other long-context models) that is a
                single call over the whole book. Invalid marks are dropped, and the model
                gets one chance to fix them.
ToolProcessor   For small/cheap models: the book is cut into small windows and the model
                works through each with tools (mark_skip, unmark, view_blocks, search,
                list_marks, done). Every call is validated; errors go back to the model.
Reviewer        A second model (or the same one) checks each AI proposal: agree/disagree.
Voting          Runs a processor K times and keeps marks most runs agree on.
"""

from __future__ import annotations

import json
import math
import re
from collections import Counter

from . import prompts
from .base import ChatModel, ModelError, Processor, RunContext, ToolSpec
from .doc import Block, Doc, Proposal
from .validate import Invalid, merge, resolve, resolve_all


def covered_blocks(doc: Doc, known: list[Proposal]) -> dict[int, str]:
    """Blocks wholly inside an existing mark, shown to the model as ⟨skip:category⟩."""
    out: dict[int, str] = {}
    for p in known:
        for b in doc.blocks_between(p.w0, p.w1):
            if p.w0 <= b.w0 and b.w1 <= p.w1:
                out[b.id] = p.category
    return out


def windows(doc: Doc, max_chars: int, overlap: int = 4) -> list[list[Block]]:
    out, cur, size = [], [], 0
    for b in doc.blocks:
        n = min(len(b.text), 240) + 30
        if cur and size + n > max_chars:
            out.append(cur)
            cur = cur[-overlap:] if overlap else []
            size = sum(min(len(x.text), 240) + 30 for x in cur)
        cur.append(b)
        size += n
    if cur and (not out or cur[-1] is not out[-1][-1]):
        out.append(cur)
    return out


def _window_intro(doc: Doc, win: list[Block], k: int, n: int) -> str:
    pages = [b.page for b in win if b.page is not None]
    where = f", pages {min(pages)}–{max(pages)}" if pages else ""
    part = f"Part {k + 1} of {n}: " if n > 1 else ""
    return f"{prompts.doc_summary(doc)}\n\n{part}blocks #{win[0].id}–#{win[-1].id}{where}:\n"


# ------------------------------------------------------------------ JSON

class JsonProcessor:
    def __init__(self, model: ChatModel, window_chars: int = 1_500_000, block_limit: int = 220,
                 repair: bool = True, temperature: float | None = None):
        self.model = model
        self.window_chars = window_chars
        self.block_limit = block_limit
        self.repair = repair
        self.temperature = temperature

    def propose(self, doc: Doc, prefs: dict, ctx: RunContext, known: list[Proposal]) -> list[Proposal]:
        allowed = prompts.allowed_categories(prefs)
        schema = prompts.marks_schema(allowed)
        covered = covered_blocks(doc, known)
        wins = windows(doc, self.window_chars)
        found: list[Proposal] = []
        for k, win in enumerate(wins):
            ctx.check()
            ctx.emit("progress", done=k, total=len(wins), msg=f"{self.model.name}: part {k + 1}/{len(wins)}")
            user = (_window_intro(doc, win, k, len(wins)) + prompts.render(doc, win, self.block_limit, covered)
                    + "\n\nReturn every block (or part of a block) to skip as JSON: {\"marks\": [...]}. "
                      "Return {\"marks\": []} if nothing should be skipped.")
            messages = [{"role": "system", "content": prompts.system_prompt(prefs)}, {"role": "user", "content": user}]
            props = self._ask(doc, messages, schema, allowed, ctx)
            found += props
            ctx.emit("proposals", marks=[p.to_json(doc) for p in props])
        ctx.emit("progress", done=len(wins), total=len(wins), msg=f"{self.model.name}: done")
        return merge(found)

    def _ask(self, doc, messages, schema, allowed, ctx) -> list[Proposal]:
        try:
            reply = self.model.chat(messages, json_schema=schema, temperature=self.temperature, ctx=ctx)
        except ModelError as e:
            if getattr(e, "fatal", False) or "JSON" not in str(e) or not self.repair:
                raise
            ctx.log(f"{e}; asking again")
            messages = messages + [{"role": "user", "content": "Your last reply was not valid JSON. "
                                    "Reply with only the JSON object."}]
            reply = self.model.chat(messages, json_schema=schema, temperature=self.temperature, ctx=ctx)
        ctx.add_usage(reply.usage)
        raws = (reply.data or {}).get("marks", []) if isinstance(reply.data, dict) else (reply.data or [])
        props, errors = resolve_all(doc, raws, allowed, self.model.name)
        if errors:
            ctx.log(f"{len(errors)} invalid mark(s) from {self.model.name}: {errors[0]}")
        if errors and self.repair and len(errors) <= 40:
            fix = messages + [
                {"role": "assistant", "content": json.dumps(reply.data)},
                {"role": "user", "content": "These marks were invalid and were dropped:\n- " + "\n- ".join(errors)
                 + "\nReturn JSON with corrected versions of only those marks, or {\"marks\": []}."},
            ]
            try:
                r2 = self.model.chat(fix, json_schema=schema, temperature=self.temperature, ctx=ctx)
                ctx.add_usage(r2.usage)
                more, errors2 = resolve_all(doc, (r2.data or {}).get("marks", []), allowed, self.model.name)
                props += more
                if errors2:
                    ctx.log(f"{len(errors2)} mark(s) still invalid after repair; dropped")
            except ModelError as e:
                ctx.log(f"repair failed: {e}")
        return props


# ------------------------------------------------------------------ tools

TOOL_GUIDE = """Work through the blocks shown. For each block (or part of a block) to skip, call mark_skip.
For words that should be spoken differently (reword categories only), call reword.
You may call several tools at once. Use view_blocks to see full text of shortened blocks, and search to
find repeated patterns. When this part is finished, call done. If nothing needs skipping, call done."""

TOOLS = [
    ToolSpec("mark_skip", "Mark consecutive blocks (or words inside one block) to be skipped by the reader.", {
        "type": "object",
        "properties": {
            "from": {"type": "integer", "description": "first block id"},
            "to": {"type": "integer", "description": "last block id, inclusive; same as from for one block"},
            "words": {"type": "array", "items": {"type": "integer"},
                      "description": "optional [first, last] 0-based word positions, only when from == to"},
            "category": {"type": "string"},
            "reason": {"type": "string", "description": "under 12 words"},
        },
        "required": ["from", "category", "reason"],
    }),
    ToolSpec("reword", "Say a few words of one block differently (reword categories only), e.g. 'IV 13' → "
             "'Book 4, discourse 13'. Use only words from the passage, number words, and the book's names for its parts.", {
        "type": "object",
        "properties": {
            "block": {"type": "integer", "description": "block id"},
            "words": {"type": "array", "items": {"type": "integer"},
                      "description": "[first, last] 0-based positions of the words to replace"},
            "say": {"type": "string", "description": "what to speak instead"},
            "category": {"type": "string"},
            "reason": {"type": "string", "description": "under 12 words"},
        },
        "required": ["block", "words", "say", "category", "reason"],
    }),
    ToolSpec("unmark", "Remove a mark you made earlier, by its id.",
             {"type": "object", "properties": {"id": {"type": "string"}}, "required": ["id"]}),
    ToolSpec("view_blocks", "Show the full text of blocks from..to (at most 40).", {
        "type": "object", "properties": {"from": {"type": "integer"}, "to": {"type": "integer"}}, "required": ["from"]}),
    ToolSpec("search", "Find blocks anywhere in the book whose text matches a regular expression (case-insensitive).",
             {"type": "object", "properties": {"pattern": {"type": "string"}}, "required": ["pattern"]}),
    ToolSpec("list_marks", "List the marks in this part of the book.", {"type": "object", "properties": {}}),
    ToolSpec("done", "Finish this part of the book.", {"type": "object", "properties": {}}),
]


class ToolProcessor:
    def __init__(self, model: ChatModel, window_chars: int = 12_000, max_steps: int = 14, block_limit: int = 160,
                 temperature: float | None = None):
        if not model.supports_tools:
            raise ValueError(f"{model.name} has no tool calling; use the json strategy")
        self.model = model
        self.window_chars = window_chars
        self.max_steps = max_steps
        self.block_limit = block_limit
        self.temperature = temperature

    def propose(self, doc: Doc, prefs: dict, ctx: RunContext, known: list[Proposal]) -> list[Proposal]:
        allowed = prompts.allowed_categories(prefs)
        wins = windows(doc, self.window_chars)
        found: dict[str, Proposal] = {}
        system = prompts.system_prompt(prefs) + "\n\n" + TOOL_GUIDE
        for k, win in enumerate(wins):
            ctx.check()
            ctx.emit("progress", done=k, total=len(wins), msg=f"{self.model.name}: part {k + 1}/{len(wins)}")
            before = set(found)
            covered = covered_blocks(doc, known + list(found.values()))
            user = _window_intro(doc, win, k, len(wins)) + prompts.render(doc, win, self.block_limit, covered)
            self._run_window(doc, win, allowed, system, user, found, known, ctx)
            ctx.emit("proposals", marks=[found[i].to_json(doc) for i in found if i not in before])
        ctx.emit("progress", done=len(wins), total=len(wins), msg=f"{self.model.name}: done")
        return merge(list(found.values()))

    def _run_window(self, doc, win, allowed, system, user, found, known, ctx):
        lo, hi = doc.index_of(win[0].id), doc.index_of(win[-1].id)
        mine: set[str] = set()
        messages = [{"role": "system", "content": system}, {"role": "user", "content": user}]
        nudged = False
        for _ in range(self.max_steps):
            ctx.check()
            reply = self.model.chat(messages, tools=TOOLS, temperature=self.temperature, ctx=ctx)
            ctx.add_usage(reply.usage)
            messages.append({"role": "assistant", "content": reply.text, "tool_calls": reply.tool_calls,
                             "_content": getattr(reply, "_content", None)})
            if not reply.tool_calls:
                if nudged:
                    return
                nudged = True
                messages.append({"role": "user", "content": "Use the tools: call mark_skip for each block to skip, "
                                 "then call done. Call done if nothing needs skipping."})
                continue
            finished = False
            for call in reply.tool_calls:
                if call.name == "done":
                    finished = True
                    result, err = "ok", False
                else:
                    result, err = self._exec(doc, call, lo, hi, allowed, found, mine, known)
                messages.append({"role": "tool", "tool_call_id": call.id, "content": result, "is_error": err})
            if finished:
                return
        ctx.log(f"part ended after {self.max_steps} steps without done()")

    def _exec(self, doc, call, lo, hi, allowed, found, mine, known) -> tuple[str, bool]:
        a = call.args
        if call.bad_json is not None:
            return f"Error: arguments were not valid JSON: {call.bad_json[:200]}", True
        try:
            if call.name == "reword":
                a = {**a, "from": a.get("block"), "to": a.get("block")}
                if a.get("category") not in prompts.REPLACE:
                    return f"Error: reword needs a reword category: {', '.join(sorted(prompts.REPLACE & allowed))}", True
            if call.name in ("mark_skip", "reword"):
                if call.name == "mark_skip" and a.get("category") in prompts.REPLACE:
                    return "Error: that category rewords text; call reword with 'say'.", True
                fid = a.get("from")
                if isinstance(fid, (int, float)) and int(fid) in doc.by_id:
                    i = doc.index_of(int(fid))
                    if not (lo - 2 <= i <= hi + 2):
                        return (f"Error: block #{int(fid)} is outside this part "
                                f"(#{doc.blocks[lo].id}–#{doc.blocks[hi].id})."), True
                p = resolve(doc, a, allowed, self.model.name)
                for q in known:
                    if q.w0 <= p.w0 and p.w1 <= q.w1:
                        return f"Already marked as {q.category}; nothing to do.", False
                found[p.id] = p
                mine.add(p.id)
                if p.say is not None:
                    return f"ok: {p.id} says \"{p.say}\" for \"{doc.text_of(p.w0, p.w1)}\"", False
                return f"ok: {p.id} marks {p.w1 - p.w0} words: \"{doc.text_of(p.w0, p.w1)[:80]}\"", False
            if call.name == "unmark":
                mid = str(a.get("id", ""))
                if mid in mine:
                    found.pop(mid, None)
                    mine.discard(mid)
                    return f"ok: removed {mid}", False
                return f"Error: no mark {mid!r} made in this part. Use list_marks.", True
            if call.name == "view_blocks":
                f = int(a.get("from"))
                t = int(a.get("to", f))
                if f not in doc.by_id:
                    raise Invalid(f"block #{f} does not exist")
                i = doc.index_of(f)
                j = doc.index_of(t) if t in doc.by_id else i
                blocks = doc.blocks[i:min(j, i + 39) + 1]
                return prompts.render(doc, blocks, limit=0), False
            if call.name == "search":
                rx = re.compile(str(a.get("pattern", "")), re.I)
                hits = [b for b in doc.blocks if rx.search(b.text)]
                more = f"\n({len(hits) - 25} more not shown)" if len(hits) > 25 else ""
                return (prompts.render(doc, hits[:25], 100) or "No matches.") + more, False
            if call.name == "list_marks":
                if not mine:
                    return "No marks in this part yet.", False
                return "\n".join(f"{i}: #{found[i].first_block}–#{found[i].last_block} {found[i].category} "
                                 f"\"{doc.text_of(found[i].w0, found[i].w1)[:60]}\"" for i in mine), False
            return f"Error: unknown tool {call.name!r}", True
        except Invalid as e:
            return f"Error: {e}", True
        except (TypeError, ValueError, re.error) as e:
            return f"Error: bad arguments: {e}", True


# ------------------------------------------------------------------ review

class Reviewer:
    def __init__(self, model: ChatModel, batch: int = 12, include_rules: bool = False):
        self.model = model
        self.batch = batch
        self.include_rules = include_rules

    def review(self, doc: Doc, prefs: dict, props: list[Proposal], ctx: RunContext) -> None:
        todo = [p for p in props if self.include_rules or p.sources != ["rule"]]
        if not todo:
            return
        n = math.ceil(len(todo) / self.batch)
        for k in range(n):
            ctx.check()
            chunk = todo[k * self.batch:(k + 1) * self.batch]
            ctx.emit("progress", done=k, total=n, msg=f"reviewer {self.model.name}: {k + 1}/{n}")
            body = "\n\n".join(self._show(doc, p) for p in chunk)
            messages = [{"role": "system", "content": prompts.reviewer_system(prefs)},
                        {"role": "user", "content": "Proposals (marked text is between ⟦ and ⟧):\n\n" + body
                         + "\n\nReturn a review for every id."}]
            try:
                reply = self.model.chat(messages, json_schema=prompts.REVIEW_SCHEMA, ctx=ctx)
            except ModelError as e:
                if getattr(e, "fatal", False):
                    raise
                ctx.log(f"review batch {k + 1} failed: {e}")
                continue
            ctx.add_usage(reply.usage)
            by_id = {p.id: p for p in chunk}
            for r in (reply.data or {}).get("reviews", []):
                p = by_id.get(str(r.get("id")))
                if p and r.get("verdict") in ("agree", "disagree"):
                    p.review = {"verdict": r["verdict"], "note": str(r.get("note", ""))[:200], "by": self.model.name}
            ctx.emit("proposals", marks=[p.to_json(doc) for p in chunk if p.review])
        ctx.emit("progress", done=n, total=n, msg="review done")

    @staticmethod
    def _show(doc: Doc, p: Proposal) -> str:
        blocks = doc.blocks_between(p.w0, p.w1)
        i, j = doc.index_of(blocks[0].id), doc.index_of(blocks[-1].id)
        before, after = doc.blocks[max(0, i - 2):i], doc.blocks[j + 1:j + 3]
        lines = [f"id {p.id} · category {p.category} · reason: {p.reason}"
                 + (f" · say instead: \"{p.say}\"" if p.say is not None else ""), "context:"]
        lines += ["  " + prompts.render_block(b, doc.kind, 160) for b in before]
        shown = blocks if len(blocks) <= 6 else blocks[:3] + blocks[-2:]
        for b in shown:
            ws = b.words
            s, e = max(0, p.w0 - b.w0), min(len(ws), p.w1 - b.w0)
            text = " ".join(ws[:s] + ["⟦" + " ".join(ws[s:e]) + "⟧"] + ws[e:])
            lines.append(f"  #{b.id} [{prompts.tags(b, doc.kind)}] {prompts.shorten(text, 400)}")
            if len(blocks) > 6 and b is blocks[2]:
                lines.append(f"  … {len(blocks) - 5} more marked blocks …")
        lines += ["  " + prompts.render_block(b, doc.kind, 160) for b in after]
        return "\n".join(lines)


# ------------------------------------------------------------------ voting

class Voting:
    """Run `inner` k times; keep a mark only if at least half the runs proposed the same range."""

    def __init__(self, inner: Processor, k: int = 3):
        self.inner = inner
        self.k = k

    def propose(self, doc: Doc, prefs: dict, ctx: RunContext, known: list[Proposal]) -> list[Proposal]:
        runs: list[list[Proposal]] = []
        quiet = RunContext(on_event=lambda e: e["type"] != "proposals" and ctx.on_event(
            {**e, "msg": f"vote {len(runs) + 1}/{self.k}: {e.get('msg', '')}"} if "msg" in e else e),
            cancel=ctx.cancel, usage=ctx.usage)
        for _ in range(self.k):
            runs.append(self.inner.propose(doc, prefs, quiet, known))
        votes = Counter(p.id for run in runs for p in {q.id: q for q in run}.values())
        need = math.ceil(self.k / 2)
        keep: dict[str, Proposal] = {}
        for run in runs:
            for p in run:
                if votes[p.id] >= need and p.id not in keep:
                    p.confidence = round(p.confidence * votes[p.id] / self.k, 2)
                    p.reason += f" ({votes[p.id]}/{self.k} votes)"
                    keep[p.id] = p
        ctx.log(f"voting kept {len(keep)} of {len(votes)} distinct marks")
        return list(keep.values())
