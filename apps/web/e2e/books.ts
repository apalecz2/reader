/* Test books for the end-to-end run: a 3-chapter EPUB and a 3-page PDF with an outline. */
import JSZip from 'jszip';

const XHTML = (body: string) => `<?xml version="1.0" encoding="utf-8"?>
<!DOCTYPE html>
<html xmlns="http://www.w3.org/1999/xhtml" xmlns:epub="http://www.idpf.org/2007/ops">
<head><title>t</title><link rel="stylesheet" href="../css/book.css"/></head><body>${body}</body></html>`;

const para = (n: number, prefix: string) => Array.from({ length: n }, (_, i) =>
  `<p>${prefix} paragraph ${i + 1} has several ordinary words, then it ends. Another sentence follows here.</p>`).join('\n');

export async function epubBytes(): Promise<Uint8Array<ArrayBuffer>> {
  const zip = new JSZip();
  zip.file('mimetype', 'application/epub+zip');
  zip.file('META-INF/container.xml', `<?xml version="1.0"?><container version="1.0" xmlns="urn:oasis:names:tc:opendocument:xmlns:container"><rootfiles><rootfile full-path="OEBPS/content.opf" media-type="application/oebps-package+xml"/></rootfiles></container>`);
  zip.file('OEBPS/content.opf', `<?xml version="1.0"?>
<package xmlns="http://www.idpf.org/2007/opf" version="3.0"><metadata xmlns:dc="http://purl.org/dc/elements/1.1/"><dc:title>E2E Test Book</dc:title><dc:creator>Test Author</dc:creator><dc:language>en</dc:language></metadata>
<manifest><item id="nav" href="nav.xhtml" media-type="application/xhtml+xml" properties="nav"/>
<item id="c1" href="text/c1.xhtml" media-type="application/xhtml+xml"/><item id="c2" href="text/c2.xhtml" media-type="application/xhtml+xml"/><item id="c3" href="text/c3.xhtml" media-type="application/xhtml+xml"/>
<item id="css" href="css/book.css" media-type="text/css"/></manifest>
<spine><itemref idref="c1"/><itemref idref="c2"/><itemref idref="c3"/></spine></package>`);
  zip.file('OEBPS/nav.xhtml', XHTML(`<nav epub:type="toc"><ol><li><a href="text/c1.xhtml">Alpha Chapter</a></li><li><a href="text/c2.xhtml">Beta Chapter</a></li><li><a href="text/c3.xhtml">Gamma Chapter</a></li></ol></nav>`));
  zip.file('OEBPS/text/c1.xhtml', XHTML(`<h1>Alpha Chapter</h1>${para(8, 'Alpha')}`));
  zip.file('OEBPS/text/c2.xhtml', XHTML(`<h1>Beta Chapter</h1>${para(8, 'Beta')}`));
  zip.file('OEBPS/text/c3.xhtml', XHTML(`<h1>Gamma Chapter</h1>${para(4, 'Gamma')}
<p>42</p>
<p>Notes live at https://example.org/notes for readers.</p>
<p>Some birds, e.g. ravens, talk back.</p>
${para(4, 'Delta')}`));
  zip.file('OEBPS/css/book.css', 'h1 { color: #335; } p { text-indent: 1em; }');
  return zip.generateAsync({ type: 'uint8array' }) as Promise<Uint8Array<ArrayBuffer>>;
}

/** A hand-assembled PDF: Helvetica text, three pages, an outline entry per page and one mid-page. */
export function pdfBytes(): Uint8Array<ArrayBuffer> {
  const pages = ['First page words are here for reading', 'Second page continues the story onward', 'Third page brings the very end'];
  const objs: (string | null)[] = [];
  const add = (s: string | null) => { objs.push(s); return objs.length; };
  const catalog = add(null);
  const pagesId = add(null);
  const font = add('<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>');
  const pageIds: number[] = [];
  for (const text of pages) {
    const content = `BT /F1 18 Tf 72 720 Td (${text}) Tj 0 -28 Td (More text on this line.) Tj ET`;
    const c = add(`<< /Length ${content.length} >>\nstream\n${content}\nendstream`);
    pageIds.push(add(`<< /Type /Page /Parent ${pagesId} 0 R /MediaBox [0 0 612 792] /Contents ${c} 0 R /Resources << /Font << /F1 ${font} 0 R >> >> >>`));
  }
  const outlines = add(null);
  // one entry per page, plus one starting mid-page (its second line), as real outlines often do
  const entries: [string, number, string][] = [['Part 1', 0, '/Fit'], ['Part 2', 1, '/Fit'], ['Part 2b', 1, '/XYZ 0 700 null'], ['Part 3', 2, '/Fit']];
  const items = entries.map(() => add(null));
  items.forEach((id, i) => {
    const [title, pi, fit] = entries[i];
    objs[id - 1] = `<< /Title (${title}) /Parent ${outlines} 0 R /Dest [${pageIds[pi]} 0 R ${fit}]${i ? ` /Prev ${items[i - 1]} 0 R` : ''}${i < items.length - 1 ? ` /Next ${items[i + 1]} 0 R` : ''} >>`;
  });
  objs[outlines - 1] = `<< /Type /Outlines /First ${items[0]} 0 R /Last ${items.at(-1)} 0 R /Count ${items.length} >>`;
  objs[pagesId - 1] = `<< /Type /Pages /Kids [${pageIds.map((p) => `${p} 0 R`).join(' ')}] /Count ${pageIds.length} >>`;
  objs[catalog - 1] = `<< /Type /Catalog /Pages ${pagesId} 0 R /Outlines ${outlines} 0 R >>`;
  let out = '%PDF-1.4\n';
  const offsets: number[] = [];
  objs.forEach((o, i) => { offsets.push(out.length); out += `${i + 1} 0 obj\n${o}\nendobj\n`; });
  const xref = out.length;
  out += `xref\n0 ${objs.length + 1}\n0000000000 65535 f \n` + offsets.map((o) => `${String(o).padStart(10, '0')} 00000 n \n`).join('');
  out += `trailer\n<< /Size ${objs.length + 1} /Root ${catalog} 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
  return new Uint8Array(Buffer.from(out, 'latin1'));
}
