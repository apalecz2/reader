/* Synthetic books that exercise the tricky parts of the word walker and loaders:
 * footnote markers, drop caps, bracketed refs, dashes, soft hyphens, invisible
 * characters, nested blocks, nav and NCX tables of contents, anchors. */
import JSZip from 'jszip';

const XHTML = (body: string, head = '') => `<?xml version="1.0" encoding="utf-8"?>
<!DOCTYPE html>
<html xmlns="http://www.w3.org/1999/xhtml" xmlns:epub="http://www.idpf.org/2007/ops">
<head><title>t</title>${head}</head><body>${body}</body></html>`;

export const CHAPTER_1 = XHTML(`
<h1 id="ch1">Chapter One</h1>
<p><span class="dropcap">T</span>he first line of the book—with a dash—and a note.<a href="notes.xhtml#n1" epub:type="noteref">1</a> Then more text.</p>
<p>A claim.[12] And [3]another with brackets, soft­hyphen and zero​width.</p>
<blockquote><p>Quoted <em>em</em>phasis inside a <b>block</b>quote.</p></blockquote>
<p id="para3">Third paragraph; it has a semicolon: and a colon, plus “quotes.”</p>
<ul><li>List item one</li><li>List item <a href="#para3">two</a> with a link</li></ul>
<p>Star note∗ and a dagger<a href="notes.xhtml#n2">†</a> marker.</p>
<p><img src="img/fig.png" alt="fig"/>After the image.<br/>After a break.</p>
<script>alert('x')</script><style>p{color:red}</style>
<p style="width:10em;height:3em;color:blue" onclick="evil()">Styled paragraph.</p>
`, '<link rel="stylesheet" href="../css/book.css"/>');

export const CHAPTER_2 = XHTML(`
<section epub:type="chapter"><h2 id="ch2">Chapter Two</h2>
<div><div><p>Deeply nested text.</p></div>A trailing text node.</div>
<table><tr><td>Cell one</td><td>Cell two</td></tr></table>
<p>Numbers 1990 and 3.14 and visit https://example.com/page now.</p>
<p id="end">The end… really? Yes!</p></section>
`);

export const NOTES = XHTML(`
<aside id="n1" epub:type="footnote"><p>1. A footnote.</p></aside>
<aside id="n2"><p>† A dagger note.</p></aside>
`);

export const NAV = XHTML(`
<nav epub:type="toc"><ol>
  <li><a href="text/ch1.xhtml#ch1">Chapter One</a>
    <ol><li><a href="text/ch1.xhtml#para3">Third paragraph</a></li></ol></li>
  <li><a href="text/ch2.xhtml">Chapter Two</a></li>
  <li><a href="text/notes.xhtml">Notes</a></li>
</ol></nav>`);

export const NCX = `<?xml version="1.0"?>
<ncx xmlns="http://www.daisy.org/z3986/2005/ncx/"><navMap>
<navPoint id="a"><navLabel><text>One (ncx)</text></navLabel><content src="text/ch1.xhtml"/>
  <navPoint id="a1"><navLabel><text>Para 3 (ncx)</text></navLabel><content src="text/ch1.xhtml#para3"/></navPoint>
</navPoint>
<navPoint id="b"><navLabel><text>Two (ncx)</text></navLabel><content src="text/ch2.xhtml#ch2"/></navPoint>
</navMap></ncx>`;

export async function makeEpub(opts: { nav: boolean; ncx: boolean }): Promise<File> {
  const zip = new JSZip();
  zip.file('mimetype', 'application/epub+zip');
  zip.file('META-INF/container.xml', `<?xml version="1.0"?>
<container version="1.0" xmlns="urn:oasis:names:tc:opendocument:xmlns:container">
<rootfiles><rootfile full-path="OEBPS/content.opf" media-type="application/oebps-package+xml"/></rootfiles></container>`);
  const navItem = opts.nav ? '<item id="nav" href="nav.xhtml" media-type="application/xhtml+xml" properties="nav"/>' : '';
  const ncxItem = opts.ncx ? '<item id="ncx" href="toc.ncx" media-type="application/x-dtbncx+xml"/>' : '';
  zip.file('OEBPS/content.opf', `<?xml version="1.0"?>
<package xmlns="http://www.idpf.org/2007/opf" version="3.0">
<metadata xmlns:dc="http://purl.org/dc/elements/1.1/"><dc:title>Synthetic  Book</dc:title><dc:creator>A. Writer</dc:creator><dc:language>en</dc:language><meta name="cover" content="cov"/></metadata>
<manifest>
${navItem}${ncxItem}
<item id="c1" href="text/ch1.xhtml" media-type="application/xhtml+xml"/>
<item id="c2" href="text/ch2.xhtml" media-type="application/xhtml+xml"/>
<item id="nt" href="text/notes.xhtml" media-type="application/xhtml+xml"/>
<item id="css" href="css/book.css" media-type="text/css"/>
<item id="cov" href="img/cover.png" media-type="image/png"/>
</manifest>
<spine${opts.ncx ? ' toc="ncx"' : ''}><itemref idref="c1"/><itemref idref="c2"/><itemref idref="nt"/></spine>
</package>`);
  if (opts.nav) zip.file('OEBPS/nav.xhtml', NAV);
  if (opts.ncx) zip.file('OEBPS/toc.ncx', NCX);
  zip.file('OEBPS/text/ch1.xhtml', CHAPTER_1);
  zip.file('OEBPS/text/ch2.xhtml', CHAPTER_2);
  zip.file('OEBPS/text/notes.xhtml', NOTES);
  zip.file('OEBPS/css/book.css', 'img { width: 50%; } p { color: black; }');
  zip.file('OEBPS/img/cover.png', new Uint8Array([137, 80, 78, 71]));
  const blob = await zip.generateAsync({ type: 'arraybuffer' });
  return new File([blob], 'synthetic.epub', { type: 'application/epub+zip' });
}

export const PLAIN_TEXT = `Chapter 1: Beginnings

It was a dark and stormy night; the rain fell in torrents — except at occasional intervals.

Another paragraph
that wraps over lines
without blank lines between.

II

Second part, with numbers 42 and an ellipsis…

Epilogue

Fin.`;

export const HTML_FILE = `<!doctype html><html><head><title>x</title></head><body>
<h1 id="top">Heading One</h1><p>Some <i>inline</i> text.</p>
<h2 id="sub">Sub heading</h2><p>More text here.<sup><a href="#fn1">2</a></sup></p>
<h3>No id heading</h3><p id="fn1">Footnote text.</p></body></html>`;
