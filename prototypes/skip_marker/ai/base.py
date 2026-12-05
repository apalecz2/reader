"""Interfaces. Any model goes behind ChatModel; any strategy goes behind Processor.

Messages use one neutral, OpenAI-like shape that adapters translate:
  {"role": "system"|"user"|"assistant"|"tool", "content": str,
   "tool_calls": [ToolCall...] (assistant), "tool_call_id": str (tool)}
"""

from __future__ import annotations

import json
import re
import threading
import time
from dataclasses import dataclass, field
from typing import Callable, Protocol

from .doc import Doc, Proposal


@dataclass
class ToolSpec:
    name: str
    description: str
    parameters: dict           # JSON Schema of the arguments


@dataclass
class ToolCall:
    id: str
    name: str
    args: dict
    bad_json: str | None = None  # raw arguments when they didn't parse


@dataclass
class Reply:
    text: str = ""
    tool_calls: list[ToolCall] = field(default_factory=list)
    usage: dict = field(default_factory=dict)   # input_tokens, output_tokens, cost_usd (when known)
    data: object = None                         # parsed JSON when json_schema was requested


class Cancelled(Exception):
    pass


class ModelError(Exception):
    pass


class ChatModel(Protocol):
    name: str
    supports_tools: bool
    supports_schema: bool

    def chat(self, messages: list[dict], tools: list[ToolSpec] | None = None,
             json_schema: dict | None = None, temperature: float | None = None,
             ctx: "RunContext | None" = None) -> Reply: ...


@dataclass
class RunContext:
    """Passed through a run: progress events, cancellation, and usage totals."""

    on_event: Callable[[dict], None] = lambda e: None
    cancel: threading.Event = field(default_factory=threading.Event)
    usage: dict = field(default_factory=lambda: {"input_tokens": 0, "output_tokens": 0, "cost_usd": 0.0, "calls": 0})

    def check(self) -> None:
        if self.cancel.is_set():
            raise Cancelled()

    def emit(self, type_: str, **kw) -> None:
        self.on_event({"type": type_, "t": round(time.time(), 2), **kw})

    def log(self, msg: str) -> None:
        self.emit("log", msg=msg)

    def add_usage(self, u: dict) -> None:
        self.usage["calls"] += 1
        for k in ("input_tokens", "output_tokens", "cost_usd"):
            if u.get(k):
                self.usage[k] += u[k]
        self.emit("usage", **self.usage)


class Processor(Protocol):
    def propose(self, doc: Doc, prefs: dict, ctx: RunContext, known: list[Proposal]) -> list[Proposal]:
        """Return new proposals. `known` are marks already found (rules, earlier runs) to avoid repeating."""
        ...


def parse_json_loose(text: str):
    """Models without schema support wrap JSON in prose or ``` fences. Take the first object/array."""
    text = (text or "").strip()
    try:
        return json.loads(text)
    except ValueError:
        pass
    m = re.search(r"```(?:json)?\s*(.*?)```", text, re.S)
    if m:
        try:
            return json.loads(m.group(1))
        except ValueError:
            pass
    for open_, close in (("{", "}"), ("[", "]")):
        i, j = text.find(open_), text.rfind(close)
        if 0 <= i < j:
            try:
                return json.loads(text[i:j + 1])
            except ValueError:
                continue
    raise ModelError("reply was not valid JSON")


def retry(fn, ctx: RunContext | None, attempts: int = 4, base: float = 2.0, retry_on=(ModelError,)):
    for k in range(attempts):
        try:
            return fn()
        except retry_on as e:
            if k == attempts - 1 or getattr(e, "fatal", False):
                raise
            wait = base * (2 ** k)
            if ctx:
                ctx.log(f"{e}; retrying in {wait:.0f}s")
            end = time.time() + wait
            while time.time() < end:
                if ctx:
                    ctx.check()
                time.sleep(0.2)
