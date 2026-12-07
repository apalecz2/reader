# Pre-rendering whole books: feasibility

Tested on 2026-12-06 on an M2 MacBook (8 GB RAM) in headless Chrome. The test rendered a short sample through the app's real voice engines, and the full-book figures below are extrapolated from it.

**Should we build it?** Yes, as a progressive "render ahead" feature stored as Opus, not as an all-at-once full-book render stored as WAV. A typical novel would take about 63 MB and render in about 1 h 15 min with WebGPU. Listening to it afterwards would need about 365 MB of memory instead of 2.2 GB.

**Status (2026-12-07):** built into the app as *saved speech*: see the README's "Saved speech" section, `packages/voice/src/saved/` and `apps/web/src/voice/savedSpeech.ts`. The `fixedKs` change below now lives in `packages/voice`'s `KokoroVoice`. Still open: the Opus clarity check, a storage budget with eviction, and cleaning up orphaned segments.

**Try it:** the prototype in [`prototypes/prerender/`](../prototypes/prerender/README.md): `cd prototypes/prerender && npm run dev`, then open `http://localhost:5180/`. See "The prototype" below.

## How it was tested

- **Text:** 1,119 words of real prose (the built-in sample plus the 12 Voice Lab passages), split into 66 segments by the app's own `segmentEnds`, `gapAfter` and `spokenForm`. These are the same cuts and pauses the player uses.
- **Synthesis:** each segment went through the app's real synthesizers, one after another with nothing playing:
  - WebGPU in the browser;
  - the Python voice server (`workers/voice`, CPU provider);
  - the WASM engine, on the first 20 segments only.
- **Settings:** voice `am_eric` at Kokoro speed 1.3×. That's the speed the player uses up to about 600 wpm; the browser's pitch-preserving stretch does the rest.
- **Compression:** the WAV output was encoded to Opus with WebCodecs `AudioEncoder` at 16, 24 and 32 kbps (mono, 24 kHz).

## Results from the sample

| Engine | Model load | Rendering speed | Words rendered per minute |
|---|---|---|---|
| WebGPU (this device) | 6.8 s | **4.9× realtime** | 1,229 |
| Voice server, Python on the M2's CPU | already loaded | 2.6× realtime | 656 |
| WASM (this device, CPU) | 6.1 s | 1.4× realtime | 353 |

The sample produced 267 s of audio (252 s of speech plus pauses), which works out to 251.5 words per minute at 1.3×.

| Format | Bytes per word | Notes |
|---|---|---|
| WAV, 16-bit, 24 kHz (what the player makes now) | 11,455 | |
| Opus, 16 kbps | 478 | 24× smaller |
| Opus, 24 kbps | 705 | 16× smaller |
| Opus, 32 kbps | 938 | 12× smaller |
| Word timings (Float32 start times) | 4 | |

Opus encoding ran at about 125× realtime, so compressing adds almost nothing to the render time.

## Extrapolated to whole books

| Book | Words | Listening time at 1.3× | Render: WebGPU | Render: server (M2 CPU) | Render: WASM | WAV | Opus 16k | **Opus 24k** | Opus 32k |
|---|---|---|---|---|---|---|---|---|---|
| Novella | 30,000 | 2 h | 24 min | 46 min | 1 h 25 min | 344 MB | 14 MB | **21 MB** | 28 MB |
| Typical novel | 90,000 | 6 h | 1 h 13 min | 2 h 17 min | 4 h 15 min | 1.03 GB | 43 MB | **63 MB** | 84 MB |
| Long non-fiction | 150,000 | 10 h | 2 h 2 min | 3 h 49 min | 7 h 5 min | 1.72 GB | 72 MB | **106 MB** | 141 MB |
| Very long (*Moby-Dick*) | 210,000 | 14 h | 2 h 51 min | 5 h 20 min | 9 h 56 min | 2.41 GB | 100 MB | **148 MB** | 197 MB |

Word timings add less than 1 MB per book. Rendering speed scales linearly with word count: the WebGPU rate stayed steady across all 66 segments, and time outside synthesis was under 1%.

**One render covers most reading speeds.** At 1.3×, the browser can stretch the audio up to 2.4× with the best clarity the clarity tests measured, which reaches about **600 wpm**. Stretching up to the player's 4× limit reaches about **1,000 wpm**, but stretching that far hasn't been tested for clarity. Readers above 600 wpm would need either the extra stretch or a second render at a faster Kokoro speed (the clarity tests found Kokoro ≤2.5× ahead at 750 wpm).

## What it gains, and what it doesn't

**Gains**
- **Memory while listening:** about **365 MB instead of 2.2 GB**. The model isn't loaded at all (see `docs/performance.md`).
- **Devices that can't keep up live.** Live speech needs synthesis faster than playback. At 1.4× realtime, WASM keeps up live only to about 350 wpm. Pre-rendered audio plays at any speed on any device, including phones and machines without WebGPU.
- **Instant start and seeking,** with no model load (2–7 s) and no buffering.
- **Offline listening** without a GPU, alongside the Phase 5 offline app.
- **Server-rendered books (Phase 6).** A book rendered once on the server can be downloaded by every device and every listen. This is where the compute saving really adds up.

**No gain**
- **Rendering on the same device doesn't reduce compute.** It's the same synthesis work, done earlier. It only saves anything if the book is listened to more than once, or the render happens somewhere else.
- **Memory during the render.** The model holds about 2.2 GB for the whole render, about 1 h 15 min for a typical novel. That's significant on an 8 GB machine like this one.

## Design implications

These choices would keep the cache valid and small:

1. **Store Opus, not WAV.** At 24 kbps a typical novel is about 63 MB, which fits easily in the browser's storage (OPFS). A WAV render is about 1 GB per novel, which isn't practical.
2. **Leave the pauses out of the stored audio.** The player currently adds each segment's pause to its audio. If pre-rendered segments store only the speech and play the silence separately, changing smart pauses or the pause scale doesn't invalidate the render.
3. **Key segments by their own content, not the whole plan.** Today's cache key includes the reading plan's `planVersion`, which changes whenever any clean-up mark is accepted or rejected. That would invalidate the whole book. A key built from each segment's spoken words, voice and Kokoro speed means an edit re-renders only the segments it touches.
4. **Render ahead progressively, not all at once.** Render from the reading position forward (the next few chapters, or the whole book in the background), with pause and resume. Play rendered segments when they exist and fall back to live synthesis when they don't; that is the planned `kokoro-cached` engine. The listener never waits an hour for a whole book.
5. **Unload the model as soon as the render finishes or pauses.** The idle unload added for memory does this already.
6. **Plan for playback of Opus.** WebCodecs produces raw Opus packets. The packets need either a small Ogg or WebM wrapper so `<audio>` can play them, or decoding with `AudioDecoder` (also very fast) into the WAV blob the player already plays.
7. **Budgets:** one render per voice per book. Show its size and allow removing it; the Phase 5 storage budget and eviction apply.

## Still to check before building

- **Clarity after Opus at playback speed.** This wasn't measured: Whisper isn't installed here, and setting it up means a large download. The check would run the clarity method (Whisper WER at 450, 600 and 750 wpm) on WAV and on Opus at 16, 24 and 32 kbps after the browser's stretch. 24 kbps is a cautious choice for 24 kHz speech; 16 kbps would save another third if it holds up.
- **Rendering in a background tab.** Chrome may throttle WebGPU work in hidden tabs. All the numbers here are from a foreground page.
- **Phones and other machines.** Only this M2 was measured. On phones, WebGPU is often absent or slower, so the server path matters more there.
- **A GPU server.** The voice server here used the M2's CPU (2.6×). A machine with a CUDA GPU would render much faster, which matters for a shared Phase 6 render queue.

## The prototype

`prototypes/prerender/` renders a book file or the sample, and plays it back from storage through a copy of the app's scheduler (`KokoroVoice`) with the same pace, smart pause, pause length and word sync controls as the reader. It follows the design above: Opus in OPFS, one file per segment keyed by its words, pauses added at playback, render-ahead from the listening position, and an optional live voice for parts not rendered yet.

What building it showed (M2, headless Chrome):

- **Measured as predicted.** The sample rendered at 4.2× realtime and took 715 bytes per word at 24 kbps (about 64 MB for a novel). Playback from storage at 600 wpm used Kokoro ×1.3 with ×2.39 stretch and never loaded the model.
- **Listening while it renders works,** at 450 wpm with rendering still at 4.4× realtime. When playback jumps ahead, the renderer follows it there.
- **Mid-sentence seeks need a lookup by suffix.** After a seek, the player asks for the rest of a sentence, not a whole stored segment. The stored synthesizer finds the segment that ends with those words and cuts its audio at the right word.
- **The end of the rendered part isn't an error.** A missing segment gets a short silence, and playback stops when it reaches it (or uses the live voice, if allowed). Treating it as a failure made the player give up after three misses.
- **Opus timing.** Chrome's Opus round trip decodes at 48 kHz and is 3.2 ms late. The prototype measures this once at start-up and trims it, so stored word timings stay exact.
- **The scheduler needs one change: audio at a fixed Kokoro speed.** The app's `KokoroVoice` asks for each segment at the Kokoro speed it picks for the current pace. Stored audio exists at one speed only, so the scheduler must accept audio that says what speed it was made at (`fixedKs`) and stretch from that instead of asking again. The prototype carries this in its own copy (`prototypes/prerender/src/kokoroVoice.ts`, three lines marked `prerender:`). Shipping the feature means making the same change in `packages/voice`.
- **The library needs the app's origin.** The prototype runs on its own port, so it can't read the app's library or clean-up marks, and takes book files instead. Inside the app this falls away.
- **Decoding is cheap:** about 20 ms per segment, on the main thread.
- **Memory readout.** Chrome's in-page measurement (`measureUserAgentSpecificMemory`) sees the page plus the voice worker: about 860 MB with the model loaded, against a few MB from storage. It doesn't include GPU memory. Taken while rendering, it stalled one synthesis call for about 80 s, so the prototype allows it only while not rendering.

## Recommendation

Build this as part of Phase 5, in this order:

1. **The clarity check** of Opus under stretch. It's a quick decision gate for the bitrate.
2. **The `kokoro-cached` engine and render-ahead,** using the design above: Opus in OPFS, segment keys by content, pauses applied at playback, and fallback to live synthesis.
3. **"Download for listening"** for a whole book, rendered in the background with progress, pause and resume, and the model unloaded afterwards.
4. **Phase 6:** the same files rendered by the server's voice queue and shared between devices. This is the biggest win, especially for phones.

The test scripts are not in the repo; they were scratch files for this study.
