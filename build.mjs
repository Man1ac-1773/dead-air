import fs from 'node:fs';
import path from 'node:path';
import { build } from 'esbuild';

function loadEnvFile(filePath) {
  if (!fs.existsSync(filePath)) return;
  const text = fs.readFileSync(filePath, 'utf8');
  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) continue;
    const eq = line.indexOf('=');
    if (eq <= 0) continue;
    const name = line.slice(0, eq).trim().replace(/^export\s+/, '');
    if (!name || process.env[name]) continue;
    let val = line.slice(eq + 1).trim();
    if ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'"))) {
      val = val.slice(1, -1);
    }
    process.env[name] = val;
  }
}

if (!process.env.SMARTSPECTRA_API_KEY) {
  loadEnvFile(path.resolve('.env'));
}

const key = process.env.SMARTSPECTRA_API_KEY || '';
if (!key) console.warn('[build] SMARTSPECTRA_API_KEY not set; put it in .env (or use Replay sample mode).');

await build({
  entryPoints: [process.env.ENTRY || 'src/dead-air.js'],
  bundle: true,
  outfile: 'dist/renderer.bundle.js',
  platform: 'browser',
  format: 'iife',
  logLevel: 'warning',
  define: { __SS_KEY__: JSON.stringify(key) },
});

await build({
  entryPoints: ['preload.js'],
  bundle: true,
  outfile: 'dist/preload.bundle.js',
  platform: 'node',
  format: 'cjs',
  external: ['electron'],
  logLevel: 'warning',
});
