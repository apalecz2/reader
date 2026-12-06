/* Extract the English subset of @echogarden/espeak-ng-emscripten's data package.
 *
 *   node packages/voice/scripts/make-espeak-en.mjs
 *
 * The package bundles every espeak-ng language (24 MB). Kokoro's English voices need only
 * en_dict, the phoneme tables and the en voice files (~0.9 MB). This writes them to
 * assets/espeak-en.bin as: u32 header length, a JSON header {size, files: [[start, end]…]}
 * (positions in the original package), then the files' bytes in order. espeakBackend.ts
 * puts them back at those positions and hands the result to the module through
 * Emscripten's getPreloadedPackage, so the package itself is used unmodified.
 * Re-run after upgrading the package (the header records its version). */
import { readFileSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
const pkgDir = dirname(require.resolve('@echogarden/espeak-ng-emscripten/package.json'));
const pkg = JSON.parse(readFileSync(join(pkgDir, 'package.json'), 'utf8'));
const js = readFileSync(join(pkgDir, 'espeak-ng.js'), 'utf8');
const data = readFileSync(join(pkgDir, 'espeak-ng.data'));

const list = js.match(/loadPackage\(\{files:(\[.*?\])/)[1];
const files = JSON.parse(list.replace(/(\w+):/g, '"$1":'));
const ROOT = '/usr/share/espeak-ng-data/';
const keep = (name) => name === 'en_dict' || (!name.includes('/') && !name.endsWith('_dict')) || name.startsWith('lang/gmw/en') || name.startsWith('voices/');
const kept = files.filter((f) => f.filename.startsWith(ROOT) && keep(f.filename.slice(ROOT.length)));

const header = Buffer.from(JSON.stringify({ package: `${pkg.name}@${pkg.version}`, size: data.length, files: kept.map((f) => [f.start, f.end]) }));
const len = Buffer.alloc(4);
len.writeUInt32LE(header.length);
const out = Buffer.concat([len, header, ...kept.map((f) => data.subarray(f.start, f.end))]);
const dest = join(dirname(fileURLToPath(import.meta.url)), '..', 'assets', 'espeak-en.bin');
writeFileSync(dest, out);
console.log(`${kept.length} files, ${(out.length / 1e6).toFixed(2)} MB → ${dest}`);
