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

## Recommended settings

The defaults are tuned on a real book: a Penguin Classics EPUB of about 100k words, with an introduction, endnotes, a glossary, a further reading section and text-critical notes. They are:
- **Categories:** everything that is reference apparatus: headers and footers, page numbers, URLs, note markers, note text, captions, contents, index, copyright and publisher pages, citations. Plus the three "read differently" categories (glued markers, numbering, abbreviations; see below), which don't change what is skipped.
- **Also skip:** "back matter for reference: glossary, further reading / bibliography, notes".
- **Provider:** `claude-cli-haiku`. **Reviewer:** none. **Votes:** 1.

| Setting | Precision | Recall | Notes |
| --- | --- | --- | --- |
| Rules only, old defaults | 100% | 0% | EPUBs have no running headers; only 2 URLs found |
| Haiku, all categories, no instructions | 100% | 85% | Missed the glossary and further reading: no category names them |
| Haiku, "glossaries and other reference lists" | 100% | 97–100% | Further reading (a prose essay) kept in 3 of 5 runs |
| Haiku, current default instructions | 100% | 100% | 5 of 5 runs (2 with the rewording categories on) |
| Sonnet, same as above | 100% | 97–100% | Not more accurate; uses more of your plan |
| Haiku + Haiku reviewer | 100% | 90% | The reviewer disputed correct front-matter and notes marks |
| Haiku, 3 votes | 100% | 97% | Three times the tokens for no gain |

Each run is one call of about 137k input tokens and takes about 15 s.
- **Precision was 100% in every run.** No body text was ever marked.
- **The wording of the free-text preference mattered more than the model.** Name the sections you mean.
- **A reviewer and votes are for weak models**, where they can catch false positives. On a whole-book pass with Claude they only lowered recall.

## Spoken-form replacements ("read differently")

Skipping can only drop words. Some text has to be *said* differently instead: glued markers such as
`end.12` or `gods∗`, headings such as "IV 13" (read as "four thirteen", or "I 1" as the pronoun "I"),
and abbreviations such as "c. AD 86" or "i.e.". These are marks too: a mark with a `say` string means
words [w0, w1) are spoken as `say`. A skip is a mark with no `say`. The book is never edited, the page and
the RSVP word still show the printed words, and only speech changes.

| Category | Source | Example |
|---|---|---|
| `glued_marker` | rule | `gods∗` → "gods", `end.12` → "end." (not `c.284`, `III.11`, `p.12`) |
| `abbreviation` | rule | `i.e.` → "that is", `c.`/`c.284` → "circa (284)", `AD 95` → "A.D. 95", `pp. 4` → "pages 4", `§` → "section" |
| `numbering` | rule + AI | rule: a heading "IV 13 …" under "BOOK IV" → "Book 4, discourse 13" (the unit name comes from the book's title and headings). AI: references in running text ("cf. I 29, 18") |
| `reword` | you | anything you type; never offered to models |

All three model-facing categories are on by default. On the Epictetus book the rules alone produce 172
rewordings (64 headings, 105 abbreviations, 3 markers) and skip results don't change (100% / 100%).

**Guarding against invented text** (`ai/spoken.py: check_say`, applied to every model rewording): a
replacement covers at most 8 words and says at most 16. It may only use words from the same block, number
words, a short list of expansions ("circa", "that is", "section"…), and the names the book uses in its own
short headings ("Book", "Discourse"). It may not introduce a number that isn't in the original (roman
numerals count by value). Violations go back to the model as errors, the same as bad block ids. Models
call `reword` (tool loop) or give `say` (JSON). Your own rewordings are not checked.

**Review UI:** pending rewordings have a purple wavy underline and accepted ones a dotted underline. The
inspector shows `printed → spoken` with an editable "Spoken as" field: Enter saves (and accepts), `u` undoes.
"Read as printed" rejects. To reword your own selection, select words and press `e` (up to 12 words). Where a
skip and a rewording overlap, the skip wins.

**Reader integration:** `SkipMap.spoken()` returns `{skip, say}`: `skip[i]` is 1 for skipped words and 2
for replaced words, and `say.get(w0) = {w1, text}`. The speech planner speaks `text` at `w0`, moves past `w1`,
and keeps highlighting the original range. The "Spoken text" export and the "Clean EPUB" export
(`<span class="said">` before the hidden original) apply the same plan.

**Model notes:** Haiku in a whole-book call didn't propose numbering at all, and on its own it mislabels
references to other works (it read "Annals VI 22", Tacitus, as this book's Book 6). Sonnet found every
heading. This is why headings are handled by a rule, leaving the AI only the inline references that need
context.

## Command line and evaluation

```sh
python -m skip_marker.process book.blocks.json --provider claude-cli-haiku --review claude-cli-haiku -o out.json
python -m skip_marker.eval --provider claude-cli-haiku --provider gemini-flash-lite --review claude-cli-haiku
python -m unittest discover -s skip_marker/tests -t .
```

`eval` scores providers against hand-labelled fixtures in `eval/fixtures/`, or in another folder with `--fixtures DIR`, giving per-word precision and recall for each category, plus run time and cost. A gold file may list `ignore` ranges for judgement calls, which are not scored. `--categories` and `--instructions` override the fixture's preferences, to compare settings. One synthetic fixture is included (`python -m skip_marker.eval.synth` remakes it).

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
- `ai/spoken.py`: spoken-form replacement rules and the `check_say` guard.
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

- **Footnote markers:** in EPUBs, note markers that are links are already left out of the reading stream, so they never appear as marks. In PDFs, a marker is found when it is a separate small, raised word. A marker printed glued to a word ("end.12") can't be skipped on its own; the `glued_marker` rewording reads it as "end." instead.
- **PDF layout:** lines are grouped into paragraphs by position and size, which can split or join oddly on complex layouts (multiple columns, sidebars). Scanned PDFs without a text layer have nothing to mark.
- **Marks are whole words.** A range can't start or end inside a word.
- **Clean EPUB:** a chapter is left unchanged, and listed in the log, if its raw markup yields different words than the sanitized copy used for reading. This is rare.
- **Not tested with live models here:** Gemini, Ollama and the Anthropic API path weren't run against real models while building this. The OpenAI-compatible adapter was tested against a mock server, and the Anthropic adapter's message conversion is unit-tested.
