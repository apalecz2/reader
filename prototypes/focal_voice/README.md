# Focal Voice

The [focal reader](../focal_reader/README.md) with a natural voice. Everything the focal reader does works the same here: library, page view, chapters and shortcuts. Read aloud can also use **Kokoro-82M**, a natural-sounding voice that runs on your own computer, in place of the browser's built-in voices. The words on screen follow the voice exactly.

## Run

From the `prototypes/` directory:

```sh
pip install -r focal_voice/requirements.txt     # GPU notes are inside
python -m focal_voice.download_models           # ~350 MB; skipped if natural_voice(_mac) already has them
python -m focal_voice                           # then open http://127.0.0.1:8765
```

The page opens straight away. The voice loads in the background, in a few seconds once the first run is done. Until it's ready, read aloud uses browser voices. You can also open `web/index.html` straight from disk: it looks for the voice server on port 8765, and uses browser voices if the server isn't there.

Options: `--provider auto|cpu|coreml|cuda|directml`, `--cpu`, `--threads N`, `--rebench`, `--voice af_heart`, `--port N`, `--models DIR`, `--open`, `--verbose`.

## Using the natural voice

- Press **V** (or the speaker button) to turn read aloud on. In Settings, **Voice engine** chooses between *Automatic* (natural voice when the server is running), *Natural voice*, and *Browser voices*. The line under it shows the voice's status and which hardware it runs on.
- **Voice** lists the Kokoro voices, American and British English.
- Speed changes take effect at once, with no restart or gap. Part of the speed-up comes from Kokoro speaking faster (natural up to about 1.3×). The rest comes from the browser playing the audio faster without changing the pitch, up to 4×. On a typical machine the natural voice tops out somewhere around 800–1000 wpm, and the readout shows **voice max** when you've reached it.
- **Auto-match pace** works as with browser voices: it learns how fast the voice really speaks, so the book averages your set pace. Natural voice audio has a known length, so this settles within a sentence or two. It's remembered per voice.
- **Smart pauses** control the silence after sentences and paragraphs.
- **Voice sync** moves the words earlier or later, by up to 200 ms. Leave it at 0 unless your output device has latency the browser doesn't report, which is usually Bluetooth headphones.
- Pausing and resuming, and going back to a passage you've just heard, play instantly from the cache.
- The voice works with your keyboard's media keys and the system's Now Playing controls (macOS Control Centre, Windows media overlay, headphone buttons). Play/pause works, and next/previous moves by sentence.
- If the server stops or keeps failing, read aloud switches to browser voices (or turns off) and tells you. Choosing the engine again in Settings retries the natural voice.

## Platform handling

The server works out the fastest way to run Kokoro on the machine it's on:

| Machine | Tried, in order | Notes |
| --- | --- | --- |
| Mac, Apple Silicon | CoreML (Neural Engine/GPU), then CPU | CPU threads = performance cores only. Efficiency cores slow it down (on an M2: 3.9× realtime on 4 threads against 3.5× on 8). |
| Mac, Intel | CoreML (GPU), then CPU | |
| Windows/Linux + NVIDIA | CUDA, then CPU | cuDNN uses a *heuristic* algorithm search. The default exhaustive search would re-run for every new sentence length. |
| Windows, other GPU | DirectML, then CPU | Needs `onnxruntime-directml`. |
| Anything else | CPU | Threads = physical cores (SMT siblings don't help), one left free on 6+ cores. |

- **It benchmarks once and picks the fastest.** On first run each candidate is timed on sentences of new lengths, and the winner is saved in `models/provider-choice.json` along with the machine, onnxruntime version and model file. Later starts skip the benchmark (on the M2: 22 s the first time, then 2.5 s). Use `--rebench` after changing hardware drivers. This matters in practice: with onnxruntime 1.24, CoreML *fails* on some Kokoro sentences (an empty slice in the iSTFT stage). The benchmark notices this and uses the CPU instead.
- **It recovers at run time.** If an accelerator fails on a sentence while you're reading, that sentence is redone on the CPU, and after three failures the CPU takes over. Reading never stops.
- **It schedules by what you need now.** One synthesis runs at a time, and the sentence you need now goes ahead of prefetches. When you jump elsewhere in the book, queued requests from before the jump are dropped before they're synthesized.
- **It caches finished segments,** in an LRU cache sized to the machine's RAM.

The page adapts to how fast the server synthesizes:

- **Buffering:** about 8 s ahead on fast GPUs and up to 30 s on slow CPUs.
- **Fast start:** on slower machines, the first few words after play or a jump are synthesized on their own, so the voice starts sooner.
- **Speed split:** a machine that can only just keep up gets more of the speed-up from Kokoro. Faster speech is shorter audio, so it's cheaper to make. If the machine still can't keep up at the set pace, the readout says **buffering** and its tooltip explains why.

In the browser:

- Audio plays through two reusable `<audio>` elements. Both are primed when you first press play, so Safari's autoplay rules don't block the following sentences.
- Word tracking runs every animation frame, and on a timer in background tabs. Your position stays current while you listen with the tab hidden.

## How words stay in sync

The book is cut into segments of about a sentence. The cuts are fixed per book, so segments can be cached. The server returns each segment's audio and the start time of every word in it. The browser moves the RSVP word and the page highlight from the playing audio's own clock.

**Word times come from the model.** Before Kokoro makes any audio, it decides how many 25 ms frames each phoneme lasts, and the audio follows those frames exactly. The published model keeps these durations internal. So on first start, `timed_model.py` saves a copy of the model that also returns them. This adds about 310 MB in `models/`, takes a second or two, and needs no extra packages. Each word starts with its first phoneme. To map phonemes to words, each word is also phonemized on its own. When espeak joins or splits words (it joins "do not" and splits "1990"), the per-word phonemes are spoken instead, so the mapping is always exact. Measured against audio onsets, the sound starts about 45 ms ÷ speed before the phoneme's frame, so starts are moved that much earlier.

For comparison, the old estimates were off by a median of 55 ms, 10% of words were more than 216 ms off, and the worst were more than a second off. At 600 wpm a word lasts 100 ms, so that showed up as drift.

**The browser keeps the display on time:**
- It chooses the word for the moment the frame reaches the screen, about one refresh interval ahead, plus half a frame so rounding to whole frames is centred on zero.
- When `currentTime` hasn't updated since the last frame, it extrapolates the clock. It does this only once the clock has been seen moving: for a frame or two after a sentence starts the clock stands still, and running ahead there made words jump forward and back.
- The next sentence's first word appears when its audio starts, not when the previous one ends.
- The word never steps backwards within a sentence. A word shorter than a frame is still shown for one frame instead of being skipped.

Measured in headless Chrome at 30 fps, at 500–900 wpm: words change a median 1–2 ms from their sound, 80% within −7 to +17 ms, never more than 36 ms either way. No words were skipped and none shown out of order. At 60 or 120 Hz the errors shrink in proportion.

## Files

- `server.py`: HTTP server (UI, `/api/status`, `/api/synth`), scheduler and cache.
- `tts.py`: Kokoro on ONNX Runtime. Provider benchmark and choice, CPU fallback, word timings.
- `timed_model.py`: makes the copy of the model that reports phoneme durations.
- `platform_opt.py`: hardware detection, provider candidates and options, thread count, CUDA DLL bootstrap on Windows.
- `download_models.py`: fetches the model files.
- `web/`: the focal reader, plus `js/natural.js` (the natural voice engine). The engine is wired into `js/app.js`: search for `natural voice`.

## Limits

- The natural voice reads English only (American and British voices). Kokoro's other languages need phonemizers that aren't set up here, so use a browser voice for books in other languages.
- If the timed copy of the model can't be made (for example, the disk is full), word timings fall back to estimates, which are much less accurate. The server log and the tooltip under Voice engine say which is in use.
- The browser's audio clock includes the latency of devices it knows about. Some Bluetooth headphones report less latency than they really have: use Voice sync for those.
