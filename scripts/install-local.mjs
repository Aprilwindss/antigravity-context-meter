import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const rootDir = path.resolve(__dirname, '..');

const targetDir = path.join(os.homedir(), '.gemini', 'config', 'plugins', 'context-meter');

const filesToCopy = ['plugin.json', 'mcp_config.json', 'hooks.json', 'README.md'];
const dirsToCopy = ['assets', 'skills', 'dist', 'sidecars'];

if (!fs.existsSync(path.join(rootDir, 'dist', 'server.mjs'))) {
  console.error('[install:local] dist/server.mjs not found. Run "npm run build" first.');
  process.exit(1);
}

fs.mkdirSync(targetDir, { recursive: true });

for (const file of filesToCopy) {
  const src = path.join(rootDir, file);
  if (fs.existsSync(src)) {
    fs.copyFileSync(src, path.join(targetDir, file));
  }
}

for (const dir of dirsToCopy) {
  const src = path.join(rootDir, dir);
  const dst = path.join(targetDir, dir);
  if (fs.existsSync(src)) {
    fs.mkdirSync(dst, { recursive: true });
    fs.cpSync(src, dst, { recursive: true, force: true });
  }
}

console.log(`[install:local] Installed context-meter plugin to: ${targetDir}`);
console.log('[install:local] Antigravity discovers plugins in ~/.gemini/config/plugins/ automatically.');
