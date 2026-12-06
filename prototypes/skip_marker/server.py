"""Skip Marker server: the review UI plus the processing pipeline.

    python -m skip_marker            # then open http://127.0.0.1:8766

The browser parses the book and posts its blocks; processing runs in a background
thread and streams progress and proposals back over Server-Sent Events.
"""

from __future__ import annotations

import argparse
import json
import logging
import mimetypes
import threading
import traceback
import uuid
import webbrowser
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from urllib.parse import parse_qs, urlparse

from . import config
from .ai import rules
from .ai.base import Cancelled, ModelError, RunContext
from .ai.doc import Doc
from .ai.prompts import CATEGORIES, DEFAULT_INSTRUCTIONS, DEFAULT_ON, REPLACE, USER_ONLY
from .process import known_from_client, run_pipeline

log = logging.getLogger("skip_marker")
HERE = Path(__file__).resolve().parent
WEB = HERE / "web"
CACHE = HERE / "cache"
MAX_BODY = 200 * 1024 * 1024


class Run:
    def __init__(self, rid: str):
        self.id = rid
        self.events: list[dict] = []
        self.cv = threading.Condition()
        self.done = False
        self.ctx = RunContext(on_event=self.push)

    def push(self, e: dict) -> None:
        with self.cv:
            self.events.append(e)
            self.cv.notify_all()

    def finish(self) -> None:
        with self.cv:
            self.done = True
            self.cv.notify_all()


class State:
    def __init__(self):
        self.docs: dict[str, Doc] = {}
        self.runs: dict[str, Run] = {}
        self.lock = threading.Lock()

    def doc(self, fp: str) -> Doc:
        if fp not in self.docs:
            f = CACHE / f"{fp[:32]}.blocks.json"
            if not f.is_file():
                raise KeyError("unknown document; send its blocks first")
            self.docs[fp] = Doc.load(f)
        return self.docs[fp]

    def put_doc(self, data: dict) -> Doc:
        doc = Doc.from_json(data)
        if not doc.fingerprint or not doc.blocks:
            raise ValueError("blocks need a fingerprint and at least one block")
        CACHE.mkdir(exist_ok=True)
        (CACHE / f"{doc.fingerprint[:32]}.blocks.json").write_text(json.dumps(data))
        self.docs[doc.fingerprint] = doc
        return doc

    def start(self, req: dict) -> Run:
        doc = self.doc(req["fingerprint"])
        prefs = req.get("prefs") or {"categories": DEFAULT_ON}
        provider = req.get("provider") or None
        reviewer = req.get("reviewer") or None
        names = config.profiles()
        for n in (provider, reviewer):
            if n and n not in names:
                raise ValueError(f"unknown provider {n!r}")
        run = Run(uuid.uuid4().hex[:12])
        with self.lock:
            self.runs[run.id] = run

        def work():
            ctx = run.ctx
            try:
                props = run_pipeline(doc, prefs, ctx, provider=provider, reviewer=reviewer,
                                     votes=max(1, min(7, int(req.get("votes", 1)))),
                                     use_rules=bool(req.get("rules", True)),
                                     known=known_from_client(doc, req.get("known")),
                                     review_rules=bool(req.get("reviewRules")))
                ctx.emit("final", marks=[p.to_json(doc) for p in props], usage=ctx.usage)
            except Cancelled:
                ctx.emit("cancelled")
            except ModelError as e:
                ctx.emit("error", msg=str(e))
            except Exception as e:  # surface to the UI
                log.error("run failed\n%s", traceback.format_exc())
                ctx.emit("error", msg=f"{type(e).__name__}: {e}")
            finally:
                run.finish()

        threading.Thread(target=work, name=f"run-{run.id}", daemon=True).start()
        return run


def make_handler(state: State):
    class H(BaseHTTPRequestHandler):
        protocol_version = "HTTP/1.1"

        def log_message(self, *a):
            pass

        def _send(self, code: int, body: bytes, ctype: str, cache: str = "no-store"):
            self.send_response(code)
            self.send_header("Content-Type", ctype)
            self.send_header("Content-Length", str(len(body)))
            self.send_header("Cache-Control", cache)
            self.end_headers()
            self.wfile.write(body)

        def _json(self, obj, code: int = 200):
            self._send(code, json.dumps(obj).encode(), "application/json")

        def _body(self) -> dict:
            n = int(self.headers.get("Content-Length", 0))
            if n > MAX_BODY:
                raise ValueError("request too large")
            return json.loads(self.rfile.read(n) or b"{}")

        def do_GET(self):
            u = urlparse(self.path)
            path = u.path
            try:
                if path == "/api/providers":
                    out = []
                    for name, p in config.profiles().items():
                        ok, why = config.readiness(p)
                        out.append({"name": name, "type": p.get("type"), "model": p.get("model"),
                                    "strategy": p.get("strategy", "json"), "note": p.get("note", ""),
                                    "ready": ok, "why": why})
                    return self._json(out)
                if path == "/api/categories":
                    return self._json({"categories": [{"id": k, "label": v[0], "help": v[1], "replace": k in REPLACE,
                                                       "userOnly": k in USER_ONLY}
                                                      for k, v in CATEGORIES.items()], "defaults": DEFAULT_ON,
                                       "instructions": DEFAULT_INSTRUCTIONS})
                if path.startswith("/api/runs/") and path.endswith("/events"):
                    return self._events(path.split("/")[3], int(parse_qs(u.query).get("from", ["0"])[0]))
                rel = "index.html" if path in ("/", "") else path.lstrip("/")
                f = (WEB / rel).resolve()
                if WEB not in f.parents or not f.is_file():
                    return self._send(404, b"not found", "text/plain")
                ctype = mimetypes.guess_type(f.name)[0] or "application/octet-stream"
                if ctype.startswith("text/") or ctype.endswith("javascript"):
                    ctype += "; charset=utf-8"
                self._send(200, f.read_bytes(), ctype, cache="max-age=86400" if rel.startswith("lib/") else "no-cache")
            except (BrokenPipeError, ConnectionResetError):
                pass

        def _events(self, rid: str, start: int):
            run = state.runs.get(rid)
            if not run:
                return self._json({"error": "unknown run"}, 404)
            self.send_response(200)
            self.send_header("Content-Type", "text/event-stream")
            self.send_header("Cache-Control", "no-store")
            self.send_header("Connection", "close")
            self.end_headers()
            self.close_connection = True
            try:  # EventSource reconnects send the last id they saw
                start = max(start, int(self.headers.get("Last-Event-ID") or 0))
            except ValueError:
                pass
            i = start
            while True:
                with run.cv:
                    while i >= len(run.events) and not run.done:
                        if not run.cv.wait(timeout=15):
                            break
                    batch = run.events[i:]
                    finished = run.done and i + len(batch) >= len(run.events)
                if batch:
                    for e in batch:
                        i += 1
                        self.wfile.write(f"id: {i}\ndata: {json.dumps(e)}\n\n".encode())
                else:
                    self.wfile.write(b": keepalive\n\n")
                self.wfile.flush()
                if finished:
                    self.wfile.write(b"event: end\ndata: {}\n\n")
                    self.wfile.flush()
                    return

        def do_POST(self):
            path = urlparse(self.path).path
            try:
                if path == "/api/blocks":
                    doc = state.put_doc(self._body())
                    return self._json({"fingerprint": doc.fingerprint, "blocks": len(doc.blocks)})
                if path == "/api/rules":
                    req = self._body()
                    doc = state.doc(req["fingerprint"])
                    found = rules.run(doc, req.get("prefs") or {"categories": DEFAULT_ON})
                    return self._json({"marks": [p.to_json(doc) for p in found]})
                if path == "/api/process":
                    run = state.start(self._body())
                    return self._json({"run": run.id})
                if path.startswith("/api/runs/") and path.endswith("/cancel"):
                    run = state.runs.get(path.split("/")[3])
                    if run:
                        run.ctx.cancel.set()
                    return self._json({"ok": bool(run)})
                return self._send(404, b"not found", "text/plain")
            except (BrokenPipeError, ConnectionResetError):
                pass
            except KeyError as e:
                self._json({"error": str(e).strip("'\"")}, 404)
            except (ValueError, TypeError) as e:
                self._json({"error": str(e)}, 400)
            except Exception as e:
                log.exception("request failed")
                self._json({"error": str(e)}, 500)

    return H


def main() -> None:
    ap = argparse.ArgumentParser(prog="skip_marker", description="Mark text to skip in EPUB/PDF books, then review it")
    ap.add_argument("--port", type=int, default=8766)
    ap.add_argument("--open", action="store_true", help="open the UI in the default browser")
    args = ap.parse_args()
    logging.basicConfig(level=logging.INFO, format="%(asctime)s %(message)s", datefmt="%H:%M:%S")
    config.load_env()
    config.profiles()  # creates providers.json on first run
    srv = ThreadingHTTPServer(("127.0.0.1", args.port), make_handler(State()))
    srv.daemon_threads = True
    url = f"http://127.0.0.1:{args.port}"
    log.info("Skip Marker on %s (providers: %s)", url, config.PROFILES_FILE)
    if args.open:
        threading.Timer(0.3, lambda: webbrowser.open(url)).start()
    try:
        srv.serve_forever()
    except KeyboardInterrupt:
        pass
