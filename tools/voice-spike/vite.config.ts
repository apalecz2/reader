import { defineConfig, type Plugin } from 'vite';
import { readFileSync, existsSync } from 'node:fs';
import { join } from 'node:path';

// Cross-origin isolation enables SharedArrayBuffer, which multi-threaded WASM needs.
const isolation = { 'Cross-Origin-Opener-Policy': 'same-origin', 'Cross-Origin-Embedder-Policy': 'require-corp' };

// onnxruntime-web import()s its .mjs glue at runtime; Vite's transform refuses files in
// public/, so serve /ort/* raw ahead of it.
const rawOrt: Plugin = {
  name: 'raw-ort',
  configureServer(server) {
    server.middlewares.use((req, res, next) => {
      const path = (req.url || '').split('?')[0];
      if (!path.startsWith('/ort/')) return next();
      const file = join(__dirname, 'public', path);
      if (!existsSync(file)) return next();
      res.setHeader('Content-Type', path.endsWith('.wasm') ? 'application/wasm' : 'text/javascript');
      for (const [k, v] of Object.entries(isolation)) res.setHeader(k, v);
      res.end(readFileSync(file));
    });
  },
};

export default defineConfig({
  plugins: [rawOrt],
  server: { port: 5199, strictPort: true, headers: isolation, fs: { allow: ['../..'] } },
  optimizeDeps: { exclude: ['onnxruntime-web', 'phonemizer'] },
});
