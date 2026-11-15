#!/usr/bin/env node
/* global console, process */
/**
 * Stage the daemon for the app: a standalone copy of @agent-rooms/daemon and
 * its dependencies in apps/desktop/.daemon, with the native modules
 * (better-sqlite3, re2) rebuilt for the app's Electron. The workspace's own
 * copies stay built for Node, so `pnpm test` keeps working.
 *
 * - `pnpm deploy` with package-import-method=copy: real copies, never hard
 *   links into the store (a rebuild there would change the workspace's
 *   binaries too).
 * - node-gyp runs in exactly those two module folders. Not electron-rebuild:
 *   on 2026-11-13 it also rebuilt the workspace's re2 (found outside the
 *   staged folder), which broke the Node tests.
 * - @napi-rs/keyring is N-API (ABI-stable): no rebuild.
 *
 * Every command is execFileSync with an argument array (rule 7).
 */

import { execFileSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';
import { buildStamp } from './build-stamp.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const app = path.resolve(here, '..');
const root = path.resolve(app, '../..');
const out = path.join(app, '.daemon');
const require = createRequire(import.meta.url);
const electronVersion = require('electron/package.json').version;
const run = (cmd, args, cwd) => execFileSync(cmd, args, { cwd, stdio: 'inherit', shell: false });

// npm's own node-gyp, next to the npm on PATH.
function nodeGyp() {
  const npm = execFileSync('/usr/bin/which', ['npm'], { encoding: 'utf8' }).trim();
  const gyp = path.resolve(path.dirname(fs.realpathSync(npm)), '../node_modules/node-gyp/bin/node-gyp.js');
  if (!fs.existsSync(gyp)) throw new Error(`node-gyp not found next to npm (${gyp})`);
  return gyp;
}

const stamp = buildStamp(root);
console.log(`Staging the daemon (build ${stamp}) for Electron ${electronVersion} in ${path.relative(root, out)}`);
run('pnpm', ['--filter', '@agent-rooms/daemon...', 'build'], root);
fs.rmSync(out, { recursive: true, force: true });
run('pnpm', ['--filter', '@agent-rooms/daemon', 'deploy', '--prod', '--legacy', '--config.package-import-method=copy', out], root);

const gyp = nodeGyp();
const store = path.join(out, 'node_modules', '.pnpm');
for (const name of ['better-sqlite3', 're2']) {
  const entry = fs.readdirSync(store).find((d) => d.startsWith(`${name}@`));
  if (!entry) throw new Error(`${name} is not in the staged daemon`);
  const dir = path.join(store, entry, 'node_modules', name);
  if (!fs.realpathSync(dir).startsWith(fs.realpathSync(out) + path.sep)) throw new Error(`${name} resolves outside the staged folder`);
  console.log(`Rebuilding ${name} for Electron ${electronVersion}`);
  run(process.execPath, [gyp, 'rebuild', `--target=${electronVersion}`, `--arch=${process.arch}`, '--dist-url=https://electronjs.org/headers', '-j', 'max'], dir);
}
fs.writeFileSync(path.join(out, 'STAGED.json'), `${JSON.stringify({ electron: electronVersion, arch: process.arch, stamp }, null, 2)}\n`);
console.log('Staged.');
