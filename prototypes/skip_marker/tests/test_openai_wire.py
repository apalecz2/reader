"""The OpenAI-compatible adapter against a local mock server: request shape, tool-call round trip,
JSON schema mode, and error handling. Same wire format as Gemini's and Ollama's endpoints."""

from __future__ import annotations

import json
import threading
import unittest
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

from skip_marker.ai.base import ModelError, RunContext
from skip_marker.ai.doc import Doc
from skip_marker.ai.models.openai_compat import OpenAICompat
from skip_marker.ai.processors import ToolProcessor
from skip_marker.eval.synth import make


class Mock:
    def __init__(self):
        self.requests = []
        self.script = []
        self.srv = ThreadingHTTPServer(("127.0.0.1", 0), self._handler())
        threading.Thread(target=self.srv.serve_forever, daemon=True).start()
        self.url = f"http://127.0.0.1:{self.srv.server_address[1]}/v1"

    def _handler(mock):
        class H(BaseHTTPRequestHandler):
            def log_message(self, *a):
                pass

            def do_POST(self):
                body = json.loads(self.rfile.read(int(self.headers["Content-Length"])))
                mock.requests.append({"path": self.path, "auth": self.headers.get("Authorization"), "body": body})
                code, reply = mock.script.pop(0)(body) if mock.script else (200, _msg(content="ok"))
                data = json.dumps(reply).encode()
                self.send_response(code)
                self.send_header("Content-Type", "application/json")
                self.send_header("Content-Length", str(len(data)))
                self.end_headers()
                self.wfile.write(data)
        return H


def _msg(content=None, tool_calls=None):
    return {"choices": [{"message": {"role": "assistant", "content": content, "tool_calls": tool_calls}}],
            "usage": {"prompt_tokens": 100, "completion_tokens": 10}}


def _call(i, name, args, raw=None):
    return {"id": f"c{i}", "type": "function", "function": {"name": name, "arguments": raw or json.dumps(args)}}


class WireTest(unittest.TestCase):
    def setUp(self):
        self.mock = Mock()
        self.model = OpenAICompat("test-model", self.mock.url, api_key="k", price_in=1.0, price_out=2.0)

    def tearDown(self):
        self.mock.srv.shutdown()

    def test_tool_loop_round_trip(self):
        doc = Doc.from_json(make()[0])
        cap = next(b for b in doc.blocks if "Figure 2" in b.text)
        state = {"marked": False}

        def step(body):
            ids = {b.id for b in doc.blocks if f"#{b.id} " in body["messages"][1]["content"]}
            if cap.id in ids and not state["marked"]:
                state["marked"] = True
                return 200, _msg(tool_calls=[_call(1, "mark_skip", {"from": cap.id, "category": "caption", "reason": "c"}),
                                             _call(2, "mark_skip", {}, raw="{not json")])
            return 200, _msg(tool_calls=[_call(3, "done", {})])

        self.mock.script = [step] * 50
        props = ToolProcessor(self.model, window_chars=4000).propose(doc, {"categories": ["caption"]}, RunContext(), [])
        self.assertEqual([p.first_block for p in props], [cap.id])
        first = self.mock.requests[0]
        self.assertEqual(first["path"], "/v1/chat/completions")
        self.assertEqual(first["auth"], "Bearer k")
        self.assertEqual({t["function"]["name"] for t in first["body"]["tools"]},
                         {"mark_skip", "reword", "unmark", "view_blocks", "search", "list_marks", "done"})
        # the follow-up replays the assistant's tool calls and answers each by id
        follow = next(r["body"]["messages"] for r in self.mock.requests if any(m["role"] == "tool" for m in r["body"]["messages"]))
        tools = [m for m in follow if m["role"] == "tool"]
        self.assertEqual([m["tool_call_id"] for m in tools], ["c1", "c2"])
        self.assertIn("not valid JSON", tools[1]["content"])
        self.assertEqual(follow[2]["tool_calls"][1]["function"]["arguments"], "{not json")

    def test_json_schema_and_usage(self):
        self.mock.script = [lambda b: (200, _msg(content='```json\n{"marks": []}\n```'))]
        r = self.model.chat([{"role": "user", "content": "x"}], json_schema={"type": "object"})
        self.assertEqual(r.data, {"marks": []})
        self.assertEqual(self.mock.requests[0]["body"]["response_format"]["type"], "json_schema")
        self.assertAlmostEqual(r.usage["cost_usd"], (100 * 1 + 10 * 2) / 1e6)

    def test_client_errors_are_fatal(self):
        self.mock.script = [lambda b: (401, {"error": "bad key"})]
        with self.assertRaises(ModelError) as cm:
            self.model.chat([{"role": "user", "content": "x"}])
        self.assertTrue(cm.exception.fatal)
        self.assertEqual(len(self.mock.requests), 1)  # not retried


if __name__ == "__main__":
    unittest.main()
