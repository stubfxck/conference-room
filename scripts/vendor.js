import { copyFileSync, mkdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const at = (p) => fileURLToPath(new URL(`../${p}`, import.meta.url));
mkdirSync(at('public/vendor/fonts'), { recursive: true });

const copy = (from, to) => copyFileSync(at(`node_modules/${from}`), at(`public/vendor/${to}`));

copy('@huggingface/transformers/dist/transformers.min.js', 'transformers.min.js');
for (const ext of ['mjs', 'wasm']) {
  copy(`onnxruntime-web/dist/ort-wasm-simd-threaded.asyncify.${ext}`, `ort-wasm-simd-threaded.asyncify.${ext}`);
}
for (const [pkg, weights] of [['cormorant-garamond', [600]], ['pt-serif', [400, 700]]]) {
  for (const w of weights) for (const set of ['cyrillic', 'latin']) {
    const name = `${pkg}-${set}-${w}-normal.woff2`;
    copy(`@fontsource/${pkg}/files/${name}`, `fonts/${name}`);
  }
}
console.log('vendor: готово');
