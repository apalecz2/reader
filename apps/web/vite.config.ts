import react from '@vitejs/plugin-react';
import { createReadStream, existsSync, readdirSync, statSync, copyFileSync, mkdirSync } from 'node:fs';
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

/** Serve a folder raw at a URL prefix, ahead of Vite's transforms (streamed: the model is 325 MB). */
function serveDir(prefix: string, dir: string): Connect.NextHandleFunction {
  return (req, res, next) => {
    const path = decodeURIComponent((req.url || '').split('?')[0]);
    if (!path.startsWith(prefix)) return next();
    const file = normalize(join(dir, path.slice(prefix.length)));
    if (!file.startsWith(dir) || !existsSync(file) || !statSync(file).isFile()) return next();
    const size = statSync(file).size;
    const ext = file.slice(file.lastIndexOf('.'));
    res.setHeader('Content-Type', TYPES[ext] || 'application/octet-stream');
    res.setHeader('Content-Length', String(size));
    res.setHeader('Cache-Control', 'no-cache');
    for (const [k, v] of Object.entries(isolation)) res.setHeader(k, v);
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

// A stopped server answers 502 like any gateway would, so the app reads it as offline. (Vite's own
// handler answers an empty 500, which looks like the server failing: an error toast per request.)
const configure = (p: any) => p.on('error', (_e: unknown, _req: unknown, res: any) => {
  if (res && 'writeHead' in res && !res.headersSent) res.writeHead(502).end();
});
const proxy = {
  '/voice-api': { target: VOICE_SERVER, changeOrigin: true, configure, rewrite: (p: string) => p.replace(/^\/voice-api/, '') },
  '/api': { target: READER_SERVER, changeOrigin: true, configure },
};

export default defineConfig({
  plugins: [react(), voiceAssets()],
  server: { port: 5173, headers: isolation, proxy },
  preview: { headers: isolation, proxy },
  // the browsers the CSS needs anyway (color-mix, :has(), container queries; index.html warns older ones)
  build: { target: ['chrome111', 'edge111', 'safari16.2', 'firefox121'] },
  worker: { format: 'es' },
  optimizeDeps: { exclude: ['onnxruntime-web', '@echogarden/espeak-ng-emscripten'] },
  test: { name: 'web', environment: 'jsdom', include: ['test/**/*.test.ts?(x)'] },
} as any);
