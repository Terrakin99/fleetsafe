#!/usr/bin/env node
import { spawnSync } from 'node:child_process';
import { copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { join, resolve } from 'node:path';

const root = resolve(import.meta.dirname, '..');
const args = process.argv.slice(2);
const optimize = !args.includes('--no-optimize');

const cliArgs = ['contract', 'build'];
if (optimize) cliArgs.push('--optimize');

console.log(`Running: stellar ${cliArgs.join(' ')}`);
const res = spawnSync('stellar', cliArgs, {
  cwd: root,
  stdio: 'inherit',
});

if (res.status !== 0) {
  process.exit(res.status ?? 1);
}

const outDir = join(root, 'target', 'wasm32v1-none', 'release');
const testdataDir = join(root, 'contracts', 'manager', 'testdata');
mkdirSync(testdataDir, { recursive: true });

if (existsSync(outDir)) {
  const wasms = readdirSync(outDir)
    .filter((f) => f.endsWith('.wasm') && !f.endsWith('.optimized.wasm'))
    .sort();

  console.log('\nBuilt WASM artifacts:');
  for (const file of wasms) {
    const full = join(outDir, file);
    const bytes = readFileSync(full);
    const hash = createHash('sha256').update(bytes).digest('hex');
    const size = statSync(full).size;
    console.log(`  - ${file.padEnd(24)} ${(size / 1024).toFixed(1).padStart(6)} KB  sha256=${hash}`);

    if (file.startsWith('vault_')) {
      copyFileSync(full, join(testdataDir, file));
    }
  }
  console.log('\nSynced vault_*.wasm fixtures into contracts/manager/testdata/.');
}
