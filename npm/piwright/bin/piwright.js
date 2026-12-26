#!/usr/bin/env node
import { spawn } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';

const PLATFORMS = ['win32-x64', 'linux-x64', 'darwin-x64', 'darwin-arm64'];

const key = `${process.platform}-${process.arch}`;
if (!PLATFORMS.includes(key)) {
  console.error(`piwright: unsupported platform ${key}. Supported: ${PLATFORMS.join(', ')}`);
  process.exit(1);
}

const require = createRequire(import.meta.url);
const pkg = `@piwright/core-${key}`;

let manifest;
try {
  manifest = require.resolve(`${pkg}/package.json`);
} catch {
  console.error(`piwright: platform package ${pkg} is not installed. Reinstall without --omit=optional.`);
  process.exit(1);
}

const binary = join(dirname(manifest), 'bin', process.platform === 'win32' ? 'piwright-desktop.exe' : 'piwright-desktop');
if (!existsSync(binary)) {
  console.error(`piwright: binary not found at ${binary}. The platform package ${pkg} is incomplete.`);
  process.exit(1);
}

const env = { ...process.env };
const pi = resolvePi(require);
if (pi) {
  env.PIWRIGHT_PI_BIN = pi;
}

const child = spawn(binary, ['--headless', ...process.argv.slice(2)], { stdio: 'inherit', env });
child.on('error', (error) => {
  console.error(`piwright: failed to start ${binary}: ${error.message}`);
  process.exit(1);
});
child.on('exit', (code, signal) => {
  if (signal) {
    process.kill(process.pid, signal);
    return;
  }
  process.exit(code ?? 1);
});

function resolvePi(require) {
  let manifest;
  try {
    manifest = require.resolve('@earendil-works/pi-coding-agent/package.json');
  } catch {
    return null;
  }
  const bin = JSON.parse(readFileSync(manifest, 'utf8')).bin;
  const rel = typeof bin === 'string' ? bin : Object.values(bin ?? {})[0];
  if (!rel) {
    return null;
  }
  const path = join(dirname(manifest), rel);
  return existsSync(path) ? path : null;
}
