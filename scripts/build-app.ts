// Build the canvas app into one self-contained file, dist/cueboard.html, so it can be opened
// directly or published as a Claude artifact. Usage: node scripts/build-app.ts [--watch] [--pages]
// CUE_DIST puts it somewhere else (the server tests build into their own folder).
// --pages builds the online demo instead, for GitHub Pages: dist/pages/index.html and its preview
// image. It's the same page with the app on your computer stood in for (app/online.ts), so it
// plays the demo week with no server. CUE_PAGES_URL is the address it's published at.
import { copyFileSync, readFileSync, renameSync, writeFileSync, mkdirSync, watch } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { build } from 'esbuild';

const root = new URL('../', import.meta.url);
const at = (p: string) => new URL(p, root);
const pages = process.argv.includes('--pages');
const dist = process.env.CUE_DIST ? pathToFileURL(resolve(process.env.CUE_DIST) + '/') : at('dist/');
const out = pages ? new URL('pages/', dist) : dist;
const file = pages ? 'index.html' : 'cueboard.html';
const pagesUrl = (process.env.CUE_PAGES_URL || 'https://7mehul.github.io/cueboard/').replace(/\/?$/, '/');

// What a link to the online demo shows when it's shared.
const esc = (s: string) => s.replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;');
const DESCRIPTION = 'Try Cueboard in your browser: a founder’s week of meetings, each with a visual prep board drafted from the calendar, notes and emails. Nothing to install.';
const pagesHead = () => [
  `<meta name="description" content="${esc(DESCRIPTION)}">`,
  '<meta property="og:type" content="website">',
  '<meta property="og:title" content="Cueboard: the online demo">',
  `<meta property="og:description" content="${esc(DESCRIPTION)}">`,
  `<meta property="og:url" content="${esc(pagesUrl)}">`,
  `<meta property="og:image" content="${esc(pagesUrl)}social-preview.png">`,
  '<meta property="og:image:width" content="1280"><meta property="og:image:height" content="640">',
  '<meta name="twitter:card" content="summary_large_image">',
].join('');

async function once() {
  const t0 = Date.now();
  const engine = await build({
    entryPoints: [fileURLToPath(at(pages ? 'app/pages-entry.ts' : 'app/engine-entry.ts'))],
    bundle: true, write: false, format: 'iife', globalName: 'CueEngine', target: 'es2022', minify: true,
  });
  let html = readFileSync(at('app/index.html'), 'utf8')
    .replace('/*CSS*/', () => readFileSync(at('app/board.css'), 'utf8'))
    .replace('/*FLOATCSS*/', () => readFileSync(at('app/float.css'), 'utf8'))
    .replace('/*ENGINE*/', () => engine.outputFiles[0].text.replace(/<\/script/gi, '<\\/script'))
    .replace('/*APP*/', () => readFileSync(at('app/board.js'), 'utf8'));
  if (pages) html = html.replace('</head>', () => pagesHead() + '</head>').replace('<title>Cueboard</title>', '<title>Cueboard demo</title>');
  // Written aside and renamed into place, so a server reading it never gets half a page.
  mkdirSync(out, { recursive: true });
  const tmp = new URL(`${file}.${process.pid}.tmp`, out);
  writeFileSync(tmp, html);
  renameSync(tmp, new URL(file, out));
  if (pages) copyFileSync(at('docs/social-preview.png'), new URL('social-preview.png', out));
  console.log(`built ${fileURLToPath(new URL(file, out)).replace(fileURLToPath(root), '')} (${Math.round(html.length / 1024)} KB) in ${Date.now() - t0} ms`);
}

await once();
if (process.argv.includes('--watch')) {
  let t: ReturnType<typeof setTimeout> | undefined;
  for (const dir of ['app', 'src', 'synth', 'test', 'scenarios', 'connectors']) {
    watch(at(dir + '/'), { recursive: true }, () => { clearTimeout(t); t = setTimeout(() => once().catch(e => console.error(e.message)), 80); });
  }
  console.log('watching app/, src/, synth/, test/, scenarios/ and connectors/ for changes');
}
