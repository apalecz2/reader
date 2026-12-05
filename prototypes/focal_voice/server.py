"""Focal Voice server: the focal reader UI plus local Kokoro speech.

    python -m focal_voice            # then open http://127.0.0.1:8765

The page loads at once. Kokoro loads in the background (status at /api/status), so
the reader is usable straight away, with browser voices until the natural voice is ready.

Keeping playback smooth:
* One synthesis runs at a time (the ONNX session is shared and already uses every
  useful core). Waiting requests are served by priority: the segment the listener
  needs *now* goes before prefetches.
* Each request carries the client's generation number. When the reader jumps, the
  generation goes up and queued requests from before the jump are dropped
  (HTTP 409) without being synthesized.
* Finished segments go in an LRU cache sized to the machine's memory, so re-reading
  a passage or pausing and resuming doesn't synthesize again.
"""

from __future__ import annotations

import argparse
import heapq
import io
import itertools
import json
import logging
import mimetypes
import threading
import time
import wave
import webbrowser
from collections import OrderedDict
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from urllib.parse import urlparse

import numpy as np

from focal_voice import platform_opt
from focal_voice.tts import SAMPLE_RATE, Segment, Tts, find_models

log = logging.getLogger("focal_voice")
WEB = Path(__file__).resolve().parent / "web"
MAX_WORDS = 120          # per request; the client sends ~sentence-sized segments
SPEED_MIN, SPEED_MAX = 0.5, 2.0


class Stale(Exception):
    """The client has moved on; this request no longer matters."""


class Scheduler:
    """Run one job at a time, lowest priority number first, dropping stale generations."""

    def __init__(self) -> None:
        self.cv = threading.Condition()
        self.busy = False
        self.waiting: list[tuple[int, int, object]] = []
        self.seq = itertools.count()
        self.latest: dict[str, int] = {}

    def _stale(self, sid: str, gen: int) -> bool:
        return gen < self.latest.get(sid, gen)

    def run(self, sid: str, gen: int, prio: int, fn):
        ticket = object()
        with self.cv:
            if self._stale(sid, gen):
                raise Stale
            if gen > self.latest.get(sid, -1):
                self.latest[sid] = gen
                self.cv.notify_all()  # wake waiters so stale ones can bail out
            heapq.heappush(self.waiting, (prio, next(self.seq), ticket))
            while True:
                if self._stale(sid, gen):
                    self.waiting = [w for w in self.waiting if w[2] is not ticket]
                    heapq.heapify(self.waiting)
                    self.cv.notify_all()
                    raise Stale
                if not self.busy and self.waiting[0][2] is ticket:
                    heapq.heappop(self.waiting)
                    self.busy = True
                    break
                self.cv.wait(0.5)
        try:
            return fn()
        finally:
            with self.cv:
                self.busy = False
                self.cv.notify_all()


class State:
    def __init__(self, args: argparse.Namespace) -> None:
        self.args = args
        self.models_dir = find_models(args.models)
        self.tts = Tts(self.models_dir, force_provider=None if args.provider == "auto" else args.provider,
                       threads=args.threads, rebench=args.rebench)
        self.default_voice = args.voice
        self.status = "loading"
        self.error = ""
        self.sched = Scheduler()
        self.cache: OrderedDict[tuple, tuple[bytes, Segment]] = OrderedDict()
        self.cache_lock = threading.Lock()
        ram = self.tts.machine.ram_gb or 8
        # ~250 KB per cached segment: 64 on small machines, up to 256 on big ones
        self.cache_max = int(max(64, min(256, ram * 12)))
        self.rtf = 0.0  # smoothed realtime multiple of recent synthesis
        self.served = 0

    def load(self) -> None:
        try:
            self.tts.load(self.default_voice)
            # start the running estimate from the benchmark, so one slow early segment
            # (say, while the browser is busy starting up) doesn't skew the client's plan
            self.rtf = float(self.tts.bench.get(self.tts.provider, 0.0))
            self.status = "ready"
        except SystemExit as e:
            self.status, self.error = "error", str(e)
        except Exception as e:  # missing model files, broken install…
            log.exception("TTS failed to load")
            self.status, self.error = "error", str(e)

    def info(self) -> dict:
        t = self.tts
        return {
            "status": self.status, "error": self.error,
            "device": t.device, "provider": t.provider, "bench": t.bench,
            "machine": platform_opt.describe(t.machine), "os": t.machine.os, "threads": t.threads,
            "voices": t.voices(), "default": self.default_voice,
            "rtf": round(self.rtf, 2), "load_s": round(t.load_s, 1),
            "accel_failures": t.accel_failures, "sample_rate": SAMPLE_RATE,
            "timings": "exact" if t.timed else "estimated",
        }

    def synth(self, req: dict) -> tuple[bytes, Segment, bool]:
        words = [str(w)[:80] for w in req.get("words", [])][:MAX_WORDS]
        voice = req.get("voice") or self.default_voice
        if voice not in self.tts.voices():
            raise ValueError(f"unknown voice {voice!r}")
        speed = round(min(SPEED_MAX, max(SPEED_MIN, float(req.get("speed", 1.0)))), 2)
        gap = int(min(2000, max(0, float(req.get("gap", 150)))))
        key = (tuple(words), voice, speed, gap)
        with self.cache_lock:
            hit = self.cache.get(key)
            if hit:
                self.cache.move_to_end(key)
                return hit[0], hit[1], True

        def work():
            with self.cache_lock:  # someone else may have made it while we queued
                hit = self.cache.get(key)
            if hit:
                return hit
            seg = self.tts.synth_segment(words, voice, speed, gap)
            wav = to_wav(seg.audio)
            if seg.synth_ms > 0 and seg.speech_s > 1.0:  # very short inputs are overhead-dominated
                r = seg.speech_s / (seg.synth_ms / 1000)
                self.rtf = r if not self.rtf else self.rtf + 0.2 * (r - self.rtf)
            with self.cache_lock:
                self.cache[key] = (wav, seg)
                while len(self.cache) > self.cache_max:
                    self.cache.popitem(last=False)
            return wav, seg

        wav, seg = self.sched.run(str(req.get("sid", "")), int(req.get("gen", 0)), int(req.get("prio", 1)), work)
        self.served += 1
        if self.args.verbose:
            log.info("segment: %d words, %.1fs audio in %.0f ms", len(words), seg.audio_s, seg.synth_ms)
        return wav, seg, False


def to_wav(a: np.ndarray) -> bytes:
    pcm = (np.clip(a, -1.0, 1.0) * 32767).astype("<i2")
    buf = io.BytesIO()
    with wave.open(buf, "wb") as w:
        w.setnchannels(1)
        w.setsampwidth(2)
        w.setframerate(SAMPLE_RATE)
        w.writeframes(pcm.tobytes())
    return buf.getvalue()


def make_handler(state: State):
    class H(BaseHTTPRequestHandler):
        protocol_version = "HTTP/1.1"  # keep-alive: no new connection per segment

        def log_message(self, *a):  # quiet
            pass

        def _cors(self) -> dict:
            # Allow the page opened straight from disk (file:// sends Origin: null).
            # Other websites get no CORS headers, so they can't use the voice server.
            return {"Access-Control-Allow-Origin": "null"} if self.headers.get("Origin") == "null" else {}

        def _send(self, code: int, body: bytes, ctype: str, extra: dict | None = None, cache: str = "no-store"):
            self.send_response(code)
            self.send_header("Content-Type", ctype)
            self.send_header("Content-Length", str(len(body)))
            self.send_header("Cache-Control", cache)
            for k, v in {**self._cors(), **(extra or {})}.items():
                self.send_header(k, v)
            self.end_headers()
            self.wfile.write(body)

        def _json(self, obj, code: int = 200):
            self._send(code, json.dumps(obj).encode(), "application/json")

        def do_GET(self):
            path = urlparse(self.path).path
            try:
                if path == "/api/status":
                    return self._json(state.info())
                rel = "index.html" if path in ("/", "") else path.lstrip("/")
                f = (WEB / rel).resolve()
                if WEB not in f.parents or not f.is_file():
                    return self._send(404, b"not found", "text/plain")
                ctype = mimetypes.guess_type(f.name)[0] or "application/octet-stream"
                if ctype.startswith("text/") or ctype.endswith("javascript"):
                    ctype += "; charset=utf-8"
                # vendored libraries never change; app files revalidate so edits show up
                self._send(200, f.read_bytes(), ctype, cache="max-age=86400" if rel.startswith("lib/") else "no-cache")
            except (BrokenPipeError, ConnectionResetError):
                pass

        def do_POST(self):
            if urlparse(self.path).path != "/api/synth":
                return self._send(404, b"not found", "text/plain")
            try:
                n = int(self.headers.get("Content-Length", 0))
                req = json.loads(self.rfile.read(n) or b"{}")
                if state.status != "ready":
                    return self._json({"error": f"voice is {state.status}", "detail": state.error}, 503)
                wav, seg, cached = state.synth(req)
                self._send(200, wav, "audio/wav", {
                    "X-Starts": json.dumps([round(s, 3) for s in seg.starts]),
                    "X-Speech-S": f"{seg.speech_s:.3f}",
                    "X-Audio-S": f"{seg.audio_s:.3f}",
                    "X-Synth-Ms": f"{seg.synth_ms:.0f}",
                    "X-Cached": "1" if cached else "0",
                    "X-Rtf": f"{state.rtf:.2f}",
                    "X-Timing": "exact" if seg.exact else "estimated",
                    "Access-Control-Expose-Headers": "X-Starts, X-Speech-S, X-Audio-S, X-Synth-Ms, X-Cached, X-Rtf, X-Timing",
                })
            except Stale:
                self._json({"error": "stale"}, 409)
            except (BrokenPipeError, ConnectionResetError):
                pass
            except (ValueError, KeyError, TypeError) as e:
                self._json({"error": str(e)}, 400)
            except Exception as e:  # surface to the UI instead of hanging the fetch
                log.exception("synthesis failed")
                self._json({"error": str(e)}, 500)

    return H


def main() -> None:
    ap = argparse.ArgumentParser(prog="focal_voice", description="Focal reader with local Kokoro voices")
    ap.add_argument("--port", type=int, default=8765)
    ap.add_argument("--provider", default="auto", choices=["auto", "cpu", "coreml", "cuda", "directml"],
                    help="ONNX Runtime provider (default: benchmark once, then use the fastest)")
    ap.add_argument("--cpu", action="store_true", help="same as --provider cpu")
    ap.add_argument("--threads", type=int, default=None, help="CPU threads (default: tuned to this machine)")
    ap.add_argument("--rebench", action="store_true", help="re-time the providers instead of using the cached choice")
    ap.add_argument("--voice", default="af_heart", help="default natural voice")
    ap.add_argument("--models", default=None, help="directory holding the Kokoro files")
    ap.add_argument("--open", action="store_true", help="open the reader in the default browser")
    ap.add_argument("--verbose", action="store_true", help="log every synthesized segment")
    args = ap.parse_args()
    if args.cpu:
        args.provider = "cpu"
    logging.basicConfig(level=logging.INFO, format="%(asctime)s %(message)s", datefmt="%H:%M:%S")

    state = State(args)
    log.info("machine: %s", platform_opt.describe(state.tts.machine))
    threading.Thread(target=state.load, name="tts-load", daemon=True).start()
    srv = ThreadingHTTPServer(("127.0.0.1", args.port), make_handler(state))
    srv.daemon_threads = True
    url = f"http://127.0.0.1:{args.port}"
    log.info("Focal Voice on %s (natural voice loading in the background)", url)
    if args.open:
        threading.Timer(0.3, lambda: webbrowser.open(url)).start()
    try:
        srv.serve_forever()
    except KeyboardInterrupt:
        pass
