# Prototypes

Each folder is a self-contained experiment toward one reader app: a speed reader for EPUB/PDF books that
can read aloud with a natural voice, skip what shouldn't be read, and always show the real page. Each one
has its own README with the details. This page records what each prototype covers, what it can't do yet,
and how they relate.

Run everything from this `prototypes/` directory. Prototypes don't import from each other: shared code is
copied (for example, `loaders.js`, `words.js` and `bookview.js` from `focal_reader`). A fix to one copy
has to be made in the others by hand.

## At a glance

| Prototype | What it proves | Input | Runs on | Status |
|---|---|---|---|---|
| [natural_voice](natural_voice/README.md) | Kokoro-82M can read a document aloud faster than real time on a PC | Pasted text, .txt/.md | Python server, port 8765. CUDA or CPU | Superseded by focal_voice. **Doesn't start as committed** (see below) |
| [natural_voice_mac](natural_voice_mac/README.md) | The same on Apple Silicon through CoreML | Pasted text, .txt/.md | Python server, port 8765. CoreML or CPU | Superseded by focal_voice |
| [focal_reader](focal_reader/README.md) | RSVP speed reading of real books, with a library and the original page alongside | EPUB, PDF, TXT/MD, HTML | Browser only, no server | Base of the reader |
| [focal_voice](focal_voice/README.md) | focal_reader plus the natural voice, with words in sync with the audio and good clarity at high speed | Same as focal_reader | Browser plus Python server, port 8765. Picks CoreML, CUDA, DirectML or CPU | Most complete reader |
| [skip_marker](skip_marker/README.md) | AI-assisted marking of what not to read (headers, page numbers, notes, front matter…) and of what to say differently, reviewed like a diff on the real page | EPUB, PDF | Browser plus Python server, port 8766. `claude -p`, OpenAI-compatible APIs or the Anthropic API | Standalone. Not yet used by the reader |
| [prerender](prerender/README.md) | A whole book's natural voice can be rendered ahead, stored as Opus on the device, and played back at any pace with the model unloaded | Sample, EPUB, PDF, TXT/MD, HTML | Browser only (Chrome/Edge, WebGPU or WASM). Optional voice server, port 8765. Uses the repo's `packages/*` unchanged | Feasibility prototype for Phase 5 ([findings](../docs/prerender-feasibility.md)) |

How they fit together:
1. `natural_voice` and `natural_voice_mac` led to the voice engine in `focal_voice`.
2. `focal_reader` became `focal_voice`.
3. `skip_marker` makes skip maps that `focal_voice` should load (see "Next integration step").

## natural_voice

**Covers:**
- Kokoro-82M on ONNX Runtime with a CUDA DLL bootstrap and CPU fallback.
- Markdown cleanup, sentence splitting and chunking.
- Per-sentence WAV with timings.
- Pitch-preserving 1–4× playback in the browser.
- A live display of synthesis speed and buffer status.

**Limits:**
- **Broken imports:** the modules still import from `reader.*` (an earlier package name), so `python -m natural_voice` fails with `ModuleNotFoundError: No module named 'reader'`. Changing those imports to `natural_voice.*` fixes it.
- Plain text and markdown only: no EPUB, PDF, library or saved position.
- Highlighting is per sentence, not per word.
- English voices only.
- Hardware is chosen with flags (`--cpu`, `--threads`), not detected.

## natural_voice_mac

**Covers:** the same app as natural_voice, tuned for Apple Silicon:
- the CoreML execution provider (Neural Engine, then GPU), falling back to CPU per op;
- a compiled model cached after the first run.

**Limits:**
- Same features as natural_voice: text and markdown only, per-sentence highlighting, English only.
- The speed table in its README gives *expected* ranges per chip, not measurements.
- Duplicates natural_voice almost line for line.
- CoreML can fail on some Kokoro sentences with onnxruntime 1.24. focal_voice detects this and falls back; this prototype doesn't.

## focal_reader

**Covers:**
- **Reading:** RSVP, one word at a time, aligned on its focus letter, with smart pauses and a slow start.
- **Formats:** EPUB 2/3, PDF with a text layer, TXT/MD and HTML.
- **Navigation:** chapters from the EPUB nav/NCX or the PDF outline.
- **Library:** books stored in IndexedDB, with progress and estimated time left.
- **Page view:** the original book with the current word highlighted. EPUB in a sandboxed frame, PDF rendered by pdf.js.
- **Note markers:** footnote markers (¹, *, [3]) are left out of the word stream.
- **Read aloud:** browser voices with auto-matched pace, voice-max detection and stall recovery.
- **Other:** keeps the screen awake while playing; full keyboard control.

**Limits:**
- No OCR, so scanned PDFs can't be read.
- PDFs with columns or rotated text may come out in the wrong word order.
- Browser voices vary. Online voices may not report word boundaries, and then the display can't follow them.
- Reads every word apart from note markers. Running headers, page numbers and front matter are all read; see skip_marker.

## focal_voice

**Covers:** everything focal_reader does, plus Kokoro as the read-aloud engine.
- **Hardware:** detects the platform, benchmarks once and keeps the fastest provider. Falls back to CPU at run time.
- **Word timing:** exact per-word timings from a model copy that reports phoneme durations.
- **Display sync:** frame-accurate, a median of 1–2 ms off in testing.
- **Speed:** Kokoro speaks up to 1.3×, then the browser time-stretches up to about 2.4×. The split was chosen from Whisper word-error tests, and the voice list is ranked for clarity at speed.
- **Buffering:** adapts to synthesis speed, with a fast start.
- **Controls:** media keys and Now Playing.
- **Fallback:** if the server is missing or failing, read aloud uses browser voices.

**Limits:**
- The natural voice is English only (American and British). Other languages need a browser voice.
- Tops out near 1800 wpm. Clarity drops well before that: about 34% word error at 600 wpm with the default voice.
- If the timed model copy can't be made, word timing falls back to estimates, which are much less accurate.
- Some Bluetooth headphones under-report their latency. Correct it by hand with Voice sync.
- Same PDF and OCR limits as focal_reader. Reads every word, with no skip map support yet.
- The per-phoneme speed control in `timed_model.py` is built but the reader doesn't use it.

## skip_marker

**Covers:**
- **Marks:** proposes word ranges to skip, or to say differently ("IV 13" → "Book 4, discourse 13", "i.e." → "that is", "gods∗" → "gods").
- **Pipeline:** rules first, free; then an interchangeable AI layer:
  - `claude -p` handles the whole book in one call;
  - small or cheap models get a tool loop with validation, an optional reviewer and voting.
- **Grounding:** models can only point at block ids and word offsets. Rewordings must pass a check that rejects new words and numbers.
- **Review:** accept or reject each mark on the real page (an EPUB frame, or a pdf.js page with overlays).
- **Saving:** a `.skipmap.json` sidecar plus IndexedDB, matched by SHA-256, and re-anchored to the words when the edition differs.
- **Exports:** spoken text, a clean EPUB, and blocks for the CLI and evals.
- **Tuning:** an eval harness. The defaults scored 100% precision and 100% recall against a hand-labelled 100k-word Penguin EPUB.

**Limits:**
- **Not used by the reader yet.** Its output (`SkipMap.spoken()`) is ready, but focal_voice doesn't load skip maps.
- **Tuning data:** tuned on one real book (an EPUB, with Claude Haiku) and a synthetic PDF fixture. Real PDFs with running headers haven't been scored against gold labels.
- **Untested providers:** Gemini, Ollama and the Anthropic API path haven't been run against live models. They're tested only with mocks and unit tests.
- **PDF layout:** paragraph grouping can split or join wrongly on multi-column pages or sidebars. No OCR.
- **Marks are whole words.** Text inside a word can only change through a rewording.
- **Model limits:** Haiku doesn't propose inline reference rewordings reliably. Numbered headings are handled by a rule, and other numbering depends on the model.

## Next integration step

Load accepted skip maps in focal_voice:
- Set bit 2 of `book.flags` for skipped words, so `tick`, `delayFor` and the speech planner pass over them.
- Speak each rewording's `say` text in place of its range, keeping the original words highlighted.
- Keep the page view on the original, with an optional overlay of what was skipped.
