"""Claude through the Anthropic API, using the official SDK (`pip install anthropic`).

Credentials: `ant auth login`, or set ANTHROPIC_API_KEY. The zero-argument client finds either.
"""

from __future__ import annotations

import json

from ..base import ModelError, Reply, RunContext, ToolCall, ToolSpec, parse_json_loose

# USD per 1M tokens (input, output), for the cost readout only.
PRICES = {"claude-haiku-5-5": (0.10, 0.50), "claude-sonnet-5-5": (2.0, 10.0), "claude-opus-5-5": (4.0, 20.0)}


class AnthropicAPI:
    supports_tools = True
    supports_schema = True

    def __init__(self, model: str = "claude-haiku-5-5", max_tokens: int = 32000, effort: str | None = None):
        try:
            import anthropic  # optional dependency
        except ImportError as e:
            raise ModelError("the 'anthropic' package is not installed: pip install anthropic") from e
        self._anthropic = anthropic
        self.client = anthropic.Anthropic()
        self.model = model
        self.name = model
        self.max_tokens = max_tokens
        self.effort = effort

    def chat(self, messages, tools: list[ToolSpec] | None = None, json_schema: dict | None = None,
             temperature: float | None = None, ctx: RunContext | None = None) -> Reply:
        system = "\n\n".join(m["content"] for m in messages if m["role"] == "system")
        params: dict = {"model": self.model, "max_tokens": self.max_tokens,
                        "messages": self._convert([m for m in messages if m["role"] != "system"])}
        if system:
            params["system"] = system
        if tools:
            params["tools"] = [{"name": t.name, "description": t.description, "input_schema": t.parameters}
                               for t in tools]
        output_config = {}
        if json_schema is not None:
            output_config["format"] = {"type": "json_schema", "schema": json_schema}
        if self.effort:
            output_config["effort"] = self.effort
        if output_config:
            params["output_config"] = output_config
        # temperature is not sent: current models reject sampling parameters.

        a = self._anthropic
        try:
            # Stream: book-sized inputs and long mark lists would otherwise risk HTTP timeouts.
            with self.client.messages.stream(**params) as stream:
                msg = stream.get_final_message()
        except a.RateLimitError as e:
            raise ModelError(f"rate limited: {e}") from None
        except (a.AuthenticationError, a.PermissionDeniedError, a.NotFoundError, a.BadRequestError) as e:
            err = ModelError(f"Anthropic API: {e}")
            err.fatal = True
            raise err from None
        except a.APIStatusError as e:
            raise ModelError(f"Anthropic API {e.status_code}: {e}") from None
        except a.APIConnectionError as e:
            raise ModelError(f"cannot reach the Anthropic API: {e}") from None

        if msg.stop_reason == "refusal":
            err = ModelError("the model declined this request")
            err.fatal = True
            raise err
        text = "".join(b.text for b in msg.content if b.type == "text")
        calls = [ToolCall(b.id, b.name, b.input if isinstance(b.input, dict) else {}) for b in msg.content
                 if b.type == "tool_use"]
        pin, pout = PRICES.get(self.model, (0, 0))
        usage = {"input_tokens": msg.usage.input_tokens, "output_tokens": msg.usage.output_tokens}
        usage["cost_usd"] = (usage["input_tokens"] * pin + usage["output_tokens"] * pout) / 1e6
        reply = Reply(text=text, tool_calls=calls, usage=usage)
        reply._content = msg.content  # replayed unchanged on the next turn (keeps thinking blocks valid)
        if json_schema is not None:
            if msg.stop_reason == "max_tokens":
                raise ModelError("reply hit max_tokens before the JSON was complete")
            reply.data = parse_json_loose(text)
        return reply

    @staticmethod
    def _convert(msgs: list[dict]) -> list[dict]:
        out: list[dict] = []
        for m in msgs:
            if m["role"] == "assistant":
                if m.get("_content") is not None:
                    content = m["_content"]
                else:
                    content = ([{"type": "text", "text": m["content"]}] if m.get("content") else [])
                    content += [{"type": "tool_use", "id": c.id, "name": c.name, "input": c.args}
                                for c in m.get("tool_calls") or []]
                out.append({"role": "assistant", "content": content})
            elif m["role"] == "tool":
                block = {"type": "tool_result", "tool_use_id": m["tool_call_id"], "content": m["content"]}
                if m.get("is_error"):
                    block["is_error"] = True
                # all results for one assistant turn go in a single user message
                if out and out[-1]["role"] == "user" and isinstance(out[-1]["content"], list) \
                        and out[-1]["content"] and out[-1]["content"][0].get("type") == "tool_result":
                    out[-1]["content"].append(block)
                else:
                    out.append({"role": "user", "content": [block]})
            else:
                if out and out[-1]["role"] == "user" and isinstance(out[-1]["content"], list):
                    out[-1]["content"].append({"type": "text", "text": m["content"]})
                else:
                    out.append({"role": "user", "content": [{"type": "text", "text": m["content"]}]})
        return out
