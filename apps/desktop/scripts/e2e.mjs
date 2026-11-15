#!/usr/bin/env node
/* global console, process */
/**
 * `pnpm run test:e2e`: stage the daemon and build the app with one build
 * stamp (see build-stamp.mjs), then run the Playwright tests.
 *
 * Note: this stages into apps/desktop/.daemon and builds into out/, the same
 * folders `pnpm ... app` runs from. An app started from this checkout should
 * be restarted with `pnpm --filter @agent-rooms/desktop app` afterwards (it
 * shows "Rebuild needed" until then).
 */
import { execFileSync } from 'node:child_process';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';
import { buildStamp } from './build-stamp.mjs';

const app = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const env = { ...process.env, AR_BUILD_STAMP: buildStamp(app) };
delete env.ELECTRON_RUN_AS_NODE;
const run = (cmd, args) => execFileSync(cmd, args, { cwd: app, stdio: 'inherit', env, shell: false });
console.log(`Building ${env.AR_BUILD_STAMP} for the end-to-end tests`);
run('node', ['scripts/stage-daemon.mjs']);
run('pnpm', ['exec', 'electron-vite', 'build']);
run('pnpm', ['exec', 'playwright', 'test', ...process.argv.slice(2)]);
