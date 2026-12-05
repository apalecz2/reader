"""Hardware detection and ONNX Runtime tuning for the machine we're running on.

One module replaces the two forks of the natural voice prototype (CUDA/CPU and
Mac/CoreML). It works out:

* which execution providers are worth trying, best first:
    - macOS:          CoreML (Neural Engine / GPU), then CPU
    - Windows/Linux:  CUDA (NVIDIA), then DirectML (Windows, any GPU), then CPU
* how many CPU threads to use. On Apple Silicon that is the performance-core count:
  letting ORT schedule onto the efficiency cores makes every parallel op wait for the
  slowest core. Elsewhere it is the physical-core count, since SMT siblings add
  little to matrix maths.
* provider options that matter for Kokoro. Its input length changes with every
  sentence, so: cuDNN does a heuristic conv-algorithm search, not an exhaustive one
  for each new length, and CoreML keeps its compiled model on disk between runs.

On Windows the CUDA 12 / cuDNN 9 DLLs from the `nvidia-*-cu12` pip wheels must be on
the DLL search path before onnxruntime is first imported. `bootstrap()` does that.
Everywhere else it does nothing.
"""

from __future__ import annotations

import logging
import os
import platform
import site
import subprocess
import sys
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any

log = logging.getLogger(__name__)

_BOOTSTRAPPED = False
_DLL_HANDLES: list[Any] = []


# ---------------------------------------------------------------- hardware facts
def _sysctl(name: str) -> str:
    try:
        return subprocess.run(["sysctl", "-n", name], capture_output=True, text=True, timeout=2).stdout.strip()
    except (OSError, subprocess.SubprocessError):
        return ""


def _int(s: str, default: int = 0) -> int:
    try:
        return int(s)
    except (TypeError, ValueError):
        return default


@dataclass
class Machine:
    os: str                 # 'mac' | 'windows' | 'linux' | other platform.system().lower()
    arch: str               # platform.machine()
    chip: str               # human-readable CPU / SoC name
    apple_silicon: bool
    logical_cpus: int
    physical_cpus: int
    perf_cores: int         # Apple Silicon P-cores; physical_cpus elsewhere
    ram_gb: float
    extra: dict[str, Any] = field(default_factory=dict)

    @property
    def fingerprint(self) -> str:
        """Stable id for caching the provider benchmark result."""
        return f"{self.os}|{self.arch}|{self.chip}|{self.physical_cpus}"


def _ram_gb() -> float:
    try:
        if sys.platform == "darwin":
            return _int(_sysctl("hw.memsize")) / 2**30
        if hasattr(os, "sysconf") and "SC_PHYS_PAGES" in os.sysconf_names:
            return os.sysconf("SC_PHYS_PAGES") * os.sysconf("SC_PAGE_SIZE") / 2**30
        if sys.platform == "win32":
            import ctypes

            class MEMSTAT(ctypes.Structure):
                _fields_ = [("dwLength", ctypes.c_ulong), ("dwMemoryLoad", ctypes.c_ulong),
                            ("ullTotalPhys", ctypes.c_ulonglong), ("ullAvailPhys", ctypes.c_ulonglong),
                            ("ullTotalPageFile", ctypes.c_ulonglong), ("ullAvailPageFile", ctypes.c_ulonglong),
                            ("ullTotalVirtual", ctypes.c_ulonglong), ("ullAvailVirtual", ctypes.c_ulonglong),
                            ("sullAvailExtendedVirtual", ctypes.c_ulonglong)]

            m = MEMSTAT()
            m.dwLength = ctypes.sizeof(MEMSTAT)
            ctypes.windll.kernel32.GlobalMemoryStatusEx(ctypes.byref(m))
            return m.ullTotalPhys / 2**30
    except Exception:  # pragma: no cover - best effort only
        pass
    return 0.0


def _physical_cpus(logical: int) -> int:
    try:
        import psutil  # optional

        n = psutil.cpu_count(logical=False)
        if n:
            return n
    except Exception:
        pass
    if sys.platform == "darwin":
        n = _int(_sysctl("hw.physicalcpu"))
        if n:
            return n
    if sys.platform.startswith("linux"):
        try:
            cores = set()
            phys = core = None
            for line in Path("/proc/cpuinfo").read_text().splitlines():
                if line.startswith("physical id"):
                    phys = line.split(":")[1].strip()
                elif line.startswith("core id"):
                    core = line.split(":")[1].strip()
                elif not line.strip() and core is not None:
                    cores.add((phys, core))
                    phys = core = None
            if core is not None:
                cores.add((phys, core))
            if cores:
                return len(cores)
        except OSError:
            pass
    # Unknown: assume 2-way SMT on bigger x86 parts.
    return max(1, logical // 2) if logical > 4 and platform.machine().lower() in ("x86_64", "amd64") else logical


def detect() -> Machine:
    sysname = platform.system().lower()
    os_name = {"darwin": "mac"}.get(sysname, sysname)
    arch = platform.machine()
    logical = os.cpu_count() or 1
    physical = _physical_cpus(logical)
    apple_silicon = os_name == "mac" and arch == "arm64"
    chip = platform.processor() or arch
    perf = physical
    if os_name == "mac":
        chip = _sysctl("machdep.cpu.brand_string") or chip
        if apple_silicon:
            perf = _int(_sysctl("hw.perflevel0.physicalcpu"), physical) or physical
    elif os_name == "linux":
        try:
            for line in Path("/proc/cpuinfo").read_text().splitlines():
                if line.startswith("model name"):
                    chip = line.split(":", 1)[1].strip()
                    break
        except OSError:
            pass
    return Machine(os_name, arch, chip, apple_silicon, logical, physical, perf, round(_ram_gb(), 1))


def cpu_threads(m: Machine) -> int:
    """Intra-op threads for Kokoro on the CPU (or CPU fallback ops)."""
    n = m.perf_cores if m.apple_silicon else m.physical_cpus
    # Past ~8 threads Kokoro's small ops stop scaling and just add sync overhead;
    # keep one core free on small machines so the browser stays responsive.
    if n >= 6:
        n -= 1
    return max(1, min(8, n))


# ---------------------------------------------------------------- CUDA DLL bootstrap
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
    """Idempotently put the pip-provided CUDA DLLs on the Windows search path.

    Both mechanisms are needed: `os.add_dll_directory` covers DLLs Python loads itself;
    prepending to PATH covers onnxruntime's provider bridge, which resolves its
    dependencies with a plain LoadLibrary and ignores added directories.
    """
    global _BOOTSTRAPPED
    if _BOOTSTRAPPED:
        return
    _BOOTSTRAPPED = True
    if sys.platform != "win32":
        return
    dirs = _nvidia_dll_dirs()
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


# ---------------------------------------------------------------- provider candidates
@dataclass
class Candidate:
    name: str                       # short label: coreml | cuda | directml | cpu
    device: str                     # what the UI shows
    providers: list                 # ORT providers argument (first entry is the accelerator)
    fallbacks: list = field(default_factory=list)  # alternative provider lists if options are rejected
    sequential: bool = False        # DirectML needs sequential execution, no memory pattern


def candidates(m: Machine, force: str | None, cache_dir: Path) -> list[Candidate]:
    """Execution providers to try, best first. `force` = 'cpu' | 'coreml' | 'cuda' | 'directml'."""
    bootstrap()
    import onnxruntime as ort

    ort.set_default_logger_severity(3)  # Kokoro on CUDA emits a benign ScatterND warning
    have = set(ort.get_available_providers())
    out: list[Candidate] = []

    if "CoreMLExecutionProvider" in have and m.os == "mac":
        coreml_cache = cache_dir / "coreml-cache"
        coreml_cache.mkdir(parents=True, exist_ok=True)
        # MLProgram + ALL lets CoreML place ops on the Neural Engine, GPU or CPU. Older
        # ORT builds don't know the newer keys, so fall back to the legacy flag form.
        modern = {"ModelFormat": "MLProgram", "MLComputeUnits": "ALL",
                  "ModelCacheDirectory": str(coreml_cache)}
        out.append(Candidate(
            "coreml",
            "Neural Engine/GPU (CoreML)" if m.apple_silicon else "GPU (CoreML)",
            [("CoreMLExecutionProvider", modern), "CPUExecutionProvider"],
            fallbacks=[
                [("CoreMLExecutionProvider", {"ModelFormat": "MLProgram", "MLComputeUnits": "ALL"}), "CPUExecutionProvider"],
                [("CoreMLExecutionProvider", {"coreml_flags": 2}), "CPUExecutionProvider"],  # 2 = enable on subgraphs
            ],
        ))
    if "CUDAExecutionProvider" in have:
        out.append(Candidate(
            "cuda", "NVIDIA GPU (CUDA)",
            [("CUDAExecutionProvider", {"cudnn_conv_algo_search": "HEURISTIC",
                                        "arena_extend_strategy": "kSameAsRequested"}),
             "CPUExecutionProvider"],
            fallbacks=[["CUDAExecutionProvider", "CPUExecutionProvider"]],
        ))
    if "DmlExecutionProvider" in have and m.os == "windows":
        out.append(Candidate("directml", "GPU (DirectML)", ["DmlExecutionProvider", "CPUExecutionProvider"],
                             sequential=True))
    out.append(Candidate("cpu", f"CPU ({cpu_threads(m)} threads)", ["CPUExecutionProvider"]))

    if force:
        picked = [c for c in out if c.name == force]
        if not picked:
            log.warning("provider %r is not available here (have: %s); using auto",
                        force, ", ".join(c.name for c in out))
            return out
        return picked
    return out


def describe(m: Machine) -> str:
    bits = [m.chip, f"{m.physical_cpus} cores"]
    if m.apple_silicon and m.perf_cores != m.physical_cpus:
        bits[-1] = f"{m.perf_cores}P+{m.physical_cpus - m.perf_cores}E cores"
    if m.ram_gb:
        bits.append(f"{m.ram_gb:.0f} GB RAM")
    return ", ".join(bits)
