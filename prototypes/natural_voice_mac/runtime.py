"""ONNX Runtime bootstrap for Apple Silicon.

Selects CoreMLExecutionProvider to run inference on the Neural Engine / GPU,
falling back to CPU if CoreML is unavailable. No CUDA / DLL path logic needed.
"""

from __future__ import annotations

import logging
import platform

log = logging.getLogger(__name__)


def _is_apple_silicon() -> bool:
    return platform.system() == "Darwin" and platform.machine() == "arm64"


def resolve_providers(prefer_gpu: bool = True) -> list[str | tuple[str, dict]]:
    """Return the ONNX Runtime provider list optimised for Apple Silicon.

    CoreML routes ops to the best available compute unit (Neural Engine, GPU,
    or CPU) automatically.  We enable subgraph partitioning so that ops CoreML
    can't handle fall back to the CPU provider transparently.
    """
    import onnxruntime as ort

    ort.set_default_logger_severity(3)
    available = ort.get_available_providers()

    if prefer_gpu and "CoreMLExecutionProvider" in available and _is_apple_silicon():
        log.info("Using CoreMLExecutionProvider (Apple Silicon detected)")
        return [
            ("CoreMLExecutionProvider", {
                # Let CoreML pick the optimal compute unit (ANE > GPU > CPU).
                # COREML_FLAG_ENABLE_ON_SUBGRAPH (0x002): run supported
                #   subgraphs on CoreML even when the full graph can't be.
                "coreml_flags": 2,
            }),
            "CPUExecutionProvider",
        ]

    if prefer_gpu and "CoreMLExecutionProvider" in available:
        # Intel Mac or other Apple hardware — CoreML still helps via GPU.
        log.info("Using CoreMLExecutionProvider (non-ARM Apple hardware)")
        return ["CoreMLExecutionProvider", "CPUExecutionProvider"]

    log.info("Using CPUExecutionProvider only")
    return ["CPUExecutionProvider"]
