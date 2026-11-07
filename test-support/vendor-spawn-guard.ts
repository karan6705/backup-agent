/**
 * Loaded before every test file (each package's vitest setupFiles). Tests must
 * never launch a real vendor CLI: that spends the owner's money, uses their
 * logins, and makes results depend on what is installed. Every child_process
 * launch function is wrapped and refuses `claude`, `codex`, `grok` and
 * `opencode` (directly, through a shell, or as a node entry point) unless
 * LIVE_TESTS=1, which only the separate live suites set.
 */

import { createRequire, syncBuiltinESMExports } from 'node:module';
import * as path from 'node:path';

const VENDORS = new Set(['claude', 'codex', 'grok', 'opencode']);
const SHELLS = new Set(['sh', 'bash', 'zsh', 'dash', 'ksh', 'fish', 'cmd', 'powershell', 'pwsh']);
/** npm package paths of the vendor CLIs, for `node <their cli.js>`. */
const VENDOR_PACKAGES = /(@anthropic-ai[\\/]claude-code|@openai[\\/]codex|opencode-ai|@vibe-kit[\\/]grok-cli|[\\/]\.grok[\\/]bin)/;

const commandName = (file: unknown) => path.basename(String(file).replace(/\\/g, '/')).toLowerCase().replace(/\.(exe|cmd|bat|ps1)$/, '');

/** The vendor a launch would start, if any. */
export function vendorLaunched(file: unknown, args: readonly unknown[] = []): string | undefined {
  const name = commandName(file);
  if (VENDORS.has(name)) return name;
  if (VENDOR_PACKAGES.test(String(file))) return String(file);
  if (SHELLS.has(name)) {
    for (const a of args) {
      const first = String(a).trim().split(/\s+/)[0] ?? '';
      if (VENDORS.has(commandName(first))) return commandName(first);
    }
  }
  if (name === 'node' || name === 'bun' || name === 'deno') {
    for (const a of args) if (VENDOR_PACKAGES.test(String(a))) return String(a);
  }
  return undefined;
}

export function installVendorSpawnGuard(): void {
  if (process.env.LIVE_TESTS === '1') return;
  const require = createRequire(import.meta.url);
  const cp = require('node:child_process') as Record<string, unknown>;
  if ((cp as { __vendorGuard?: boolean }).__vendorGuard) return;
  for (const fn of ['spawn', 'spawnSync', 'execFile', 'execFileSync', 'exec', 'execSync', 'fork']) {
    const original = cp[fn] as (...a: unknown[]) => unknown;
    cp[fn] = function guarded(this: unknown, file: unknown, ...rest: unknown[]) {
      const args = Array.isArray(rest[0]) ? (rest[0] as unknown[]) : [];
      // exec/execSync take one command string.
      const hit = fn === 'exec' || fn === 'execSync' ? vendorLaunched(String(file).trim().split(/\s+/)[0], []) : vendorLaunched(file, args);
      if (hit) {
        throw new Error(`a test tried to launch the real ${hit} CLI; vendor binaries run only in the live suite (LIVE_TESTS=1)`);
      }
      return original.call(this, file, ...rest);
    };
  }
  (cp as { __vendorGuard?: boolean }).__vendorGuard = true;
  syncBuiltinESMExports();
}

installVendorSpawnGuard();
