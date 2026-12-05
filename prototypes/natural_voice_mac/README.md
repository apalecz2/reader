# Natural Voice (Mac / Apple Silicon)

Local document speed-reader optimised for Apple Silicon. Kokoro-82M runs on the Neural
Engine / GPU via CoreML, with automatic CPU fallback for unsupported ops.

## Setup

Run from the `prototypes/` directory:
```
pip install -r natural_voice_mac/requirements.txt
python -m natural_voice_mac.download_models      # ~350 MB into natural_voice_mac/models/
python -m natural_voice_mac                       # then open http://127.0.0.1:8765
```

Options: `--cpu` (force CPU-only), `--threads N`, `--voice af_nicole`, `--port N`, `--models DIR`.

## How it works

The standard `onnxruntime` wheel on macOS ARM64 includes `CoreMLExecutionProvider`.
When available, ONNX Runtime compiles the Kokoro graph into a CoreML model at session
creation time and dispatches ops to the best available compute unit:

- **Neural Engine (ANE)** — fastest, lowest power, handles most of the model
- **GPU** — picks up ops the ANE can't run
- **CPU** — final fallback for anything CoreML doesn't support

First-run session creation takes a few extra seconds while CoreML compiles the model;
subsequent runs use a cached compilation.

## Speed

Synthesis speed depends on your chip. Expected ranges:

| Chip     | Approx. realtime multiple |
|----------|--------------------------|
| M1       | ~6-8x                    |
| M1 Pro/Max | ~8-12x                 |
| M2/M3    | ~10-15x                  |
| M4       | ~12-18x                  |
| CPU-only | ~2-4x                    |

Words per minute is about `150 x Voice pace x Speed`. The page shows live synthesis
speed and buffer status.

Keys: Space play/pause, Left/Right sentence, Up/Down speed. Click a sentence to jump.

## Layout

- `text.py` — markdown cleanup, sentence splitting, chunking (no dependencies)
- `render.py` — chunk -> WAV with per-sentence timings
- `tts.py`, `runtime.py` — Kokoro on ONNX Runtime with CoreML provider
- `server.py` — stdlib HTTP server; `static/index.html` — the UI (no external assets)
- `models/` — downloaded Kokoro model files (large; don't commit)
