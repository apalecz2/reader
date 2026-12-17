"""Reader voice server: Kokoro with exact word timings, as a light fallback.

The browser runs Kokoro itself where WebGPU is available; this server is for devices that
can't. It runs on a shared home server with no GPU, so it stays out of the way:

* Nothing loads at start. The first /api/synth starts the model (503 while it loads; the
  client retries), and /api/status says "idle" until then.
* The model runs in a child process, which is stopped after --unload-after seconds with no
  requests. Ending the process gives all of its memory (about 1-2 GB) back to the system.
* The child uses --threads threads (2 by default) at a lower priority (nice 10), one
  synthesis at a time. When more than --queue requests wait, new ones get 503.
* Finished segments are kept in a small cache here, so replaying doesn't wake the model.

API (the focal_voice API, reusing the prototype's engine as is: prototypes/focal_voice):

    GET  /api/status   {status: idle|loading|ready|error, voices, default, device, rtf, ...}
    POST /api/synth    {words, voice, speed, gap, sid, gen, prio} -> WAV + X-Starts...

Run (needs the focal_voice requirements):

    python3 workers/voice/server.py [--port 8765] [--host 127.0.0.1] [--unload-after 120] [--threads 2]

The reader server proxies /voice-api to it (READER_VOICE_URL), and so does the web app's
dev server, so no CORS setup is needed. --allow-origin lists other origins that may call it.
"""
from __future__ import annotations

import argparse
import json
import logging
import multiprocessing as mp
import os
import sys
import threading
import time
from collections import OrderedDict
from http.server import ThreadingHTTPServer
from pathlib import Path
from urllib.parse import urlparse

ROOT = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(ROOT / "prototypes"))

from focal_voice.server import MAX_WORDS, SPEED_MAX, SPEED_MIN, Scheduler, Stale, make_handler  # noqa: E402
from focal_voice.tts import SAMPLE_RATE, VOICES_FILE, find_models  # noqa: E402

log = logging.getLogger("reader-voice")
CACHE_MAX = 64  # segments (~250 KB each)


class NotReady(Exception):
    """The model isn't loaded (it is loading now): the client retries."""


class Busy(Exception):
    """Too many requests are waiting."""


class BadRequest(Exception):
    pass


# ------------------------------------------------------------------ the child process

def child_main(conn, opts: dict) -> None:
    """Load Kokoro and serve synthesis requests from the parent until told to stop."""
    if hasattr(os, "nice") and opts.get("nice"):
        try:
            os.nice(opts["nice"])
        except OSError:
            pass
    logging.basicConfig(level=logging.INFO, format="%(asctime)s [voice child] %(message)s", datefmt="%H:%M:%S")
    from focal_voice.server import State  # the heavy imports happen here, not in the parent

    state = State(argparse.Namespace(**opts))
    state.load()
    if state.status != "ready":
        conn.send(("error", state.error or "the voice failed to load"))
        return
    conn.send(("ready", state.info()))
    while True:
        try:
            msg = conn.recv()
        except (EOFError, OSError):
            return
        if msg[0] == "stop":
            return
        try:
            wav, seg, _ = state.synth(msg[1])
            conn.send(("ok", wav, {"starts": seg.starts, "speech_s": seg.speech_s, "audio_s": seg.audio_s,
                                   "synth_ms": seg.synth_ms, "exact": seg.exact}, state.rtf))
        except (ValueError, KeyError, TypeError) as e:
            conn.send(("bad", str(e)))
        except Exception as e:  # noqa: BLE001 (reported to the client)
            logging.exception("synthesis failed")
            conn.send(("fail", str(e)))


# ------------------------------------------------------------------ the parent

def voice_names(models: Path) -> list[str]:
    """Voice ids from the voices file (an .npz), without loading the model."""
    try:
        import numpy as np
        with np.load(models / VOICES_FILE, allow_pickle=False) as z:
            return sorted(z.files)
    except Exception:  # noqa: BLE001 (missing file: the child will say why)
        return []


class Voice:
    """The model's lifecycle in a child process, and the queue in front of it."""

    def __init__(self, args: argparse.Namespace) -> None:
        self.args = args
        self.opts = {"models": args.models, "provider": args.provider, "threads": args.threads, "rebench": args.rebench,
                     "voice": args.voice, "verbose": args.verbose, "cpu": False, "open": False, "nice": args.nice}
        self.voices = voice_names(find_models(args.models))
        self.status = "idle"
        self.error = ""
        self.info: dict = {}        # from the last load (device, provider, ...)
        self.rtf = 0.0
        self.sched = Scheduler()
        self.proc: mp.process.BaseProcess | None = None
        self.conn = None
        self.lock = threading.Lock()  # status, proc and conn
        self.last_used = time.monotonic()
        self.failed_at = 0.0
        self.cache: OrderedDict[tuple, tuple[bytes, dict]] = OrderedDict()
        self.cache_lock = threading.Lock()
        threading.Thread(target=self._reaper, name="voice-reaper", daemon=True).start()

    # -------------------------------------------------- status
    def status_json(self) -> dict:
        return {
            **self.info, "status": self.status, "error": self.error,
            "voices": self.info.get("voices") or self.voices, "default": self.args.voice,
            "rtf": round(self.rtf, 2), "sample_rate": SAMPLE_RATE, "timings": "exact",
            "unload_after_s": self.args.unload_after, "threads": self.args.threads,
        }

    # -------------------------------------------------- loading and unloading
    def wake(self) -> None:
        """Start loading the model, unless it is loaded, loading, or failed a moment ago."""
        with self.lock:
            if self.status in ("loading", "ready"):
                return
            if self.status == "error" and time.monotonic() - self.failed_at < 30:
                return
            self.status, self.error = "loading", ""
            self.last_used = time.monotonic()
        threading.Thread(target=self._load, name="voice-load", daemon=True).start()

    def _load(self) -> None:
        ctx = mp.get_context("spawn")
        parent, child = ctx.Pipe()
        proc = ctx.Process(target=child_main, args=(child, self.opts), name="reader-voice-model", daemon=True)
        t0 = time.monotonic()
        proc.start()
        child.close()
        log.info("loading the voice (process %d, %d threads)", proc.pid, self.args.threads)
        try:
            if not parent.poll(self.args.load_timeout):
                raise RuntimeError(f"the voice took over {self.args.load_timeout}s to load")
            msg = parent.recv()
        except Exception as e:  # noqa: BLE001
            msg = ("error", str(e) or "the voice process ended while loading")
        if msg[0] != "ready":
            proc.terminate()
            proc.join(5)
            with self.lock:
                self.status, self.error, self.failed_at = "error", str(msg[1]), time.monotonic()
            log.error("the voice failed to load: %s", msg[1])
            return
        with self.lock:
            self.proc, self.conn, self.info = proc, parent, msg[1]
            self.rtf = self.rtf or float(msg[1].get("rtf") or 0)
            self.status = "ready"
            self.last_used = time.monotonic()
        log.info("voice ready on %s in %.1fs", msg[1].get("device"), time.monotonic() - t0)

    def unload(self, why: str) -> None:
        with self.lock:
            proc, conn = self.proc, self.conn
            self.proc = self.conn = None
            if self.status == "ready":
                self.status = "idle"
        if not proc:
            return
        try:
            conn.send(("stop",))
        except (OSError, ValueError):
            pass
        proc.join(10)
        if proc.is_alive():
            proc.terminate()
            proc.join(5)
        log.info("voice unloaded (%s)", why)

    def _reaper(self) -> None:
        while True:
            time.sleep(min(5.0, max(0.5, self.args.unload_after / 4)))
            if self.status != "ready":
                continue
            if self.proc is not None and not self.proc.is_alive():
                self.unload("the voice process ended")
                continue
            with self.sched.cv:  # nothing running or waiting while it stops
                idle = not self.sched.busy and not self.sched.waiting
                if idle and time.monotonic() - self.last_used > self.args.unload_after:
                    self.unload(f"no requests for {self.args.unload_after:.0f}s")

    # -------------------------------------------------- synthesis
    def synth(self, req: dict) -> tuple[bytes, dict, bool]:
        words = [str(w)[:80] for w in req.get("words", [])][:MAX_WORDS]
        voice = req.get("voice") or self.args.voice
        if self.voices and voice not in self.voices:
            raise BadRequest(f"unknown voice {voice!r}")
        speed = round(min(SPEED_MAX, max(SPEED_MIN, float(req.get("speed", 1.0)))), 2)
        gap = int(min(2000, max(0, float(req.get("gap", 150)))))
        key = (tuple(words), voice, speed, gap)
        with self.cache_lock:
            hit = self.cache.get(key)
            if hit:
                self.cache.move_to_end(key)
                return hit[0], hit[1], True
        self.last_used = time.monotonic()
        if self.status != "ready":
            self.wake()
            raise NotReady(self.status)
        if len(self.sched.waiting) >= self.args.queue:
            raise Busy

        def work():
            with self.lock:
                conn = self.conn
            if conn is None:  # unloaded while this waited
                self.wake()
                raise NotReady("loading")
            try:
                conn.send(("synth", {"words": words, "voice": voice, "speed": speed, "gap": gap}))
                msg = conn.recv()
            except (EOFError, OSError) as e:
                self.unload("the voice process ended")
                raise NotReady("loading") from e
            finally:
                self.last_used = time.monotonic()
            if msg[0] == "bad":
                raise BadRequest(msg[1])
            if msg[0] != "ok":
                raise RuntimeError(msg[1])
            return msg[1], msg[2], msg[3]

        wav, seg, rtf = self.sched.run(str(req.get("sid", "")), int(req.get("gen", 0)), int(req.get("prio", 1)), work)
        self.rtf = rtf or self.rtf
        with self.cache_lock:
            self.cache[key] = (wav, seg)
            while len(self.cache) > CACHE_MAX:
                self.cache.popitem(last=False)
        return wav, seg, False


def handler(voice: Voice, origins: set[str]):
    base = make_handler(None)  # only its response helpers are used

    class H(base):  # type: ignore[valid-type, misc]
        def _cors(self) -> dict:
            origin = self.headers.get("Origin")
            if origin and (origin in origins or "*" in origins):
                return {"Access-Control-Allow-Origin": origin, "Vary": "Origin"}
            return {}

        def do_OPTIONS(self):  # noqa: N802 (preflight, should a client send one)
            self._send(204, b"", "text/plain", {
                "Access-Control-Allow-Methods": "GET, POST", "Access-Control-Allow-Headers": "Content-Type",
                "Access-Control-Max-Age": "86400"})

        def do_GET(self):  # noqa: N802
            if urlparse(self.path).path != "/api/status":
                return self._send(404, b"not found", "text/plain")
            try:
                self._json(voice.status_json())
            except (BrokenPipeError, ConnectionResetError):
                pass

        def do_POST(self):  # noqa: N802
            if urlparse(self.path).path != "/api/synth":
                return self._send(404, b"not found", "text/plain")
            try:
                n = int(self.headers.get("Content-Length", 0))
                req = json.loads(self.rfile.read(n) or b"{}")
                wav, seg, cached = voice.synth(req)
                self._send(200, wav, "audio/wav", {
                    "X-Starts": json.dumps([round(s, 3) for s in seg["starts"]]),
                    "X-Speech-S": f"{seg['speech_s']:.3f}",
                    "X-Audio-S": f"{seg['audio_s']:.3f}",
                    "X-Synth-Ms": f"{seg['synth_ms']:.0f}",
                    "X-Cached": "1" if cached else "0",
                    "X-Rtf": f"{voice.rtf:.2f}",
                    "X-Timing": "exact" if seg["exact"] else "estimated",
                    "Access-Control-Expose-Headers": "X-Starts, X-Speech-S, X-Audio-S, X-Synth-Ms, X-Cached, X-Rtf, X-Timing",
                })
            except NotReady:
                # status "error": the model failed to load (clients stop waiting); else loading
                self._json({"status": voice.status, "error": f"voice is {voice.status}", "detail": voice.error}, 503)
            except Busy:
                self._json({"status": "busy", "error": "the voice server is busy"}, 503)
            except Stale:
                self._json({"error": "stale"}, 409)
            except (BrokenPipeError, ConnectionResetError):
                pass
            except (BadRequest, ValueError, KeyError, TypeError) as e:
                self._json({"error": str(e)}, 400)
            except Exception as e:  # noqa: BLE001 (surface to the UI instead of hanging the fetch)
                log.exception("synthesis failed")
                self._json({"error": str(e)}, 500)

    return H


def main() -> None:
    ap = argparse.ArgumentParser(prog="reader-voice", description="Kokoro voice server for the reader app")
    ap.add_argument("--port", type=int, default=8765)
    ap.add_argument("--host", default="127.0.0.1", help="address to listen on (0.0.0.0 in a container)")
    ap.add_argument("--allow-origin", action="append", default=[], help="origin allowed to call the API (repeatable; * for any)")
    ap.add_argument("--provider", default="auto", choices=["auto", "cpu", "coreml", "cuda", "directml"],
                    help="ONNX Runtime provider (cpu skips the start-up benchmark)")
    ap.add_argument("--threads", type=int, default=2, help="CPU threads for the model (default 2)")
    ap.add_argument("--unload-after", type=float, default=120, help="seconds with no requests before the model is unloaded")
    ap.add_argument("--queue", type=int, default=8, help="requests that may wait; more get 503")
    ap.add_argument("--nice", type=int, default=10, help="lower the model process's CPU priority by this much (POSIX)")
    ap.add_argument("--load-timeout", type=float, default=600)
    ap.add_argument("--preload", action="store_true", help="load the model at start instead of on first use")
    ap.add_argument("--rebench", action="store_true")
    ap.add_argument("--voice", default="am_eric")
    ap.add_argument("--models", default=None)
    ap.add_argument("--verbose", action="store_true")
    args = ap.parse_args()
    logging.basicConfig(level=logging.INFO, format="%(asctime)s %(message)s", datefmt="%H:%M:%S")

    voice = Voice(args)
    if args.preload:
        voice.wake()
    srv = ThreadingHTTPServer((args.host, args.port), handler(voice, set(args.allow_origin)))
    srv.daemon_threads = True
    log.info("reader voice server on http://%s:%d (%d voices; the model loads on first use and unloads after %.0fs idle)",
             args.host, args.port, len(voice.voices), args.unload_after)
    try:
        srv.serve_forever()
    except KeyboardInterrupt:
        pass
    finally:
        voice.unload("shutting down")


if __name__ == "__main__":
    main()
