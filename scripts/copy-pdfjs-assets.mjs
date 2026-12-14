// Copies runtime assets into public/ so they ship with the app and work offline:
// PDF.js CMaps, standard fonts, image decoders and annotation icons, plus DejaVu Sans.
import { cpSync, mkdirSync, rmSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const from = join(root, 'node_modules', 'pdfjs-dist');
const to = join(root, 'public', 'pdfjs');

rmSync(to, { recursive: true, force: true });
mkdirSync(to, { recursive: true });
for (const [src, dest] of [
  ['cmaps', 'cmaps'],
  ['standard_fonts', 'standard_fonts'],
  ['wasm', 'wasm'],
  ['iccs', 'iccs'],
  [join('web', 'images'), 'images'],
]) {
  cpSync(join(from, src), join(to, dest), { recursive: true });
}
// Unicode font used for annotation text that Helvetica cannot encode.
const fonts = join(root, 'public', 'fonts');
mkdirSync(fonts, { recursive: true });
cpSync(join(root, 'node_modules', 'dejavu-fonts-ttf', 'ttf', 'DejaVuSans.ttf'), join(fonts, 'DejaVuSans.ttf'));
console.log('PDF.js assets and fonts copied to public/');
