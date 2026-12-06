/* Small JPEG thumbnail of a book's cover (EPUB cover image or PDF page 1). */
import type { Book } from '@reader/core';

const COVER_W = 180, COVER_H = 270;

function mimeFor(path: string): string {
  const ext = (path.split('.').pop() || '').toLowerCase();
  return ({ svg: 'image/svg+xml', png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', gif: 'image/gif', webp: 'image/webp' } as Record<string, string>)[ext] || '';
}

function canvasFor(w: number, h: number) {
  const scale = Math.min(COVER_W / w, COVER_H / h, 1) || 1;
  const c = document.createElement('canvas');
  c.width = Math.max(1, Math.round(w * scale));
  c.height = Math.max(1, Math.round(h * scale));
  return { c, scale };
}

export async function makeCover(book: Book): Promise<string | null> {
  try {
    if (book.kind === 'pdf') {
      const page = await book.pdf.getPage(1);
      const vp1 = page.getViewport({ scale: 1 });
      const { c, scale } = canvasFor(vp1.width, vp1.height);
      const ctx = c.getContext('2d')!;
      ctx.fillStyle = '#fff';
      ctx.fillRect(0, 0, c.width, c.height);
      await page.render({ canvasContext: ctx, canvas: c, viewport: page.getViewport({ scale }) }).promise;
      return c.toDataURL('image/jpeg', 0.82);
    }
    if (book.zip && book.coverPath) {
      const f = book.zip.file(book.coverPath);
      if (!f) return null;
      const buf = await f.async('arraybuffer');
      const url = URL.createObjectURL(new Blob([buf], { type: mimeFor(book.coverPath) }));
      try {
        const img = await new Promise<HTMLImageElement>((resolve, reject) => {
          const im = new Image();
          im.onload = () => resolve(im);
          im.onerror = () => reject(new Error('cover decode failed'));
          im.src = url;
        });
        const { c } = canvasFor(img.naturalWidth || COVER_W, img.naturalHeight || COVER_H);
        const ctx = c.getContext('2d')!;
        ctx.fillStyle = '#fff';
        ctx.fillRect(0, 0, c.width, c.height);
        ctx.drawImage(img, 0, 0, c.width, c.height);
        return c.toDataURL('image/jpeg', 0.82);
      } finally {
        URL.revokeObjectURL(url);
      }
    }
  } catch (e) {
    console.warn('Cover thumbnail failed', e);
  }
  return null;
}
