#!/usr/bin/env node
/* global console, process */
/**
 * `pnpm --filter @agent-rooms/desktop app`: build the workspace, stage the
 * daemon, build the app, start it. One command, so the window and the
 * background service always come from the same code (see build-stamp.mjs).
 *
 * Every command is spawned with an argument array (rule 7).
 */

import { execFileSync, spawn } from 'node:child_process';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';
import { buildStamp } from './build-stamp.mjs';

const app = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const root = path.resolve(app, '../..');
// Started from a shell that sets it (VS Code does), Electron would run as plain Node.
const env = { ...process.env };
delete env.ELECTRON_RUN_AS_NODE;
// One stamp for the whole run: the code as it was when the build started, for the daemon and the window alike.
env.AR_BUILD_STAMP = buildStamp(root);
const run = (cmd, args, cwd) => execFileSync(cmd, args, { cwd, stdio: 'inherit', env, shell: false });

console.log(`Building ${env.AR_BUILD_STAMP}`);
console.log('1/4 Building the workspace');
run('pnpm', ['exec', 'turbo', 'run', 'build', '--filter=!@agent-rooms/desktop'], root);
console.log('2/4 Staging the daemon');
run('node', ['scripts/stage-daemon.mjs'], app);
console.log('3/4 Building the app');
run('pnpm', ['exec', 'electron-vite', 'build'], app);
console.log('4/4 Starting Agent Rooms');
const child = spawn('pnpm', ['exec', 'electron-vite', 'preview'], { cwd: app, stdio: 'inherit', env, shell: false });
child.on('exit', (code, signal) => process.exit(signal ? 1 : (code ?? 0)));
for (const sig of ['SIGINT', 'SIGTERM']) process.on(sig, () => child.kill(sig));
