# Natural Voice

A local fast document reader: Kokoro-82M synthesizes sentence audio, the browser plays it
with pitch-preserving speed-up (1-4x).

## Setup
Run from the `prototypes/` directory:
```
pip install -r natural_voice/requirements.txt   # see the note inside for GPU install order
python -m natural_voice.download_models         # ~350 MB into natural_voice/models (skip if already present)
python -m natural_voice                         # then open http://127.0.0.1:8765
```

Options: `--cpu`, `--threads N` (CPU only), `--voice af_nicole`, `--port N`, `--models DIR`.

## Speed
Words per minute is about `150 x Voice pace x Speed`. Synthesis must keep up with the
playback Speed: measured on an RTX 2060 SUPER ~13x real time; on a Ryzen 7 3700X with
4 CPU threads ~3x. The page shows live synthesis speed and buffer status.

Keys: Space play/pause, Left/Right sentence, Up/Down speed. Click a sentence to jump.

## Layout
- `text.py` - markdown cleanup, sentence splitting, chunking (no dependencies)
- `render.py` - chunk -> WAV with per-sentence timings
- `tts.py`, `runtime.py` - Kokoro on ONNX Runtime, CUDA DLL bootstrap (CPU fallback)
- `server.py` - stdlib HTTP server; `static/index.html` - the UI (no external assets)
- `models/` - downloaded Kokoro model files (large; don't commit)
