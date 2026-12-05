"""Claude Code in print mode (`claude -p`): uses the person's Claude subscription, no API key.

The whole conversation is flattened into one prompt on stdin. Claude Code's built-in tools are
turned off (`--tools ""`), its default system prompt is replaced, and structured output comes from
`--json-schema`. It runs in an empty temporary directory so no project files or CLAUDE.md load.
Tool calling isn't offered: with a whole book in context it isn't needed (see WholeDocProcessor).
"""

from __future__ import annotations

import json
import shutil
import subprocess
import tempfile
import time

from ..base import Cancelled, ModelError, Reply, RunContext, ToolSpec, parse_json_loose


class ClaudeCli:
    supports_tools = False
    supports_schema = True

    def __init__(self, model: str = "sonnet", binary: str = "claude", timeout: float = 1800,
                 max_budget_usd: float | None = None, effort: str | None = None):
        self.model = model
        self.name = f"claude-cli:{model}"
        self.binary = binary
        self.timeout = timeout
        self.max_budget_usd = max_budget_usd
        self.effort = effort

    @staticmethod
    def available(binary: str = "claude") -> bool:
        return shutil.which(binary) is not None

    def chat(self, messages, tools: list[ToolSpec] | None = None, json_schema: dict | None = None,
             temperature: float | None = None, ctx: RunContext | None = None) -> Reply:
        if not self.available(self.binary):
            err = ModelError(f"'{self.binary}' was not found on PATH (install Claude Code and sign in)")
            err.fatal = True
            raise err
        system = "\n\n".join(m["content"] for m in messages if m["role"] == "system")
        convo = [m for m in messages if m["role"] != "system"]
        if len(convo) == 1:
            prompt = convo[0]["content"]
        else:
            prompt = "\n\n".join(f"<{m['role']}>\n{m.get('content') or ''}\n</{m['role']}>" for m in convo)
        cmd = [self.binary, "-p", "--output-format", "json", "--tools", "", "--no-session-persistence",
               "--strict-mcp-config", "--model", self.model]
        if system:
            cmd += ["--system-prompt", system]
        if json_schema is not None:
            cmd += ["--json-schema", json.dumps(json_schema)]
        if self.max_budget_usd:
            cmd += ["--max-budget-usd", str(self.max_budget_usd)]
        if self.effort:
            cmd += ["--effort", self.effort]

        with tempfile.TemporaryDirectory(prefix="skip_marker_") as cwd:
            proc = subprocess.Popen(cmd, cwd=cwd, stdin=subprocess.PIPE, stdout=subprocess.PIPE,
                                    stderr=subprocess.PIPE, text=True)
            try:
                proc.stdin.write(prompt)
                proc.stdin.close()
            except BrokenPipeError:
                pass
            start = time.time()
            while proc.poll() is None:
                if ctx and ctx.cancel.is_set():
                    proc.kill()
                    raise Cancelled()
                if time.time() - start > self.timeout:
                    proc.kill()
                    raise ModelError(f"claude -p took longer than {self.timeout:.0f}s")
                time.sleep(0.25)
            out, err = proc.stdout.read(), proc.stderr.read()

        try:
            res = json.loads(out)
        except ValueError:
            raise ModelError(f"claude -p failed (exit {proc.returncode}): {(err or out)[:500]}") from None
        if res.get("is_error"):
            raise ModelError(f"claude -p error: {res.get('result') or res.get('subtype')}")
        usage = res.get("usage") or {}
        reply = Reply(
            text=res.get("result") or "",
            usage={"input_tokens": usage.get("input_tokens", 0) + usage.get("cache_read_input_tokens", 0)
                   + usage.get("cache_creation_input_tokens", 0),
                   "output_tokens": usage.get("output_tokens", 0),
                   # list price of the tokens used; a subscription doesn't bill this
                   "cost_usd": res.get("total_cost_usd", 0.0)},
        )
        if json_schema is not None:
            reply.data = res.get("structured_output")
            if reply.data is None:
                reply.data = parse_json_loose(reply.text)
        return reply
