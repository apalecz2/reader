# The voice server: Kokoro on the CPU, loaded on first use and unloaded when idle.
# Build from the repository root:  docker build -f workers/voice/Dockerfile -t reader-voice .
#
# Model files live in a volume at /app/prototypes/focal_voice/models (it must be writable:
# the timed model and the provider choice are written there). Fetch them once with
#   docker compose run --rm reader-voice python -m focal_voice.download_models
# kokoro-onnx brings its own espeak-ng library, so no system package is needed.

FROM python:3.12-slim
ENV PYTHONUNBUFFERED=1 PYTHONDONTWRITEBYTECODE=1 PYTHONPATH=/app/prototypes
WORKDIR /app
COPY prototypes/focal_voice/requirements.txt /tmp/requirements.txt
RUN pip install --no-cache-dir -r /tmp/requirements.txt
COPY prototypes/focal_voice prototypes/focal_voice
COPY workers/voice workers/voice
COPY tools/voice-assets tools/voice-assets
RUN useradd --uid 1000 --create-home reader \
 && mkdir -p prototypes/focal_voice/models /web-models \
 && chown reader:reader prototypes/focal_voice/models /web-models
USER reader
EXPOSE 8765
HEALTHCHECK --interval=30s --timeout=5s \
  CMD python -c "import urllib.request,sys; urllib.request.urlopen('http://127.0.0.1:8765/api/status', timeout=4)" || exit 1
CMD ["python", "workers/voice/server.py", "--host", "0.0.0.0", "--provider", "cpu", "--threads", "2", "--unload-after", "120"]
