#!/usr/bin/env tsx
/**
 * Compatibility sweep: do the vendor CLIs on this machine still match what
 * Agent Rooms was verified against (compat-matrix.json)?
 *
 * Deterministic, no LLM, no model requests, no keys. For claude, codex,
 * grok, opencode, gemini and agy:
 *   1. The binary: found on PATH, and for the ACP agents checked to be the
 *      vendor's own (code signature or npm package), as the daemon does
 *      before every launch.
 *   2. The version against the matrix. A different version is a regression:
 *      the launch settings were verified against the pinned one, so someone
 *      re-verifies and updates the matrix before it is trusted.
 *   3. The flags our launches pass, in the binary's --help. A missing flag
 *      is a regression for the CLIs whose help lists every option; for
 *      claude it is a warning (claude leaves hidden options out of --help).
 *   4. With --live: the daemon's no-cost live checks (start-up under our
 *      sandbox in a hostile worktree, and the API-redirect check with
 *      placeholder keys), with model turns switched off.
 *
 * Usage (from the repo root):
 *   pnpm --filter @agent-rooms/compat-sweep sweep             table, exit 1 on a regression
 *   pnpm --filter @agent-rooms/compat-sweep sweep -- --json   machine-readable
 *   pnpm --filter @agent-rooms/compat-sweep sweep -- --live --allow-missing agy
 *
 * Originally forked from claw-orchestrator's scripts/sweep.ts (MIT, Copyright
 * (c) 2024 enderfga, see LICENSE); rewritten for Agent Rooms in Phase 0 step 10.
 */

import { execFile, spawn } from 'node:child_process';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';
import { checkVendorBinary, findOnPath, type AcpVendor } from '@agent-rooms/adapters';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '..', '..');

export type Vendor = 'claude' | 'codex' | AcpVendor;
export const VENDORS: Vendor[] = ['claude', 'codex', 'grok', 'opencode', 'gemini', 'agy'];

/** The flags each launch passes, and the help command that should list them. */
export const FLAGS: Record<Vendor, { help: string[]; flags: string[]; helpIsComplete: boolean }> = {
  claude: {
    help: ['--help'],
    flags: ['--output-format', '--input-format', '--permission-mode', '--setting-sources', '--settings', '--strict-mcp-config', '--mcp-config', '--tools', '--no-session-persistence', '--max-budget-usd'],
    helpIsComplete: false,
  },
  codex: { help: ['app-server', '--help'], flags: ['--listen'], helpIsComplete: true },
  grok: { help: ['agent', '--help'], flags: ['--no-leader', '--model'], helpIsComplete: true },
  opencode: { help: ['acp', '--help'], flags: ['--cwd'], helpIsComplete: true },
  gemini: { help: ['--help'], flags: ['--acp', '--allowed-mcp-server-names', '--model'], helpIsComplete: true },
  agy: { help: ['acp', '--help'], flags: ['--gemini-dir', '--disable-telemetry', '--include-default-customizations'], helpIsComplete: true },
};

const VERSION: Partial<Record<Vendor, RegExp>> = { claude: /(\d+\.\d+\.\d+)/, codex: /(\d+\.\d+\.\d+)/ };

export interface Finding {
  vendor: Vendor;
  status: 'ok' | 'regression' | 'warning' | 'missing';
  installed?: string;
  pinned?: string;
  notes: string[];
}

function run(bin: string, args: string[], timeoutMs = 30_000): Promise<string> {
  return new Promise((resolve) => {
    execFile(bin, args, { shell: false, timeout: timeoutMs, maxBuffer: 4 << 20 }, (_err, stdout, stderr) => resolve(`${String(stdout)}\n${String(stderr)}`));
  });
}

export function pinnedVersions(matrixFile = path.join(HERE, 'compat-matrix.json')): Partial<Record<Vendor, string>> {
  const m = JSON.parse(fs.readFileSync(matrixFile, 'utf8')) as Record<string, { version?: string }>;
  return Object.fromEntries(VENDORS.flatMap((v) => (m[v]?.version ? [[v, m[v]!.version!]] : [])));
}

/** The flags a --help text does not list as options (whole flag names only: --model is not --model-id). */
export function missingFlags(helpText: string, flags: string[]): string[] {
  return flags.filter((f) => !new RegExp(`(^|[\\s,\\[(])${f.replace(/-/g, '\\-')}(?![\\w-])`, 'm').test(helpText));
}

export async function sweepVendor(vendor: Vendor, pinned: string | undefined, allowMissing: boolean): Promise<Finding> {
  const notes: string[] = [];
  let bin: string | undefined;
  let installed: string | undefined;
  try {
    if (vendor === 'claude' || vendor === 'codex') {
      bin = findOnPath(vendor);
      if (!bin) throw new Error(`${vendor} is not installed (not on PATH)`);
      installed = VERSION[vendor]!.exec(await run(bin, ['--version']))?.[1];
      if (!installed) throw new Error(`${vendor} --version printed no version`);
    } else {
      const b = await checkVendorBinary(vendor);
      bin = b.bin;
      installed = b.version;
    }
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    const missing = /not installed/.test(message);
    return { vendor, status: missing && allowMissing ? 'missing' : 'regression', ...(pinned ? { pinned } : {}), notes: [message] };
  }

  let status: Finding['status'] = 'ok';
  if (!pinned) {
    status = 'regression';
    notes.push('no pinned version in the compat matrix');
  } else if (installed !== pinned) {
    status = 'regression';
    notes.push(`installed ${installed}, verified ${pinned}: re-verify the launch settings and update the matrix`);
  }

  const { help, flags, helpIsComplete } = FLAGS[vendor];
  const text = await run(bin, help);
  const absent = missingFlags(text, flags);
  if (absent.length > 0) {
    notes.push(`${help.join(' ')} does not list ${absent.join(', ')}`);
    if (helpIsComplete) status = 'regression';
    else if (status === 'ok') status = 'warning';
  }
  return { vendor, status, installed, ...(pinned ? { pinned } : {}), notes };
}

/** The daemon's no-cost live checks: start-up under the sandbox, and the redirect check. */
function runLive(): Promise<number> {
  return new Promise((resolve) => {
    const child = spawn(
      'pnpm',
      ['--filter', '@agent-rooms/daemon', 'exec', 'vitest', 'run', '--config', 'vitest.live.config.ts', 'src/__tests__/acp.live.test.ts', 'src/__tests__/redirect.live.test.ts'],
      { cwd: ROOT, stdio: 'inherit', shell: false, env: { ...process.env, AR_BUILD: 'development', AR_NO_MODEL_TURNS: '1' } },
    );
    child.on('exit', (code) => resolve(code ?? 1));
    child.on('error', () => resolve(1));
  });
}

async function main(argv: string[]): Promise<number> {
  const json = argv.includes('--json');
  const allowMissing = new Set<string>();
  for (let i = 0; i < argv.length; i++) if (argv[i] === '--allow-missing' && argv[i + 1]) allowMissing.add(argv[++i]!);
  const pinned = pinnedVersions();
  const findings = [];
  for (const v of VENDORS) findings.push(await sweepVendor(v, pinned[v], allowMissing.has(v)));
  const regressions = findings.filter((f) => f.status === 'regression').length;

  if (json) {
    process.stdout.write(`${JSON.stringify({ findings, regressions }, null, 2)}\n`);
  } else {
    for (const f of findings) {
      process.stdout.write(`${f.vendor.padEnd(9)} ${f.status.padEnd(10)} ${(f.installed ?? '-').padEnd(10)} pinned ${(f.pinned ?? '-').padEnd(10)}\n`);
      for (const n of f.notes) process.stdout.write(`          ${n}\n`);
    }
    process.stdout.write(regressions === 0 ? 'No regressions.\n' : `${regressions} regression(s).\n`);
  }
  let code = regressions === 0 ? 0 : 1;
  if (argv.includes('--live')) code = (await runLive()) === 0 ? code : 1;
  return code;
}

if (import.meta.url === `file://${process.argv[1]}`) {
  process.exitCode = await main(process.argv.slice(2));
}
