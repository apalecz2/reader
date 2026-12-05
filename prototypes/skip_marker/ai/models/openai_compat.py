"""One adapter for every OpenAI-compatible chat endpoint (standard library only).

Works with Gemini (https://generativelanguage.googleapis.com/v1beta/openai/),
OpenAI, OpenRouter, Ollama (http://localhost:11434/v1), LM Studio, llama.cpp server, vLLM.
"""

from __future__ import annotations

import json
import os
import urllib.error
import urllib.request

from ..base import ModelError, Reply, RunContext, ToolCall, ToolSpec, parse_json_loose, retry


class OpenAICompat:
    supports_schema = True

    def __init__(self, model: str, base_url: str, api_key: str | None = None, key_env: str | None = None,
                 tools: bool = True, schema: bool = True, timeout: float = 300, max_tokens: int = 8192,
                 price_in: float = 0.0, price_out: float = 0.0, extra: dict | None = None):
        self.model = model
        self.name = model
        self.base_url = base_url.rstrip("/") + "/"
        self.api_key = api_key or (os.environ.get(key_env) if key_env else None)
        if key_env and not self.api_key:
            err = ModelError(f"{key_env} is not set: add it to skip_marker/.env or the environment")
            err.fatal = True
            raise err
        self.supports_tools = tools
        self.supports_schema = schema
        self.timeout = timeout
        self.max_tokens = max_tokens
        self.price = (price_in, price_out)          # USD per 1M tokens, for cost estimates only
        self.extra = extra or {}

    def _post(self, body: dict) -> dict:
        req = urllib.request.Request(self.base_url + "chat/completions", data=json.dumps(body).encode(),
                                     headers={"Content-Type": "application/json"}, method="POST")
        if self.api_key:
            req.add_header("Authorization", f"Bearer {self.api_key}")
        try:
            with urllib.request.urlopen(req, timeout=self.timeout) as r:
                return json.loads(r.read())
        except urllib.error.HTTPError as e:
            detail = e.read().decode(errors="replace")[:600]
            err = ModelError(f"HTTP {e.code} from {self.base_url}: {detail}")
            err.fatal = e.code in (400, 401, 403, 404)  # retrying won't help
            raise err from None
        except (urllib.error.URLError, TimeoutError, ConnectionError) as e:
            raise ModelError(f"cannot reach {self.base_url}: {e}") from None

    def chat(self, messages, tools: list[ToolSpec] | None = None, json_schema: dict | None = None,
             temperature: float | None = None, ctx: RunContext | None = None) -> Reply:
        body: dict = {"model": self.model, "messages": [self._msg(m) for m in messages],
                      "max_tokens": self.max_tokens, **self.extra}
        if temperature is not None:
            body["temperature"] = temperature
        if tools and self.supports_tools:
            body["tools"] = [{"type": "function", "function": {"name": t.name, "description": t.description,
                                                                "parameters": t.parameters}} for t in tools]
        if json_schema is not None:
            if self.supports_schema:
                body["response_format"] = {"type": "json_schema",
                                           "json_schema": {"name": "result", "schema": json_schema, "strict": True}}
            else:
                body["messages"][-1]["content"] += ("\n\nReply with only a JSON object matching this schema:\n"
                                                    + json.dumps(json_schema))

        data = retry(lambda: self._post(body), ctx)
        try:
            msg = data["choices"][0]["message"]
        except (KeyError, IndexError):
            raise ModelError(f"unexpected reply: {str(data)[:300]}") from None
        calls = []
        for tc in msg.get("tool_calls") or []:
            fn = tc.get("function", {})
            raw = fn.get("arguments") or "{}"
            try:
                args, bad = (raw if isinstance(raw, dict) else json.loads(raw)), None
            except ValueError:
                args, bad = {}, raw
            calls.append(ToolCall(tc.get("id") or f"call_{len(calls)}", fn.get("name", ""), args, bad))
        u = data.get("usage") or {}
        usage = {"input_tokens": u.get("prompt_tokens", 0), "output_tokens": u.get("completion_tokens", 0)}
        usage["cost_usd"] = (usage["input_tokens"] * self.price[0] + usage["output_tokens"] * self.price[1]) / 1e6
        reply = Reply(text=msg.get("content") or "", tool_calls=calls, usage=usage)
        if json_schema is not None:
            reply.data = parse_json_loose(reply.text)
        return reply

    @staticmethod
    def _msg(m: dict) -> dict:
        out = {"role": m["role"], "content": m.get("content") or ""}
        if m.get("tool_calls"):
            out["tool_calls"] = [{"id": c.id, "type": "function",
                                  "function": {"name": c.name, "arguments": c.bad_json or json.dumps(c.args)}}
                                 for c in m["tool_calls"]]
        if m["role"] == "tool":
            out["tool_call_id"] = m["tool_call_id"]
        return out
