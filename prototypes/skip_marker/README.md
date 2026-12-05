# Skip Marker

Marks the text in an EPUB or PDF that a reader should skip: running headers and footers, page numbers, URLs, footnote markers, footnotes, captions, contents pages, copyright pages, or anything you describe in your own words. Rules find the easy cases for free. An AI model of your choice finds the rest. You review every proposal on the **real page of the book**, accepting or rejecting it the way you would a diff in VS Code or Cursor. The result is saved as a skip map next to the book; the book itself is never changed.

## Run

From the `prototypes/` directory:

```sh
python -m skip_marker            # then open http://127.0.0.1:8766
```

Nothing needs installing. For API providers, put keys in `skip_marker/.env` (gitignored):

```sh
GEMINI_API_KEY=...
```

For `claude -p`, [Claude Code](https://claude.com/claude-code) must be installed and signed in; it uses your Claude subscription. The `anthropic` provider type needs `pip install anthropic`, then `ant auth login` (or set `ANTHROPIC_API_KEY`).

Options: `--port N`, `--open`.

## Using it

1. **Open a book** (button, or drop it on the page). It's parsed in your browser by the same code as the focal reader, so word positions match the reader exactly.
2. **Choose what to skip.** Tick categories, and optionally describe more in your own words ("epigraphs at chapter starts", "the About the Author page"). These choices are remembered.
3. **Run.** *Rules only* is instant and free. *Run AI* runs the rules first, then the provider you picked, and optionally a second model as reviewer. Progress, token use and an estimated cost (at API list prices) show while it runs. *Cancel* keeps what was found so far.
4. **Review.** Proposed skips are struck through in red on the page. The bar above the page shows the selected mark: its category, its source (rule or model), confidence, the model's reason, and the reviewer's verdict.
   - **Skip it** (`a`) or **Keep it** (`r`), then it moves to the next mark.
   - `j`/`k` move between marks. `A`/`R` decide every shown mark in the category. `u` undoes.
   - The side list groups marks by category with *✓ all* / *✗ all*. Filter it by status, by source, or to marks the reviewer disputed.
5. **Add your own.** Select text (EPUB), or click a word and shift-click another (PDF), then press `s`.
6. **Save.** Your work autosaves in the browser and comes back when you open the same file again (it's matched by the file's SHA-256). *Export* gives:
   - **Skip map** (`.skipmap.json`): every mark and decision. *Import* loads it again, even for a slightly different edition: marks are found again by their words, and any that can't be found are listed as *lost*.
   - **Clean text**: the book without accepted skips.
   - **Clean EPUB**: a copy of the book with accepted skips wrapped in `<span class="skip" hidden>`; nothing else changes.
   - **Blocks**: the parsed book, for the command line and evaluations.

Rejected marks are kept, so running again won't propose them a second time. Running again never changes a decision you've made.

## Why a skip map, not an edited book

- **The reader shows the original page.** The final reader displays the real page so you can see you're reading the actual book. Skips therefore have to be overlays on the original. An edited copy would only have to be mapped back to it.
- **It works for PDFs.** A PDF can't usefully be turned into an edited EPUB.
- **Every decision can be undone.** A mark keeps its source, reason and status, so any decision can be reversed or re-reviewed.
- **The cleaned EPUB stays available.** It's an export for other apps, made from the original plus the skip map.

In the reader, accepted marks become a "skip" bit in the book's word flags (bit 1 already means paragraph end). Playback and speech pass over those words. The page view can show them with this prototype's overlay styles.

## AI providers

Profiles live in `providers.json`, which is created on first run with these defaults:

| Profile | What | Strategy |
| --- | --- | --- |
| `claude-cli`, `claude-cli-haiku` | Claude Code in print mode (`claude -p`), on your subscription | json, whole book |
| `gemini-flash-lite` | Gemini through its OpenAI-compatible endpoint | tools, small windows |
| `gemini-flash-lite-json` | The same model without tools | json, windows |
| `anthropic-haiku` | Anthropic API (official SDK) | json, whole book |
| `ollama` | A local model through Ollama's OpenAI-compatible API | json, small windows |

Any OpenAI-compatible endpoint works by adding a profile with `type`, `base_url`, `model` and `key_env`. That includes OpenAI, OpenRouter, LM Studio, llama.cpp and vLLM.

**Strategies:**
- **json:** the model reads blocks and returns one JSON list of marks. The default window is large enough for a whole book, so `claude -p` (or any long-context model) handles a book in a single call, with no tools and no page-by-page loop. Marks that don't check out are dropped, and the model gets one chance to fix them.
- **tools:** for small or cheap models. The book is cut into windows of about 12k characters. Each window starts with a summary of the whole book: its most repeated lines and the marks already found. The model works through the window with `mark_skip`, `unmark`, `view_blocks`, `search`, `list_marks` and `done`. Each call is checked: an unknown block, a category you didn't enable, or a range that's too large gets a precise error back, so the model can correct itself. A model that only talks is nudged once.
- **Reviewer:** any profile can review another's proposals. It sees each mark with the blocks around it and answers agree or disagree. Disputed marks stay pending and get a ⚑, so nothing is dropped silently.
- **Votes:** runs the processor K times and keeps only marks that most runs agree on. This makes small models steadier.

**Models never write text into the book.** They see the book as numbered blocks with layout hints. A PDF block shows its page, its position on the page, its font size relative to body text, and how many pages repeat it. An EPUB block shows its HTML context, such as `aside[endnote]`. A model can only point at block ids, or at word positions inside a block. Anything that doesn't resolve to real words is rejected.

## Command line and evaluation

```sh
python -m skip_marker.process book.blocks.json --provider claude-cli-haiku --review claude-cli-haiku -o out.json
python -m skip_marker.eval --provider claude-cli-haiku --provider gemini-flash-lite --review claude-cli-haiku
python -m unittest discover -s skip_marker/tests -t .
```

`eval` scores providers against hand-labelled fixtures in `eval/fixtures/`, giving per-word precision and recall for each category, plus run time and cost. One synthetic fixture is included (`python -m skip_marker.eval.synth` remakes it).

To add a real book as a fixture:
1. Review it fully in the UI.
2. Export the skip map and the blocks.
3. Run `python -m skip_marker.eval.gold book.skipmap.json book.blocks.json --name mybook`.

On the synthetic fixture:
- Rules alone: 100% precision, 47% recall.
- `claude-cli-haiku` plus the same model as reviewer: 99% precision, 100% recall, in about 15 s over 2 calls.

## Files

- `server.py`: HTTP server (UI, `/api/blocks`, `/api/rules`, `/api/process`, progress as Server-Sent Events, cancel).
- `process.py`: the pipeline (rules → AI → merge → reviewer) and its command line.
- `config.py`: provider profiles, readiness checks, `.env` loading.
- `ai/doc.py`: blocks, documents and proposals.
- `ai/rules.py`: the deterministic pre-pass.
- `ai/validate.py`: resolves what models say into word ranges, and merges duplicates.
- `ai/prompts.py`: categories, prompts, the compact block format and JSON schemas.
- `ai/processors.py`: `JsonProcessor`, `ToolProcessor`, `Reviewer`, `Voting`.
- `ai/models/`: `claude_cli.py` (`claude -p`), `openai_compat.py` (Gemini, Ollama, OpenAI…), `anthropic_api.py`.
- `eval/`: scorer, synthetic fixture, gold-label helper.
- `tests/`: unit tests with a scripted model, plus a mock OpenAI-compatible server.
- `web/`: the review UI.
  - `js/blocks.js`: book → blocks.
  - `js/skipmap.js`: marks, undo, save and load, re-anchoring, autosave.
  - `js/pdfview.js`: PDF pages with overlays.
  - `js/exporter.js`: clean text and EPUB.
  - `js/app.js`: wiring.
  - `loaders.js`, `words.js` and `bookview.js` are copied from the focal reader. `bookview.js` has small hooks marked `skip_marker`.

## Limits

- **Footnote markers:** in EPUBs, note markers that are links are already left out of the reading stream, so they never appear as marks. In PDFs, a marker is found when it is a separate small, raised word. A marker printed glued to a word ("end.12") can't be marked on its own.
- **PDF layout:** lines are grouped into paragraphs by position and size, which can split or join oddly on complex layouts (multiple columns, sidebars). Scanned PDFs without a text layer have nothing to mark.
- **Marks are whole words.** A range can't start or end inside a word.
- **Clean EPUB:** a chapter is left unchanged, and listed in the log, if its raw markup yields different words than the sanitized copy used for reading. This is rare.
- **Not tested with live models here:** Gemini, Ollama and the Anthropic API path weren't run against real models while building this. The OpenAI-compatible adapter was tested against a mock server, and the Anthropic adapter's message conversion is unit-tested.
