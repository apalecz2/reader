"""Make a copy of the Kokoro model that also reports phoneme durations.

Kokoro decides how long each phoneme lasts (its duration predictor) before making
any audio, and the decoder then makes exactly 600 samples (25 ms) per duration frame.
The published ONNX export keeps that tensor internal, `/encoder/Clip_output_0`:
round(predicted frames / speed), at least 1. Exposing it as a second graph output
gives the true start time of every phoneme, and so of every word, at no extra cost.

The patch appends one entry to the graph's output list. To avoid a dependency on
the `onnx` package (and its protobuf version pins), the protobuf bytes are edited
directly. Repeated fields may appear anywhere in a message, so the new output is
added at the end of the graph message and the graph's length prefix is updated.
"""

from __future__ import annotations

import logging
from pathlib import Path

log = logging.getLogger(__name__)

DURATION_TENSOR = "/encoder/Clip_output_0"
FRAME_SAMPLES = 600  # audio samples per duration frame (24 kHz -> 25 ms)


def _varint(n: int) -> bytes:
    out = bytearray()
    while True:
        b = n & 0x7F
        n >>= 7
        if n:
            out.append(b | 0x80)
        else:
            out.append(b)
            return bytes(out)


def _read_varint(buf: bytes | memoryview, i: int) -> tuple[int, int]:
    shift = val = 0
    while True:
        b = buf[i]
        i += 1
        val |= (b & 0x7F) << shift
        if not b & 0x80:
            return val, i
        shift += 7


def _field(num: int, payload: bytes) -> bytes:
    """A length-delimited protobuf field."""
    return _varint(num << 3 | 2) + _varint(len(payload)) + payload


def _output_entry(name: str) -> bytes:
    tensor_type = b"\x08\x01"                       # TypeProto.Tensor.elem_type = FLOAT
    type_proto = _field(1, tensor_type)             # TypeProto.tensor_type
    value_info = _field(1, name.encode()) + _field(2, type_proto)  # ValueInfoProto{name, type}
    return _field(12, value_info)                   # GraphProto.output (repeated)


def patch(src: Path, dst: Path) -> None:
    data = src.read_bytes()
    mv = memoryview(data)
    i = 0
    while i < len(data):  # walk ModelProto's top-level fields to find graph (field 7)
        start = i
        key, i = _read_varint(mv, i)
        num, wire = key >> 3, key & 7
        if wire == 0:
            _, i = _read_varint(mv, i)
        elif wire == 1:
            i += 8
        elif wire == 5:
            i += 4
        elif wire == 2:
            ln, j = _read_varint(mv, i)
            if num == 7:
                graph = mv[j:j + ln]
                extra = _output_entry(DURATION_TENSOR)
                tmp = dst.with_suffix(".part")
                with open(tmp, "wb") as f:
                    f.write(mv[:start])
                    f.write(_varint(7 << 3 | 2) + _varint(ln + len(extra)))
                    f.write(graph)
                    f.write(extra)
                    f.write(mv[j + ln:])
                tmp.replace(dst)
                return
            i = j + ln
        else:
            raise ValueError(f"unexpected protobuf wire type {wire} in {src}")
    raise ValueError(f"no graph found in {src}")


def ensure(model: Path, out_dir: Path) -> Path | None:
    """Path of the duration-reporting copy of `model`, made once; None if it can't be."""
    dst = out_dir / (model.stem + "-timed" + model.suffix)
    stamp = dst.with_suffix(".src")
    sig = f"{model.resolve()}|{model.stat().st_size}|{int(model.stat().st_mtime)}"
    if dst.is_file() and stamp.is_file() and stamp.read_text() == sig:
        return dst
    try:
        out_dir.mkdir(parents=True, exist_ok=True)
        log.info("making a copy of the model that reports word timings (one-off, ~%d MB)",
                 model.stat().st_size // 2**20)
        patch(model, dst)
        _check(dst)
        stamp.write_text(sig)
        return dst
    except Exception as e:
        log.warning("could not add word timings to the model (%s); timings will be estimated", e)
        for p in (dst, stamp):
            p.unlink(missing_ok=True)
        return None


def _check(path: Path) -> None:
    """The patched model must load and expose the durations."""
    import onnxruntime as ort

    opts = ort.SessionOptions()
    opts.log_severity_level = 3
    opts.graph_optimization_level = ort.GraphOptimizationLevel.ORT_DISABLE_ALL  # quick load
    sess = ort.InferenceSession(str(path), opts, providers=["CPUExecutionProvider"])
    if DURATION_TENSOR not in {o.name for o in sess.get_outputs()}:
        raise RuntimeError("duration output missing after patch")
