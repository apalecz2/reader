"""Local speed-reader server for Mac. `python -m natural_voice_mac` then open http://127.0.0.1:8765"""

from __future__ import annotations

import argparse
import json
import logging
import threading
import uuid
from collections import OrderedDict
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from urllib.parse import parse_qs, urlparse

from natural_voice_mac.render import Rendered, render_chunk
from natural_voice_mac.text import Sentence, make_chunks, split_sentences
from natural_voice_mac.tts import MODELS_DIR, Tts

log = logging.getLogger("natural_voice_mac")
STATIC = Path(__file__).parent / "static"


class State:
    def __init__(self, args: argparse.Namespace) -> None:
        self.tts = Tts(args.models, prefer_gpu=not args.cpu, cpu_threads=args.threads)
        self.tts.load()
        self.default_voice = args.voice
        if self.default_voice not in self.tts.voices():
            raise SystemExit(f"unknown voice {self.default_voice!r}; choose from: {', '.join(self.tts.voices())}")
        self.lock = threading.Lock()  # one synth at a time; the ONNX session is shared
        self.docs: dict[str, tuple[list[Sentence], list[list[int]]]] = {}
        self.cache: OrderedDict[tuple, Rendered] = OrderedDict()

    def render(self, doc: str, ci: int, voice: str, speed: float, pause: int) -> Rendered:
        key = (doc, ci, voice, round(speed, 2), pause)
        with self.lock:
            hit = self.cache.get(key)
            if hit:
                self.cache.move_to_end(key)
                return hit
            sentences, chunks = self.docs[doc]
            r = render_chunk(self.tts, [sentences[i] for i in chunks[ci]], voice, speed, pause)
            self.cache[key] = r
            while len(self.cache) > 48:
                self.cache.popitem(last=False)
            log.info(
                "chunk %d: %.1fs audio in %.0f ms (%.1fx realtime)",
                ci, r.audio_s, r.synth_ms, r.audio_s / (r.synth_ms / 1000),
            )
            return r


def make_handler(state: State):
    class H(BaseHTTPRequestHandler):
        def log_message(self, *a):  # quiet
            pass

        def _send(self, code: int, body: bytes, ctype: str, extra: dict | None = None):
            self.send_response(code)
            self.send_header("Content-Type", ctype)
            self.send_header("Content-Length", str(len(body)))
            self.send_header("Cache-Control", "no-store")
            for k, v in (extra or {}).items():
                self.send_header(k, v)
            self.end_headers()
            self.wfile.write(body)

        def _json(self, obj, code: int = 200):
            self._send(code, json.dumps(obj).encode(), "application/json")

        def do_GET(self):
            u = urlparse(self.path)
            q = {k: v[0] for k, v in parse_qs(u.query).items()}
            try:
                if u.path == "/":
                    self._send(200, (STATIC / "index.html").read_bytes(), "text/html; charset=utf-8")
                elif u.path == "/api/voices":
                    self._json({"voices": state.tts.voices(), "default": state.default_voice,
                                "device": state.tts.device})
                elif u.path == "/api/chunk":
                    doc = q["doc"]
                    if doc not in state.docs:
                        return self._json({"error": "unknown doc"}, 404)
                    r = state.render(doc, int(q["i"]), q.get("voice", state.default_voice),
                                     float(q.get("speed", 1.0)), int(q.get("pause", 150)))
                    self._send(200, r.wav, "audio/wav", {
                        "X-Timings": json.dumps([[round(a, 3), round(b, 3)] for a, b in r.timings]),
                        "X-Synth-Ms": f"{r.synth_ms:.0f}",
                        "X-Audio-S": f"{r.audio_s:.3f}",
                        "Access-Control-Expose-Headers": "X-Timings, X-Synth-Ms, X-Audio-S",
                    })
                else:
                    self._send(404, b"not found", "text/plain")
            except (BrokenPipeError, ConnectionResetError):
                pass
            except Exception as e:  # surface to the UI instead of hanging the fetch
                log.exception("request failed")
                self._json({"error": str(e)}, 500)

        def do_POST(self):
            if urlparse(self.path).path != "/api/doc":
                return self._send(404, b"not found", "text/plain")
            n = int(self.headers.get("Content-Length", 0))
            text = json.loads(self.rfile.read(n) or b"{}").get("text", "")
            sentences = split_sentences(text)
            if not sentences:
                return self._json({"error": "no readable text"}, 400)
            chunks = make_chunks(sentences)
            doc = uuid.uuid4().hex[:10]
            state.docs[doc] = (sentences, chunks)
            self._json({
                "doc": doc,
                "sentences": [{"t": s.text, "p": s.para_end} for s in sentences],
                "chunks": chunks,
                "words": sum(len(s.text.split()) for s in sentences),
            })

    return H


def main() -> None:
    ap = argparse.ArgumentParser(prog="natural_voice_mac")
    ap.add_argument("--port", type=int, default=8765)
    ap.add_argument("--cpu", action="store_true", help="force CPU-only (skip CoreML)")
    ap.add_argument("--threads", type=int, default=4, help="CPU threads (also used for CoreML fallback ops)")
    ap.add_argument("--voice", default="af_heart", help="default voice")
    ap.add_argument("--models", default=str(MODELS_DIR), help="directory holding the Kokoro files")
    args = ap.parse_args()
    logging.basicConfig(level=logging.INFO, format="%(asctime)s %(message)s", datefmt="%H:%M:%S")
    state = State(args)
    state.tts.synthesize_sync("Ready.", state.default_voice)  # pay graph-optimisation cost up front
    srv = ThreadingHTTPServer(("127.0.0.1", args.port), make_handler(state))
    log.info("Reader on %s - open http://127.0.0.1:%d", state.tts.device, args.port)
    try:
        srv.serve_forever()
    except KeyboardInterrupt:
        pass
