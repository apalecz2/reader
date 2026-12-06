"""Reader voice server: Kokoro with exact word timings for devices that can't run it.

The browser runs Kokoro itself where WebGPU is available. Other devices (and the
browser engine, as a per-passage backup) use this server. It serves the focal_voice
API, reusing the prototype's engine as is (prototypes/focal_voice: tts.py picks the
fastest ONNX Runtime provider for the machine and makes the timed model):

    GET  /api/status   model state, voices, device, realtime multiple
    POST /api/synth    {words, voice, speed, gap, sid, gen, prio} -> WAV + X-Starts…

Run (needs the focal_voice requirements):

    python3 workers/voice/server.py [--port 8765] [--host 127.0.0.1] [--allow-origin URL ...]

The web app's dev and preview servers proxy /voice-api to 127.0.0.1:8765, so no CORS
setup is needed locally. When the app is served from another origin, list it with
--allow-origin; other websites get no CORS headers and can't use the server.
"""
from __future__ import annotations

import argparse
import logging
import sys
import threading
from http.server import ThreadingHTTPServer
from pathlib import Path
from urllib.parse import urlparse

ROOT = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(ROOT / "prototypes"))

from focal_voice import platform_opt  # noqa: E402
from focal_voice.server import State, make_handler  # noqa: E402

log = logging.getLogger("reader-voice")


def handler(state: State, origins: set[str]):
    base = make_handler(state)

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

        def do_GET(self):  # noqa: N802 (API only: the reader app is served separately)
            if urlparse(self.path).path != "/api/status":
                return self._send(404, b"not found", "text/plain")
            return super().do_GET()

    return H


def main() -> None:
    ap = argparse.ArgumentParser(prog="reader-voice", description="Kokoro voice server for the reader app")
    ap.add_argument("--port", type=int, default=8765)
    ap.add_argument("--host", default="127.0.0.1", help="address to listen on (0.0.0.0 for other devices)")
    ap.add_argument("--allow-origin", action="append", default=[], help="origin allowed to call the API (repeatable; * for any)")
    ap.add_argument("--provider", default="auto", choices=["auto", "cpu", "coreml", "cuda", "directml"])
    ap.add_argument("--threads", type=int, default=None)
    ap.add_argument("--rebench", action="store_true")
    ap.add_argument("--voice", default="af_heart")
    ap.add_argument("--models", default=None)
    ap.add_argument("--verbose", action="store_true")
    args = ap.parse_args()
    args.cpu = False
    args.open = False
    logging.basicConfig(level=logging.INFO, format="%(asctime)s %(message)s", datefmt="%H:%M:%S")

    state = State(args)
    log.info("machine: %s", platform_opt.describe(state.tts.machine))
    threading.Thread(target=state.load, name="tts-load", daemon=True).start()
    srv = ThreadingHTTPServer((args.host, args.port), handler(state, set(args.allow_origin)))
    srv.daemon_threads = True
    log.info("reader voice server on http://%s:%d (voice loading in the background)", args.host, args.port)
    try:
        srv.serve_forever()
    except KeyboardInterrupt:
        pass


if __name__ == "__main__":
    main()
