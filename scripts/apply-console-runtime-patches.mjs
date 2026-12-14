#!/usr/bin/env node
import { spawnSync } from 'node:child_process';
import { copyFileSync, mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = dirname(dirname(fileURLToPath(import.meta.url)));
const consoleRoot = join(root, 'console');
const temporary = mkdtempSync(join(tmpdir(), 'puffle-console-runtime-patches-'));
try {
  for (const name of readdirSync(join(root, 'patches'))) {
    if (!name.endsWith('.patch')) continue;
    // Daytona is installed and patched in the agent tree only. Installing it
    // again here duplicates its OpenTelemetry API and splits module contexts.
    if (name.startsWith('@daytonaio+sdk+')) continue;
    copyFileSync(join(root, 'patches', name), join(temporary, name));
  }
  const result = spawnSync(process.execPath, [
    join(root, 'node_modules/patch-package/index.js'),
    '--patch-dir', relative(consoleRoot, temporary), '--error-on-fail'
  ], { cwd: consoleRoot, stdio: 'inherit' });
  if (result.error) throw result.error;
  process.exitCode = result.status ?? 1;
  if (process.exitCode === 0) {
    // Console patches also contain the streamed-event render guard.
    const consolePatches = spawnSync(process.execPath, [
      join(root, 'node_modules/patch-package/index.js'), '--error-on-fail'
    ], { cwd: consoleRoot, stdio: 'inherit' });
    if (consolePatches.error) throw consolePatches.error;
    process.exitCode = consolePatches.status ?? 1;
  }
} finally {
  rmSync(temporary, { recursive: true, force: true });
}
