/* Path helpers for resolving links inside EPUB packages. */

export function dirname(p: string): string {
  const i = p.lastIndexOf('/');
  return i < 0 ? '' : p.slice(0, i + 1);
}

export function resolvePath(baseDir: string, rel: string | null | undefined): string {
  if (!rel) return baseDir;
  let path = rel.split('#')[0].split('?')[0];
  try { path = decodeURIComponent(path); } catch { /* keep raw */ }
  const parts = (path.startsWith('/') ? path.slice(1) : baseDir + path).split('/');
  const out: string[] = [];
  for (const seg of parts) {
    if (seg === '..') out.pop();
    else if (seg !== '.' && seg !== '') out.push(seg);
  }
  return out.join('/');
}

export function fragmentOf(href: string | null | undefined): string {
  const i = (href || '').indexOf('#');
  if (i < 0) return '';
  try { return decodeURIComponent(href!.slice(i + 1)); } catch { return href!.slice(i + 1); }
}

export function cleanLabel(s: string | null | undefined): string {
  return (s || '').replace(/\s+/g, ' ').trim();
}

export function parseXML(text: string): Document {
  return new DOMParser().parseFromString(text, 'application/xml');
}

export function byTag(root: Document | Element, name: string): Element[] {
  return Array.from(root.getElementsByTagNameNS('*', name));
}

export const yieldUI = () => new Promise<void>((r) => setTimeout(r, 0));
