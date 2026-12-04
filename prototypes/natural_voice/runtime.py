"""ONNX Runtime bootstrap (copied and trimmed from convo/runtime.py).

On Windows, the CUDA 12 / cuDNN 9 DLLs shipped by the `nvidia-*-cu12` pip wheels must
be on the DLL search path *before* onnxruntime is first imported. This module does that.
On machines without those wheels (macOS, CPU-only installs) it is a harmless no-op and
`resolve_providers` returns CPU only.
"""

from __future__ import annotations

import logging
import os
import site
import sys
from pathlib import Path
from typing import Any

log = logging.getLogger(__name__)

_BOOTSTRAPPED = False
_DLL_HANDLES: list[Any] = []


def _nvidia_dll_dirs() -> list[Path]:
    roots: list[Path] = []
    candidates = list(site.getsitepackages())
    if hasattr(site, "getusersitepackages"):
        candidates.append(site.getusersitepackages())
    for sp in candidates:
        nvidia = Path(sp) / "nvidia"
        if not nvidia.is_dir():
            continue
        for pkg in nvidia.iterdir():
            for leaf in ("bin", "lib"):  # bin on Windows, lib on Linux
                d = pkg / leaf
                if d.is_dir():
                    roots.append(d)
    return roots


def bootstrap() -> None:
    """Idempotently put the pip-provided CUDA DLLs on the search path.

    Both mechanisms are needed on Windows: `os.add_dll_directory` covers DLLs Python
    loads itself; prepending to PATH covers onnxruntime's provider bridge, which
    resolves its dependencies with a plain LoadLibrary and ignores added directories.
    """
    global _BOOTSTRAPPED
    if _BOOTSTRAPPED:
        return
    dirs = _nvidia_dll_dirs()
    if sys.platform == "win32":
        for d in dirs:
            try:
                _DLL_HANDLES.append(os.add_dll_directory(str(d)))
            except OSError:
                continue
        if dirs:
            existing = os.environ.get("PATH", "")
            prefix = os.pathsep.join(str(d) for d in dirs)
            if prefix not in existing:
                os.environ["PATH"] = prefix + os.pathsep + existing
    log.debug("CUDA DLL dirs: %s", [str(d) for d in dirs])
    _BOOTSTRAPPED = True


def resolve_providers(prefer_gpu: bool = True) -> list[str]:
    """ORT provider list, CPU-only unless CUDA is both requested and advertised."""
    bootstrap()
    import onnxruntime as ort

    ort.set_default_logger_severity(3)  # Kokoro on CUDA emits a benign ScatterND warning
    if prefer_gpu and "CUDAExecutionProvider" in ort.get_available_providers():
        return ["CUDAExecutionProvider", "CPUExecutionProvider"]
    return ["CPUExecutionProvider"]
