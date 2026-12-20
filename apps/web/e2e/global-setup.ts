/* Once per run: write the test books, for every worker to add. */
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { epubBytes, pdfBytes } from './books';

export default async function globalSetup() {
  const dir = mkdtempSync(join(tmpdir(), 'reader-e2e-books-'));
  writeFileSync(join(dir, 'e2e-book.epub'), await epubBytes());
  writeFileSync(join(dir, 'e2e-doc.pdf'), pdfBytes());
  process.env.E2E_BOOKS = dir; // workers inherit it
}
