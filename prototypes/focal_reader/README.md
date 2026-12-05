# Focal Reader

A speed reader for EPUB, PDF, and text files. It shows one word at a time in a fixed spot. Each word is lined up on its "focus letter" (shown in red), so your eyes don't have to move.

## Run

Double-click `index.html`, or serve the folder:

```sh
python3 -m http.server 8000   # then open http://localhost:8000
```

Everything runs in your browser. Your books are never uploaded. pdf.js and JSZip are included in `lib/`, so the app also works offline.

## Features

- **Library (H):** The app opens on your library, where books are grouped into **Continue reading**, **Not started**, and **Finished**.
  - Each book shows its cover, current chapter, progress, and an estimate of the reading time left. Estimates use your current speed, including smart pauses when they're on.
  - Click a book to resume where you left off. You don't need to choose the file again, because a copy is saved in your browser's storage on this device. Nothing is uploaded.
  - Press H to switch between the library and the open book. Hover over a book and click the × to remove it.
- **Formats:** EPUB (2 and 3), PDF (with a text layer), TXT/MD, and HTML.
- **Fixed focus point:** Each word is centred on its focus letter under the guide ticks. Words too long to fit are shrunk.
- **Smart pauses:** The reader pauses longer at commas, sentence ends, paragraph ends, and long words. **Slow start** eases in when you press play. Both can be turned off in Settings.
- **Skips footnote markers:** Footnote links like ¹ or *, and bracketed numbers like [3], aren't flashed or spoken, so "wisely.¹" reads as "wisely." with its sentence-end pause. They stay in the page view, where you can still click them.
- **Chapters:** The table of contents comes from the EPUB nav/NCX or the PDF outline. If a PDF has no outline, the list shows its pages. For text files, lines such as "Chapter 3" become chapters. Chapter boundaries appear as ticks on the progress bar.
- **Page view (P):** Shows the original book next to the reader, with the current word highlighted.
  - For EPUBs, this is the book as published, with its own styles, fonts, images and layout. Chapters and the short pieces between them (poems, epigraphs) run on continuously as you scroll.
  - For PDFs, this is the rendered page. For text files, this is the text.
  - Everything in the book is shown here, including footnote markers that the reader skips.
  - **Browse without losing your place:** use the chapter menu or the ‹ › buttons, scroll, or follow links (for example, to a footnote). The reader stays where it is. Click **Back to current word** (or the crosshair button) to return.
  - Click any word to start reading from there. Playing, or moving the reader, also brings the page view back to the current word.
  - **A− / A+** change the page's text size. The book button switches the page colour: match the app theme, Paper, Sepia or Night.
  - Drag the divider to resize the panel.
- **Read aloud (V):** Uses your browser's built-in voices. The voice sets the pace, and the word display and page highlight follow it word by word. Pick a voice in Settings.
  - Voices installed on your device keep the text in sync best. Online voices (marked in the list) may not report each word as it's spoken, so the display can't follow them.
  - Voices usually run slower than the set pace, because they pause at punctuation and between sentences. A readout next to the speed control shows the **actual** pace. Hover over it for details.
  - **Auto-match pace** is on by default (in Settings). It learns how fast each voice really speaks, measured in syllables, and sets the voice's speed so the whole book averages your set pace. A passage of short words naturally goes by a little faster and one of long words a little slower, but the voice's speed itself stays steady. Changes are gradual, and each voice's learned speed is remembered.
  - Every voice has a top speed. When a voice is pushed past it, the app detects this, shows **voice max**, and stops pushing. To check, it may briefly play one sentence a little slower while it learns a new voice at high speed.
  - Read aloud keeps playing in a background tab.
  - If a voice stalls or reports an error, the app resets it, skips the word it got stuck on, and keeps going. If the voice stalls three times within 45 seconds, the browser's speech engine is probably stuck. Read aloud then turns itself off and reading continues silently. Reloading the page usually fixes the engine; then press V to turn read aloud back on. If nothing has been spoken since the page loaded, the browser's own speech service is stuck, and the message tells you to quit the browser completely (⌘Q) and reopen it instead.
  - **Troubleshooting:** If read aloud becomes stuck or very slow, open Settings and choose **Reset voice**. This clears the app's speed adjustment for that voice and restarts the speech engine. **Copy speech log** copies a record of what the speech engine did to your clipboard. It includes the time of each word event, any stalls with the word they happened on, and memory information where the browser provides it. Web addresses are read aloud as "link", and symbol-only text such as "* * *" is shown but not spoken.
- **Keep screen awake:** While the reader is playing, your screen won't dim or start the screen saver, the same as when a video is playing. Normal sleep returns when you pause. You can turn this off in Settings.
- **Saved progress:** Your reading position is saved for each book. Your speed and other settings are also saved.

## Keyboard shortcuts

| Key | Action |
| --- | --- |
| Space | Play / pause |
| ↑ / ↓ | Speed ±25 wpm (Shift: ±100) |
| 1–9 | Speed presets (100–900 wpm) |
| ← / → | Previous / next word |
| Shift + ← / → | Previous / next sentence |
| , / . | Previous / next paragraph |
| [ / ] | Previous / next chapter |
| Home / End | Start of chapter / end of book |
| R | Rewind 10 words |
| T | Show/hide the table of contents |
| P | Show/hide page view |
| V | Turn read aloud on/off |
| − / = | Smaller / larger word |
| F | Fullscreen |
| O | Open a file |
| H | Switch between the library and the open book |
| ? | Show all shortcuts |

## Files

- `js/words.js`: splits text into words. The page view uses the same code, so its highlight always matches the word being shown.
- `js/bookview.js`: the page view for EPUB and text books. The book is shown in a frame so its styles can't affect the app. Scripts and network access are blocked inside it.
- `js/loaders.js`: reads EPUB, PDF, and text files.
- `js/library.js`: keeps the library (book files, details, and covers) in the browser's IndexedDB storage.
- `js/app.js`: playback, navigation, the table of contents, page view, and keyboard shortcuts.

## Limits

- Scanned PDFs with no text layer can't be read, because the app does no OCR.
- Words in PDFs with rotated or multi-column text may come out in an odd order.
