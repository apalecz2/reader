/* EPUB 2/3 loader. */
import JSZip from 'jszip';
import type { HtmlBook, Progress, TocEntry } from '../book';
import { extractSizeRules, type SizeRule } from '../words';
import { buildHtmlBook, sectionToc } from './html';
import { byTag, cleanLabel, dirname, fragmentOf, parseXML, resolvePath } from './paths';

interface ManifestItem { id: string; path: string; type: string; props: string }
interface RawTocEntry { label: string; depth: number; path: string; frag: string }

export async function loadEpub(file: Blob & { name: string }, onProgress?: Progress): Promise<HtmlBook> {
  const zip = await JSZip.loadAsync(file);
  const lowerMap: Record<string, string> = {};
  zip.forEach((p) => { lowerMap[p.toLowerCase()] = p; });
  const getFile = (p: string) => zip.file(p) || (lowerMap[p.toLowerCase()] ? zip.file(lowerMap[p.toLowerCase()]) : null);
  const readText = async (p: string) => { const f = getFile(p); return f ? f.async('string') : null; };

  const containerXml = await readText('META-INF/container.xml');
  if (!containerXml) throw new Error('Not a valid EPUB (missing META-INF/container.xml).');
  const rootfile = byTag(parseXML(containerXml), 'rootfile')[0];
  const opfPath = rootfile && rootfile.getAttribute('full-path');
  if (!opfPath) throw new Error('EPUB has no package document.');
  const opfText = await readText(opfPath);
  if (!opfText) throw new Error('EPUB package document not found: ' + opfPath);
  const opf = parseXML(opfText);
  const opfDir = dirname(opfPath);

  const title = cleanLabel(byTag(opf, 'title')[0]?.textContent) || file.name.replace(/\.epub$/i, '');
  const author = cleanLabel(byTag(opf, 'creator')[0]?.textContent);

  const manifest: Record<string, ManifestItem> = {};
  for (const it of byTag(opf, 'item')) {
    manifest[it.getAttribute('id')!] = {
      id: it.getAttribute('id')!,
      path: resolvePath(opfDir, it.getAttribute('href')),
      type: it.getAttribute('media-type') || '',
      props: it.getAttribute('properties') || '',
    };
  }
  const spineEl = byTag(opf, 'spine')[0];
  const spineItems = byTag(opf, 'itemref')
    .map((r) => manifest[r.getAttribute('idref')!])
    .filter((m) => m && /html|xml/i.test(m.type) && !/ncx/i.test(m.type));
  if (!spineItems.length) throw new Error('EPUB has no readable chapters.');

  const raw = [];
  for (let i = 0; i < spineItems.length; i++) {
    const html = (await readText(spineItems[i].path)) || '';
    raw.push({ html, path: spineItems[i].path });
    onProgress?.(0.4 * (i + 1) / spineItems.length);
  }
  const lang = cleanLabel(byTag(opf, 'language')[0]?.textContent);
  const book = await buildHtmlBook({ title, author, zip, lang }, raw, (f) => onProgress?.(0.4 + 0.55 * f));

  // cover image: EPUB3 "cover-image" property, EPUB2 <meta name="cover">, or an image named like a cover
  const items = Object.values(manifest);
  let cover = items.find((m) => /\bcover-image\b/.test(m.props));
  if (!cover) {
    const meta = byTag(opf, 'meta').find((m) => m.getAttribute('name') === 'cover');
    if (meta) cover = manifest[meta.getAttribute('content')!];
  }
  if (!cover || !/^image\//.test(cover.type)) cover = items.find((m) => /^image\//.test(m.type) && /cover/i.test(m.id + ' ' + m.path));
  book.coverPath = cover && /^image\//.test(cover.type) ? cover.path : null;

  // sizing rules from the book's linked stylesheets (so images keep their intended size)
  const cssCache = new Map<string, SizeRule[]>();
  for (const s of book.sections) {
    const linked: SizeRule[] = [];
    for (const p of s.cssPaths) {
      if (!cssCache.has(p)) cssCache.set(p, extractSizeRules((await readText(p)) || ''));
      linked.push(...cssCache.get(p)!);
    }
    s.sizeRules = linked.concat(s.sizeRules); // inline <style> comes after links
  }

  // ---- table of contents
  const pathToSection: Record<string, number> = {};
  book.sections.forEach((s, i) => { if (!(s.path in pathToSection)) pathToSection[s.path] = i; });
  const target = (path: string, frag: string) => {
    const si = pathToSection[path];
    if (si === undefined) return -1;
    const s = book.sections[si];
    const local = frag && s.anchors[frag] !== undefined ? s.anchors[frag] : 0;
    return Math.min(s.start + local, Math.max(0, book.words.length - 1));
  };
  book.resolveHref = (fromPath, href) => target(resolvePath(dirname(fromPath), href), fragmentOf(href));

  let entries: RawTocEntry[] = [];
  const navItem = items.find((m) => /\bnav\b/.test(m.props));
  if (navItem) {
    const navText = await readText(navItem.path);
    if (navText) entries = parseNavToc(navText, dirname(navItem.path));
  }
  if (!entries.length) {
    const tocId = spineEl && spineEl.getAttribute('toc');
    const ncx = (tocId && manifest[tocId]) || items.find((m) => /ncx/i.test(m.type));
    if (ncx) {
      const ncxText = await readText(ncx.path);
      if (ncxText) entries = parseNcxToc(ncxText, dirname(ncx.path));
    }
  }
  book.toc = entries
    .map((e): TocEntry => ({ label: e.label, depth: e.depth, wordIndex: target(e.path, e.frag), path: e.path, frag: e.frag }))
    .filter((e) => e.wordIndex >= 0 && e.label);
  if (!book.toc.length) book.toc = sectionToc(book);
  onProgress?.(1);
  return book;
}

function parseNavToc(text: string, baseDir: string): RawTocEntry[] {
  const doc = new DOMParser().parseFromString(text, 'application/xhtml+xml');
  const d = doc.getElementsByTagName('parsererror').length ? new DOMParser().parseFromString(text, 'text/html') : doc;
  const navs = byTag(d, 'nav');
  const isToc = (n: Element) => /toc/.test(n.getAttributeNS('http://www.idpf.org/2007/ops', 'type') || n.getAttribute('epub:type') || n.getAttribute('role') || '');
  const nav = navs.find(isToc) || navs[0];
  if (!nav) return [];
  const out: RawTocEntry[] = [];
  const walk = (ol: Element, depth: number) => {
    for (const li of Array.from(ol.children)) {
      if ((li.localName || '').toLowerCase() !== 'li') continue;
      const a = Array.from(li.children).find((c) => /^(a|span)$/i.test(c.localName));
      if (a) {
        const href = a.getAttribute('href');
        if (href) out.push({ label: cleanLabel(a.textContent), depth, path: resolvePath(baseDir, href), frag: fragmentOf(href) });
      }
      const sub = Array.from(li.children).find((c) => /^ol$/i.test(c.localName));
      if (sub) walk(sub, depth + (a && a.getAttribute('href') ? 1 : 0));
    }
  };
  const ol = Array.from(nav.children).find((c) => /^ol$/i.test(c.localName)) || byTag(nav, 'ol')[0];
  if (ol) walk(ol, 0);
  return out;
}

function parseNcxToc(text: string, baseDir: string): RawTocEntry[] {
  const doc = parseXML(text);
  const navMap = byTag(doc, 'navMap')[0];
  if (!navMap) return [];
  const out: RawTocEntry[] = [];
  const walk = (parent: Element, depth: number) => {
    for (const np of Array.from(parent.children)) {
      if (np.localName !== 'navPoint') continue;
      const label = cleanLabel(byTag(np, 'text')[0]?.textContent);
      const content = Array.from(np.children).find((c) => c.localName === 'content');
      const src = content && content.getAttribute('src');
      if (src) out.push({ label, depth, path: resolvePath(baseDir, src), frag: fragmentOf(src) });
      walk(np, depth + 1);
    }
  };
  walk(navMap, 0);
  return out;
}
