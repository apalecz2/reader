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
- Speed changes take effect at once, with no restart or gap. Kokoro speaks at up to its natural 1.3×, and the browser speeds the audio up without changing the pitch, up to about 2.4×. Only beyond that does Kokoro speak faster, up to 2.5×. See [Clarity at high speed](#clarity-at-high-speed) for why. After a big speed change, sentences already buffered for the old speed are made again, so only the sentence playing at that moment is off. The natural voice tops out near 1800 wpm, and the readout shows **voice max** when you've reached it.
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
- **Last resort when synthesis is slow:** if a machine can't synthesize as fast as the audio plays, Kokoro speaks faster, because faster speech is shorter audio and so cheaper to make. This costs clarity, so it only happens when playback would otherwise stall. If the machine still can't keep up, the readout says **buffering** and its tooltip explains why.

In the browser:

- Audio plays through two reusable `<audio>` elements. Both are primed when you first press play, so Safari's autoplay rules don't block the following sentences.
- Word tracking runs every animation frame, and on a timer in background tabs. Your position stays current while you listen with the tab hidden.

## Clarity at high speed

There are two ways to make Kokoro faster: have it speak faster, or have the browser play its audio faster with the pitch kept (time-stretching). Both lose clarity at some point, in different ways. Kokoro gives each phoneme a whole number of 25 ms frames, so when it speaks fast, short sounds get clipped and the rhythm gets uneven. Time-stretching keeps every sound intact but drops slices of the waveform, which starts to sound garbled.

Charts of every test run, with the full data table, are in [docs/clarity-tests.html](docs/clarity-tests.html). Open it in a browser.

The voice you choose matters more than any speed setting. All 28 English voices were tested the same way, and voices that speak quickly at 1.3× need less speeding up by the browser, so they stay clearer. At 600 and 750 wpm, am_eric scores 18% and 48% word error against the default af_heart's 34% and 71%. The best female voices are af_river and af_nova. Avoid af_nicole, a whispered voice, for fast reading.

To choose the split, a speech recognizer (Whisper tiny and base) transcribed 24 sentences at 450–750 wpm, made in several ways but always to the exact same final wpm. The audio went through Chrome's own pitch-kept playback, captured from the browser. Word error rates, base model:

| Speed-up from | 450 wpm | 600 wpm | 750 wpm |
| --- | --- | --- | --- |
| Kokoro ≤1.3×, rest stretched | **8%** | **34%** | 73% |
| Kokoro ≤1.8×, rest stretched | 21% | 38% | 63% |
| Kokoro ≤2.5×, rest stretched | 28% | 45% | 62% |
| macOS system voice (`say`) | 9% | 41% | 73% |

Up to about 2.5× stretch, stretching is clearly better. Beyond it, stretching falls apart and Kokoro speaking faster wins, so the split follows that. Before this change, Kokoro's speed was raised whenever synthesis was only moderately fast. On an M2 that meant 1.5–1.8× from about 540 wpm, the range that tested worst. Other things tried that didn't help: Kokoro below 1.3×, longer stretch windows, stretching vowels and pauses more than consonants, rounding phoneme lengths cumulatively, and squeezing out pauses. Removing pauses made things worse, as research on time-compressed speech predicts: pauses give the listener time to process. A recognizer isn't a person, so the numbers show where clarity drops off, not how it sounds.

The model copy made at first start also takes a separate speed for each phoneme (see `timed_model.py`). The reader doesn't use this yet; the evaluation used it to test non-uniform speeds.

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
