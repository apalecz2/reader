import react from '@vitejs/plugin-react';
import { createReadStream, readdirSync, statSync, copyFileSync, mkdirSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join, normalize, resolve } from 'node:path';
import { defineConfig, type Plugin, type Connect } from 'vite';

const require = createRequire(import.meta.url);
const ORT_DIR = dirname(require.resolve('onnxruntime-web'));
// Development only: in production the reader server serves the app, /models/, /api and /voice-api.
// Exported by tools/voice-assets/export.py.
const MODELS_DIR = resolve(process.env.READER_MODELS_DIR || join(__dirname, '../../tools/voice-assets/out'));
// The voice server (workers/voice); the app reaches it at /voice-api.
const VOICE_SERVER = process.env.READER_VOICE_SERVER || 'http://127.0.0.1:8765';
// The reader server (apps/server: library, AI jobs); the app reaches it at /api.
const READER_SERVER = process.env.READER_SERVER || 'http://127.0.0.1:8787';

// Cross-origin isolation lets the WASM voice fallback use threads.
const isolation = { 'Cross-Origin-Opener-Policy': 'same-origin', 'Cross-Origin-Embedder-Policy': 'require-corp' };

const TYPES: Record<string, string> = { '.wasm': 'application/wasm', '.mjs': 'text/javascript', '.js': 'text/javascript', '.json': 'application/json' };

/** Serve a folder raw at a URL prefix, ahead of Vite's transforms (streamed: the model is 325 MB).
 * A missing file is a 404, never Vite's index.html fallback: the voice would read the page as the
 * model ("Unexpected token '<'") and keep it in Cache Storage as if downloaded. */
function serveDir(prefix: string, dir: string): Connect.NextHandleFunction {
  return (req, res, next) => {
    const path = decodeURIComponent((req.url || '').split('?')[0]);
    if (!path.startsWith(prefix)) return next();
    const file = normalize(join(dir, path.slice(prefix.length)));
    const st = file.startsWith(dir) ? statSync(file, { throwIfNoEntry: false }) : undefined;
    if (!st?.isFile()) {
      const hint = prefix === '/models/' ? ` (no voice model files in ${dir}: run tools/voice-assets/export.py or set READER_MODELS_DIR)` : '';
      res.writeHead(404, { 'Content-Type': 'application/json', ...isolation }).end(JSON.stringify({ error: `not found: ${path}${hint}` }));
      return;
    }
    const size = st.size;
    const ext = file.slice(file.lastIndexOf('.'));
    res.setHeader('Content-Type', TYPES[ext] || 'application/octet-stream');
    res.setHeader('Content-Length', String(size));
    // lets a device notice a new export of a file it keeps (the worker's stale check)
    res.setHeader('ETag', `"${size.toString(36)}-${Math.round(st.mtimeMs).toString(36)}"`);
    res.setHeader('Cache-Control', 'no-cache');
    for (const [k, v] of Object.entries(isolation)) res.setHeader(k, v);
    if (req.method === 'HEAD') { res.end(); return; }
    createReadStream(file).pipe(res);
  };
}

/** onnxruntime-web import()s its .mjs glue at run time: serve it raw and copy it into the build
 * (the 'all' bundle uses the jsep build for both WebGPU and WASM). */
function voiceAssets(): Plugin {
  return {
    name: 'reader-voice-assets',
    configureServer(server) {
      server.middlewares.use(serveDir('/ort/', ORT_DIR));
      server.middlewares.use(serveDir('/models/', MODELS_DIR));
    },
    configurePreviewServer(server) {
      server.middlewares.use(serveDir('/models/', MODELS_DIR));
    },
    writeBundle(opts) {
      const out = join(opts.dir || 'dist', 'ort');
      mkdirSync(out, { recursive: true });
      for (const f of readdirSync(ORT_DIR)) {
        if (/^ort-wasm-simd-threaded\.jsep\.(wasm|mjs)$/.test(f)) copyFileSync(join(ORT_DIR, f), join(out, f));
      }
    },
  };
}

/** The cloud build (VITE_SUPABASE_URL set) is served by a static host, not the reader server: write
 * the headers it should send (Cloudflare Pages reads dist/_headers). Cross-origin isolation is
 * required (the voice's WASM threads); the rest is cheap hardening. */
function staticHostHeaders(): Plugin {
  return {
    name: 'reader-static-headers',
    apply: 'build',
    writeBundle(opts) {
      if (!process.env.VITE_SUPABASE_URL) return;
      const all = { ...isolation,
        // shortcut: no script-src/connect-src allow-list yet (workers, WASM and frames need one written and tested); add it before handling anything sensitive
        'Content-Security-Policy': "frame-ancestors 'self'; base-uri 'self'; object-src 'none'; form-action 'self'",
        'X-Content-Type-Options': 'nosniff', 'Referrer-Policy': 'strict-origin-when-cross-origin' };
      const lines = ['/*', ...Object.entries(all).map(([k, v]) => `  ${k}: ${v}`), '/assets/*', '  Cache-Control: public, max-age=31536000, immutable', ''];
      writeFileSync(join(opts.dir || 'dist', '_headers'), lines.join('\n'));
    },
  };
}

// A stopped server answers 502 like any gateway would, so the app reads it as offline. (Vite's own
// handler answers an empty 500, which looks like the server failing: an error toast per request.)
// The body says which (the app shows it): the same shape the reader server's voice proxy answers with.
const configure = (name: string, target: string) => (p: any) => p.on('error', (e: { code?: string }, _req: unknown, res: any) => {
  if (res && 'writeHead' in res && !res.headersSent) {
    res.writeHead(502, { 'Content-Type': 'application/json' }).end(JSON.stringify({ status: 'offline', error: `the ${name} at ${target} isn’t running (${e?.code || 'unreachable'})` }));
  }
});
const proxy = {
  '/voice-api': { target: VOICE_SERVER, changeOrigin: true, configure: configure('voice server', VOICE_SERVER), rewrite: (p: string) => p.replace(/^\/voice-api/, '') },
  '/api': { target: READER_SERVER, changeOrigin: true, configure: configure('reader server', READER_SERVER) },
};

export default defineConfig({
  plugins: [react(), voiceAssets(), staticHostHeaders()],
  server: { port: 5173, headers: isolation, proxy },
  preview: { headers: isolation, proxy },
  // the browsers the CSS needs anyway (color-mix, :has(), container queries; index.html warns older ones)
  build: { target: ['chrome111', 'edge111', 'safari16.2', 'firefox121'] },
  worker: { format: 'es' },
  optimizeDeps: { exclude: ['onnxruntime-web', '@echogarden/espeak-ng-emscripten'] },
  test: { name: 'web', environment: 'jsdom', include: ['test/**/*.test.ts?(x)'] },
} as any);
