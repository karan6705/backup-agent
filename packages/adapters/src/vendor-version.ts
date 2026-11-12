/**
 * Which vendor CLI versions Agent Rooms has verified its launch settings
 * against (tools/compat-sweep/compat-matrix.json; a test keeps the two
 * equal), and the free checks for one it has not.
 *
 * Vendors update their CLIs on their own (claude went from 2.1.301 to
 * 2.1.321 between two sweeps), so every launch reads the real binary's
 * version: a verified one starts normally; an unverified one is refused in a
 * release build, and in development gets a warning and the flag check below
 * (does --help still list the flags our launch passes).
 */

import { execFile } from 'node:child_process';
import type { AcpVendor } from './acp/vendors.js';

export type VendorName = 'claude' | 'codex' | AcpVendor;

/** Versions whose launch settings were verified. Update only after re-verifying (and the matrix with it). */
export const VERIFIED_VERSIONS: Record<VendorName, readonly string[]> = {
  claude: ['2.1.321'],
  codex: ['0.165.0'],
  grok: ['1.0.70'],
  opencode: ['1.19.5'],
  gemini: ['0.68.0'],
  agy: ['1.5.6'],
};

/** The flags each launch passes, and the help command that should list them. */
export const LAUNCH_FLAGS: Record<VendorName, { help: string[]; flags: string[]; helpIsComplete: boolean }> = {
  claude: {
    help: ['--help'],
    flags: ['--output-format', '--input-format', '--permission-mode', '--setting-sources', '--settings', '--strict-mcp-config', '--mcp-config', '--tools', '--no-session-persistence', '--max-budget-usd'],
    // claude leaves hidden options out of --help, so a missing one is only a warning.
    helpIsComplete: false,
  },
  codex: { help: ['app-server', '--help'], flags: ['--listen'], helpIsComplete: true },
  grok: { help: ['agent', '--help'], flags: ['--no-leader', '--model'], helpIsComplete: true },
  opencode: { help: ['acp', '--help'], flags: ['--cwd'], helpIsComplete: true },
  gemini: { help: ['--help'], flags: ['--acp', '--allowed-mcp-server-names', '--model'], helpIsComplete: true },
  agy: { help: ['acp', '--help'], flags: ['--gemini-dir', '--disable-telemetry', '--include-default-customizations'], helpIsComplete: true },
};

/** The flags a --help text does not list as options (whole names only: --model is not --model-id). */
export function missingFlags(helpText: string, flags: string[]): string[] {
  return flags.filter((f) => !new RegExp(`(^|[\\s,\\[(])${f.replace(/-/g, '\\-')}(?![\\w-])`, 'm').test(helpText));
}

function run(bin: string, args: string[]): Promise<string> {
  return new Promise((resolve) => {
    execFile(bin, args, { shell: false, timeout: 30_000, maxBuffer: 4 << 20 }, (_err, stdout, stderr) => resolve(`${String(stdout)}\n${String(stderr)}`));
  });
}

/** The x.y.z a CLI prints for --version, or undefined. */
export async function cliVersion(bin: string): Promise<string | undefined> {
  return /(\d+\.\d+\.\d+)/.exec(await run(bin, ['--version']))?.[1];
}

export interface VersionGate {
  version: string;
  verified: boolean;
  /** For an unverified version: what the flag check found. */
  notes: string[];
}

/**
 * The launch-time version gate. Throws to refuse; returns notes to warn
 * about. `release` refuses any unverified version; development runs the
 * flag check and refuses only a missing flag in a complete --help.
 */
export async function gateVendorVersion(vendor: VendorName, bin: string, options: { release: boolean; version?: string }): Promise<VersionGate> {
  const version = options.version ?? (await cliVersion(bin));
  if (!version) throw new Error(`${vendor} --version printed no version`);
  const verified = VERIFIED_VERSIONS[vendor];
  if (verified.includes(version)) return { version, verified: true, notes: [] };
  if (options.release) {
    throw new Error(`${vendor} ${version} is not a version Agent Rooms has verified (verified: ${verified.join(', ')}). Install a verified version or update Agent Rooms.`);
  }
  const { help, flags, helpIsComplete } = LAUNCH_FLAGS[vendor];
  const absent = missingFlags(await run(bin, help), flags);
  if (absent.length > 0 && helpIsComplete) {
    throw new Error(`${vendor} ${version} is unverified and \`${help.join(' ')}\` no longer lists ${absent.join(', ')}, which our launch passes`);
  }
  const notes = [`${vendor} ${version} is not verified (verified: ${verified.join(', ')}); development build, so it runs after the flag check`];
  if (absent.length > 0) notes.push(`\`${help.join(' ')}\` does not list ${absent.join(', ')} (may be hidden options)`);
  return { version, verified: false, notes };
}
