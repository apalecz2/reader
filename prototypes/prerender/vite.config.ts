/* Dev server for the pre-render prototype: http://localhost:5180/
 * Serves the voice model and onnxruntime-web the way apps/web does, and proxies the optional
 * voice server (workers/voice) at /voice-api. Runs from the repo's installed packages. */
import react from '@vitejs/plugin-react';
import { createReadStream, existsSync, statSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join, normalize, resolve } from 'node:path';
import { defineConfig, type Connect, type Plugin } from 'vite';

const ROOT = resolve(__dirname, '../..');
const require = createRequire(join(ROOT, 'packages/voice/package.json'));
const ORT_DIR = dirname(require.resolve('onnxruntime-web'));
// exported by tools/voice-assets/export.py (the same files the app uses)
const MODELS_DIR = resolve(process.env.READER_MODELS_DIR || join(ROOT, 'tools/voice-assets/out'));
const VOICE_SERVER = process.env.READER_VOICE_SERVER || 'http://127.0.0.1:8765';

// Cross-origin isolation lets the WASM voice use threads.
const isolation = { 'Cross-Origin-Opener-Policy': 'same-origin', 'Cross-Origin-Embedder-Policy': 'require-corp' };
const TYPES: Record<string, string> = { '.wasm': 'application/wasm', '.mjs': 'text/javascript', '.js': 'text/javascript', '.json': 'application/json' };

/** Serve a folder raw at a URL prefix, ahead of Vite's transforms (streamed: the model is 325 MB). */
function serveDir(prefix: string, dir: string): Connect.NextHandleFunction {
  return (req, res, next) => {
    const path = decodeURIComponent((req.url || '').split('?')[0]);
    if (!path.startsWith(prefix)) return next();
    const file = normalize(join(dir, path.slice(prefix.length)));
    if (!file.startsWith(dir) || !existsSync(file) || !statSync(file).isFile()) return next();
    const ext = file.slice(file.lastIndexOf('.'));
    res.setHeader('Content-Type', TYPES[ext] || 'application/octet-stream');
    res.setHeader('Content-Length', String(statSync(file).size));
    res.setHeader('Cache-Control', 'no-cache');
    for (const [k, v] of Object.entries(isolation)) res.setHeader(k, v);
    createReadStream(file).pipe(res);
  };
}

function voiceAssets(): Plugin {
  return {
    name: 'prerender-voice-assets',
    configureServer(server) {
      server.middlewares.use(serveDir('/ort/', ORT_DIR));
      server.middlewares.use(serveDir('/models/', MODELS_DIR));
    },
  };
}

export default defineConfig({
  root: __dirname,
  plugins: [react(), voiceAssets()],
  server: {
    port: Number(process.env.PORT) || 5180,
    headers: isolation,
    fs: { allow: [ROOT] },
    proxy: { '/voice-api': { target: VOICE_SERVER, changeOrigin: true, rewrite: (p: string) => p.replace(/^\/voice-api/, '') } },
  },
  worker: { format: 'es' },
  optimizeDeps: { exclude: ['onnxruntime-web', '@echogarden/espeak-ng-emscripten'] },
  test: { environment: 'jsdom', include: ['test/**/*.test.ts'] },
} as any);
