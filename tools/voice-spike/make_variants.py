"""Make browser-sized variants of the timed Kokoro model (keeps the duration output).

    tools/voice-spike/.venv/bin/python tools/voice-spike/make_variants.py

Writes into tools/voice-spike/public/models/ (gitignored):
  kokoro-timed-fp32.onnx  symlink to prototypes/focal_voice/models/kokoro-v1.0-timed.onnx
  kokoro-timed-q8.onnx    dynamic int8 quantization of weights (MatMul/Gemm)
  kokoro-timed-q8c.onnx   int8 weights for MatMul/Gemm and Conv (smaller)
  kokoro-timed-fp16.onnx  float16 weights and compute, float32 inputs/outputs
Each variant is checked on one sentence against fp32 with onnxruntime (CPU).
"""
from __future__ import annotations

import json
from pathlib import Path

import numpy as np
import onnx
import onnxruntime as ort

HERE = Path(__file__).resolve().parent
ROOT = HERE.parents[1]
SRC = ROOT / "prototypes" / "focal_voice" / "models" / "kokoro-v1.0-timed.onnx"
OUT = HERE / "public" / "models"
DURATION = "/encoder/Clip_output_0"


def check(path: Path, ref: dict) -> dict:
    case = ref["cases"][2]
    p = case["passes"][0]
    tokens = np.array([[0, *p["tokens"], 0]], dtype=np.int64)
    style = np.fromfile(HERE / "public" / "ref" / f"{case['voice']}.f32", dtype=np.float32).reshape(510, 1, 256)[len(p["tokens"]) - 1]
    sess = ort.InferenceSession(str(path), providers=["CPUExecutionProvider"])
    names = {i.name for i in sess.get_inputs()}
    feed = {("input_ids" if "input_ids" in names else "tokens"): tokens, "style": style,
            "speed": np.array([case["speed"]], dtype=np.float32)}
    audio, dur = sess.run([sess.get_outputs()[0].name, DURATION], feed)
    dur = np.rint(np.asarray(dur).ravel()).astype(int)
    exp = np.array(p["dur"])
    return {"frames_equal": int((dur == exp).sum()), "frames": int(exp.size), "max_frame_diff": int(np.abs(dur - exp).max()),
            "samples": int(np.asarray(audio).size), "ref_samples": p["samples"], "mb": round(path.stat().st_size / 1e6, 1)}


def main() -> None:
    OUT.mkdir(parents=True, exist_ok=True)
    ref = json.loads((HERE / "public" / "ref" / "reference.json").read_text())
    fp32 = OUT / "kokoro-timed-fp32.onnx"
    if not fp32.exists():
        fp32.symlink_to(SRC)

    q8 = OUT / "kokoro-timed-q8.onnx"
    if not q8.exists():
        from onnxruntime.quantization import QuantType, quantize_dynamic
        quantize_dynamic(str(SRC), str(q8), weight_type=QuantType.QUInt8, op_types_to_quantize=["MatMul", "Gemm"])

    q8c = OUT / "kokoro-timed-q8c.onnx"
    if not q8c.exists():
        from onnxruntime.quantization import QuantType, quantize_dynamic
        quantize_dynamic(str(SRC), str(q8c), weight_type=QuantType.QUInt8, op_types_to_quantize=["MatMul", "Gemm", "Conv"])

    fp16 = OUT / "kokoro-timed-fp16.onnx"
    if not fp16.exists():
        from onnxconverter_common import float16
        m = onnx.load(str(SRC))
        del m.graph.value_info[:]  # stale type annotations conflict with converted Casts
        m16 = float16.convert_float_to_float16(m, keep_io_types=True, disable_shape_infer=False,
                                               op_block_list=float16.DEFAULT_OP_BLOCK_LIST + ["Range", "CumSum", "RandomNormalLike", "STFT", "Cast"])
        onnx.save(m16, str(fp16))

    report = {}
    for name in ["fp32", "q8", "q8c", "fp16"]:
        path = OUT / f"kokoro-timed-{name}.onnx"
        try:
            report[name] = check(path, ref)
        except Exception as e:  # a variant that doesn't run is a finding too
            report[name] = {"error": str(e).splitlines()[0][:300]}
        print(name, report[name])
    (HERE / "results" / "variants.json").write_text(json.dumps(report, indent=1))


if __name__ == "__main__":
    main()
