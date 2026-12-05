/* Library storage: keeps a copy of each opened book file plus a small metadata
 * record in IndexedDB, so books can be reopened from the home page without
 * picking the file again. Reading positions stay in localStorage
 * ("focal:pos:<id>"), which is synchronous and safe to write on page unload.
 *
 *   meta = { id, name, size, kind, title, author, words, toc: [{l, w}],
 *            cover: dataURL|null, addedAt, lastOpened, stored: boolean }
 */
(function (global) {
  'use strict';

  const DB_NAME = 'focal-library';
  let dbPromise = null;

  function db() {
    if (!dbPromise) {
      dbPromise = new Promise((resolve, reject) => {
        if (!global.indexedDB) return reject(new Error('IndexedDB unavailable'));
        const req = indexedDB.open(DB_NAME, 1);
        req.onupgradeneeded = () => {
          const d = req.result;
          if (!d.objectStoreNames.contains('books')) d.createObjectStore('books', { keyPath: 'id' });
          if (!d.objectStoreNames.contains('files')) d.createObjectStore('files');
        };
        req.onsuccess = () => resolve(req.result);
        req.onerror = () => reject(req.error);
        req.onblocked = () => reject(new Error('Library database is blocked by another tab'));
      });
      dbPromise.catch(() => { dbPromise = null; });
    }
    return dbPromise;
  }

  /** Run one request in a transaction and resolve with its result once committed. */
  function run(stores, mode, fn) {
    return db().then((d) => new Promise((resolve, reject) => {
      const t = d.transaction(stores, mode);
      let req;
      try { req = fn(t); } catch (e) { reject(e); return; }
      t.oncomplete = () => resolve(req && req.result);
      t.onerror = () => reject(t.error);
      t.onabort = () => reject(t.error || new Error('Transaction aborted'));
    }));
  }

  const Library = {
    all: () => run('books', 'readonly', (t) => t.objectStore('books').getAll()),
    get: (id) => run('books', 'readonly', (t) => t.objectStore('books').get(id)),
    put: (meta) => run('books', 'readwrite', (t) => t.objectStore('books').put(meta)),
    getFile: (id) => run('files', 'readonly', (t) => t.objectStore('files').get(id)),
    putFile: (id, file) => run('files', 'readwrite', (t) => t.objectStore('files').put(file, id)),
    remove: (id) => run(['books', 'files'], 'readwrite', (t) => {
      t.objectStore('books').delete(id);
      t.objectStore('files').delete(id);
    }),
    /** Ask the browser not to evict stored books under storage pressure. */
    persist() {
      try { if (navigator.storage && navigator.storage.persist) navigator.storage.persist(); } catch (_) { /* optional */ }
    },
    makeCover,
  };

  /* ------------------------------------------------------------ covers */
  const COVER_W = 180, COVER_H = 270;

  function mimeFor(path) {
    const ext = (path.split('.').pop() || '').toLowerCase();
    return { svg: 'image/svg+xml', png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', gif: 'image/gif', webp: 'image/webp' }[ext] || '';
  }

  function canvasFor(w, h) {
    const scale = Math.min(COVER_W / w, COVER_H / h, 1) || 1;
    const c = document.createElement('canvas');
    c.width = Math.max(1, Math.round(w * scale));
    c.height = Math.max(1, Math.round(h * scale));
    return { c, scale };
  }

  /** Small JPEG thumbnail of the book's cover (EPUB cover image or PDF page 1). */
  async function makeCover(book) {
    try {
      if (book.kind === 'pdf' && book.pdf) {
        const page = await book.pdf.getPage(1);
        const vp1 = page.getViewport({ scale: 1 });
        const { c, scale } = canvasFor(vp1.width, vp1.height);
        const ctx = c.getContext('2d');
        ctx.fillStyle = '#fff';
        ctx.fillRect(0, 0, c.width, c.height);
        await page.render({ canvasContext: ctx, viewport: page.getViewport({ scale }) }).promise;
        return c.toDataURL('image/jpeg', 0.82);
      }
      if (book.zip && book.coverPath) {
        const f = book.zip.file(book.coverPath);
        if (!f) return null;
        const buf = await f.async('arraybuffer');
        const url = URL.createObjectURL(new Blob([buf], { type: mimeFor(book.coverPath) }));
        try {
          const img = await new Promise((resolve, reject) => {
            const im = new Image();
            im.onload = () => resolve(im);
            im.onerror = () => reject(new Error('cover decode failed'));
            im.src = url;
          });
          const { c } = canvasFor(img.naturalWidth || COVER_W, img.naturalHeight || COVER_H);
          const ctx = c.getContext('2d');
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

  global.Library = Library;
})(window);
