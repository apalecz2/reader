import type { Book, Progress } from '../book';
import { loadEpub } from './epub';
import { loadHtmlFile, loadText } from './html';
import { loadPdf } from './pdf';

/** Open any supported file: EPUB, PDF (text layer), HTML/XHTML, or plain text/markdown. */
export async function loadFile(file: Blob & { name: string; type?: string }, onProgress?: Progress): Promise<Book> {
  const name = file.name.toLowerCase();
  const base = file.name.replace(/\.[^.]+$/, '');
  if (name.endsWith('.epub')) return loadEpub(file, onProgress);
  if (name.endsWith('.pdf') || file.type === 'application/pdf') return loadPdf(file, onProgress);
  if (/\.(x?html?)$/.test(name)) return loadHtmlFile(await file.text(), base, onProgress);
  return loadText(await file.text(), base, onProgress);
}

export { loadEpub, loadPdf, loadText, loadHtmlFile };
export { configurePdf, extractPdfWords, pageOfWordIn, type Measure, type PdfjsLike } from './pdf';
export { buildHtmlBook, MAX_SECTION_WORDS, sectionToc, sourceSections, splitBody } from './html';
export { resolvePath, dirname, fragmentOf } from './paths';
