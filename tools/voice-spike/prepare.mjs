// Copy onnxruntime-web's WASM runtime into public/ort so the page serves it locally.
import { cpSync, mkdirSync, readdirSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';

const require = createRequire(import.meta.url);
const dist = dirname(require.resolve('onnxruntime-web')); // .../dist
mkdirSync(new URL('./public/ort', import.meta.url), { recursive: true });
for (const f of readdirSync(dist)) if (/^ort-wasm.*\.(wasm|mjs)$/.test(f)) cpSync(join(dist, f), new URL(`./public/ort/${f}`, import.meta.url));
console.log('ort runtime copied');
