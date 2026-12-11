"""The Kokoro timed model on CUDA (onnxruntime-gpu), for tools/render's PyCudaRunner.

It only runs the model: tokens, a style row and a speed in; audio and per-token durations out.
Phonemes and word timings stay in TypeScript (packages/voice KokoroCore), so they match the
browser's exactly.

Protocol, binary over stdin/stdout, little-endian. Each message is a u32 header length, a JSON
header, then raw arrays:
  request   {"id": int, "n": tokens, "speed": float}  int64[n] tokens (no pads), float32[256] style
  response  {"id": int, "audio": samples, "dur": count} float32[audio], float32[dur]
            or {"id": int, "error": "..."}
The first message out is {"ready": true, "providers": [...]} (or {"error": ...} and exit).
Requests run on --jobs threads at once (ORT releases the GIL while running), so responses
can arrive out of order.

    python runner.py --model kokoro-timed-fp32.onnx [--jobs 3] [--provider cuda|cpu]
"""
import argparse
import json
import struct
import sys
import threading
from concurrent.futures import ThreadPoolExecutor

import numpy as np
import onnxruntime as ort

DURATION_OUTPUT = "/encoder/Clip_output_0"

out = sys.stdout.buffer
out_lock = threading.Lock()


def send(header: dict, *arrays: np.ndarray) -> None:
    h = json.dumps(header).encode()
    with out_lock:
        out.write(struct.pack("<I", len(h)) + h)
        for a in arrays:
            out.write(a.tobytes())
        out.flush()


def read_exact(n: int) -> bytes:
    buf = b""
    while len(buf) < n:
        chunk = sys.stdin.buffer.read(n - len(buf))
        if not chunk:
            raise EOFError
        buf += chunk
    return buf


def main() -> None:
    ap = argparse.ArgumentParser()
    ap.add_argument("--model", required=True)
    ap.add_argument("--jobs", type=int, default=3)
    ap.add_argument("--provider", default="cuda", choices=["cuda", "cpu"])
    args = ap.parse_args()

    try:
        if args.provider == "cuda":
            ort.preload_dlls()  # CUDA and cuDNN from the nvidia-* pip packages
            providers = [("CUDAExecutionProvider", {"cudnn_conv_algo_search": "HEURISTIC"})]
        else:
            providers = ["CPUExecutionProvider"]
        so = ort.SessionOptions()
        so.graph_optimization_level = ort.GraphOptimizationLevel.ORT_ENABLE_ALL
        so.log_severity_level = 3
        sess = ort.InferenceSession(args.model, so, providers=providers)
        if args.provider == "cuda" and "CUDAExecutionProvider" not in sess.get_providers():
            raise RuntimeError("CUDA is not available (session fell back to the CPU)")
    except Exception as e:  # noqa: BLE001
        send({"error": f"{type(e).__name__}: {e}"})
        return

    tok_name = "input_ids" if "input_ids" in [i.name for i in sess.get_inputs()] else "tokens"
    audio_name = sess.get_outputs()[0].name
    send({"ready": True, "providers": sess.get_providers()})

    def run(rid: int, tokens: np.ndarray, style: np.ndarray, speed: float) -> None:
        try:
            ids = np.concatenate([[0], tokens, [0]]).astype(np.int64)[None, :]
            audio, dur = sess.run([audio_name, DURATION_OUTPUT], {
                tok_name: ids, "style": style[None, :], "speed": np.array([speed], dtype=np.float32)})
            audio = np.ascontiguousarray(audio.reshape(-1), dtype=np.float32)
            dur = np.ascontiguousarray(dur.reshape(-1), dtype=np.float32)
            send({"id": rid, "audio": int(audio.size), "dur": int(dur.size)}, audio, dur)
        except Exception as e:  # noqa: BLE001
            send({"id": rid, "error": f"{type(e).__name__}: {e}"})

    with ThreadPoolExecutor(max_workers=args.jobs) as pool:
        while True:
            try:
                (hl,) = struct.unpack("<I", read_exact(4))
                h = json.loads(read_exact(hl))
                tokens = np.frombuffer(read_exact(8 * h["n"]), dtype=np.int64)
                style = np.frombuffer(read_exact(4 * 256), dtype=np.float32)
            except EOFError:
                break
            pool.submit(run, h["id"], tokens, style, float(h["speed"]))


if __name__ == "__main__":
    main()
