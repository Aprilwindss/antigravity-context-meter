import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import * as esbuild from 'esbuild';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const rootDir = path.resolve(__dirname, '..');
const distDir = path.join(rootDir, 'dist');
const sidecarDir = path.join(rootDir, 'sidecars', 'sidebar-sync');

fs.mkdirSync(distDir, { recursive: true });
fs.mkdirSync(sidecarDir, { recursive: true });

// 1. Bundle MCP server into a single self-contained ESM file (dist/server.mjs)
await esbuild.build({
  absWorkingDir: rootDir,
  entryPoints: [path.join(rootDir, 'src', 'server.mjs')],
  outfile: path.join(distDir, 'server.mjs'),
  bundle: true,
  platform: 'node',
  target: 'node18',
  format: 'esm',
  minify: true,
  banner: {
    js: `import { createRequire as __createRequire } from 'node:module'; const require = __createRequire(import.meta.url);`,
  },
});

// 1b. Bundle lifecycle hook script (dist/sync-hook.mjs)
await esbuild.build({
  absWorkingDir: rootDir,
  entryPoints: [path.join(rootDir, 'src', 'sync-hook.mjs')],
  outfile: path.join(distDir, 'sync-hook.mjs'),
  bundle: true,
  platform: 'node',
  target: 'node18',
  format: 'esm',
  minify: true,
});

// 1c. Bundle background sidebar-sync sidecar (sidecars/sidebar-sync/main.mjs)
await esbuild.build({
  absWorkingDir: rootDir,
  entryPoints: [path.join(rootDir, 'src', 'sync-sidecar.mjs')],
  outfile: path.join(sidecarDir, 'main.mjs'),
  bundle: true,
  platform: 'node',
  target: 'node18',
  format: 'esm',
  minify: true,
});

// 2. Bundle MCP App frontend JS and inline into a single self-contained HTML (dist/app.html)
const appResult = await esbuild.build({
  absWorkingDir: rootDir,
  entryPoints: [path.join(rootDir, 'src', 'app', 'main.js')],
  bundle: true,
  write: false,
  platform: 'browser',
  target: 'es2020',
  format: 'esm',
  minify: true,
});

const bundledJs = appResult.outputFiles[0].text;
const templateHtml = fs
  .readFileSync(path.join(rootDir, 'src', 'app', 'template.html'), 'utf8')
  .replace(/\r\n/g, '\n');

const finalHtml = templateHtml.replace('/* __APP_BUNDLE__ */', () => bundledJs);
fs.writeFileSync(path.join(distDir, 'app.html'), finalHtml, 'utf8');

console.log(
  '[build] Generated dist/server.mjs, dist/sync-hook.mjs, sidecars/sidebar-sync/main.mjs, and dist/app.html',
);
