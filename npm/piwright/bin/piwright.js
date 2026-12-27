#!/usr/bin/env node
import { spawn } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const PLATFORMS = ['win32-x64', 'linux-x64', 'darwin-x64', 'darwin-arm64'];

const key = `${process.platform}-${process.arch}`;
if (!PLATFORMS.includes(key)) {
  console.error(`piwright-server: unsupported platform ${key}. Supported: ${PLATFORMS.join(', ')}`);
  process.exit(1);
}

const require = createRequire(import.meta.url);
const pkg = `@php-programmist/core-${key}`;

let manifest;
try {
  manifest = require.resolve(`${pkg}/package.json`);
} catch {
  console.error(`piwright-server: platform package ${pkg} is not installed. Reinstall without --omit=optional.`);
  process.exit(1);
}

const binary = join(dirname(manifest), 'bin', process.platform === 'win32' ? 'piwright-desktop.exe' : 'piwright-desktop');
if (!existsSync(binary)) {
  console.error(`piwright-server: binary not found at ${binary}. The platform package ${pkg} is incomplete.`);
  process.exit(1);
}

const env = { ...process.env };
const uiDist = join(fileURLToPath(new URL('..', import.meta.url)), 'ui', 'dist');
if (existsSync(join(uiDist, 'index.html'))) {
  env.PIWRIGHT_UI_DIST = uiDist;
}
const pi = resolvePi();
if (pi) {
  env.PIWRIGHT_PI_BIN = pi;
}

const child = spawn(binary, ['--headless', ...process.argv.slice(2)], { stdio: 'inherit', env });
child.on('error', (error) => {
  console.error(`piwright-server: failed to start ${binary}: ${error.message}`);
  process.exit(1);
});
child.on('exit', (code, signal) => {
  if (signal) {
    process.kill(process.pid, signal);
    return;
  }
  process.exit(code ?? 1);
});

function resolvePi() {
  for (let dir = dirname(fileURLToPath(import.meta.url)); ; dir = dirname(dir)) {
    const modules = join(dir, 'node_modules');
    const pkgDir = join(modules, '@earendil-works', 'pi-coding-agent');
    if (existsSync(join(pkgDir, 'package.json'))) {
      const shim = join(modules, '.bin', process.platform === 'win32' ? 'pi.cmd' : 'pi');
      if (existsSync(shim)) {
        return shim;
      }
      try {
        const bin = JSON.parse(readFileSync(join(pkgDir, 'package.json'), 'utf8')).bin;
        const rel = typeof bin === 'string' ? bin : Object.values(bin ?? {})[0];
        if (rel) {
          const path = join(pkgDir, rel);
          if (existsSync(path)) {
            return path;
          }
        }
      } catch {}
      return null;
    }
    if (dirname(dir) === dir) {
      return null;
    }
  }
}
