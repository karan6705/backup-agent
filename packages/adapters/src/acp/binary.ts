/**
 * Finding the owner's vendor binary and checking it is the real one before
 * the daemon runs it (rule 2: we spawn the user-installed CLI, never one we
 * bundle). PATH can hold look-alikes (npm @vibe-kit/grok-cli is also called
 * `grok`), so each binary is resolved to its real path and checked:
 *
 * - grok, opencode, agy: a Mach-O signed by the vendor's Apple Developer ID
 *   team (codesign), so a renamed script or another program fails.
 * - gemini: a node script, so the real path must be the bundle of the npm
 *   package @google/gemini-cli, whose package.json names it.
 * - Then `--version` must print the shape that vendor prints.
 *
 * Verified on 2026-11-11 (compat matrix). Only execFile with argument arrays.
 */

import { execFile } from 'node:child_process';
import * as fs from 'node:fs';
import * as path from 'node:path';
import type { AcpVendor } from './vendors.js';

/** Apple Developer ID team identifiers (codesign TeamIdentifier) of the vendors. */
export const VENDOR_TEAM_ID: Record<Exclude<AcpVendor, 'gemini'>, string> = {
  grok: '5Y6N3AJ54S', // X.AI Corporation
  opencode: '5NZ4Q7NXJ4', // Anomaly Innovations, Inc.
  agy: 'EQHXZ8M8AV', // Google LLC
};

/** What `<bin> --version` prints, and where the version is in it. */
const VERSION_SHAPE: Record<AcpVendor, RegExp> = {
  grok: /^grok (\d+\.\d+\.\d+)\b/,
  opencode: /^(\d+\.\d+\.\d+)\s*$/,
  gemini: /^(\d+\.\d+\.\d+)\s*$/,
  agy: /^(\d+\.\d+\.\d+)\s*$/,
};

export interface VendorBinary {
  vendor: AcpVendor;
  /** What to spawn: the resolved real path (gemini: its bin link, which runs node). */
  bin: string;
  realPath: string;
  version: string;
}

function run(bin: string, args: string[], env: NodeJS.ProcessEnv): Promise<{ stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    execFile(bin, args, { shell: false, timeout: 20_000, env, maxBuffer: 1 << 20 }, (err, stdout, stderr) =>
      err ? reject(err) : resolve({ stdout: String(stdout), stderr: String(stderr) }),
    );
  });
}

/** The first `name` on PATH that is an executable file, as given (not resolved). */
export function findOnPath(name: string, envPath: string | undefined = process.env.PATH): string | undefined {
  for (const dir of (envPath ?? '').split(path.delimiter)) {
    if (!dir || !path.isAbsolute(dir)) continue;
    const candidate = path.join(dir, name);
    try {
      fs.accessSync(candidate, fs.constants.X_OK);
      if (fs.statSync(candidate).isFile()) return candidate;
    } catch {
      // Not here.
    }
  }
  return undefined;
}

export interface CheckBinaryOptions {
  /** An explicit path instead of the PATH lookup. */
  bin?: string;
  env?: NodeJS.ProcessEnv;
  /** Tests: skip the code-signing check (stand-in binaries are unsigned). */
  skipSignature?: boolean;
}

/** Resolves and checks a vendor binary; throws with a plain reason when it is not the vendor's. */
export async function checkVendorBinary(vendor: AcpVendor, options: CheckBinaryOptions = {}): Promise<VendorBinary> {
  const env = options.env ?? process.env;
  const found = options.bin ?? findOnPath(vendor, env.PATH);
  if (!found) throw new Error(`${vendor} is not installed (not on PATH)`);
  const realPath = fs.realpathSync(found);

  if (!options.skipSignature) {
    if (vendor === 'gemini') {
      const pkgDir = path.dirname(path.dirname(realPath));
      const pkg = JSON.parse(fs.readFileSync(path.join(pkgDir, 'package.json'), 'utf8')) as { name?: string };
      if (path.basename(realPath) !== 'gemini.js' || path.basename(path.dirname(realPath)) !== 'bundle' || pkg.name !== '@google/gemini-cli') {
        throw new Error(`${found} is not Google's Gemini CLI (@google/gemini-cli)`);
      }
    } else {
      // codesign prints its details on stderr.
      const { stderr } = await run('/usr/bin/codesign', ['-dv', '--verbose=2', realPath], env).catch(() => {
        throw new Error(`${realPath} is not code-signed, so it is not the ${vendor} vendor's binary`);
      });
      const team = /^TeamIdentifier=(\S+)$/m.exec(stderr)?.[1];
      if (team !== VENDOR_TEAM_ID[vendor]) throw new Error(`${realPath} is signed by team ${team ?? 'none'}, not the ${vendor} vendor (${VENDOR_TEAM_ID[vendor]})`);
    }
  }

  const { stdout } = await run(found, ['--version'], env);
  const version = VERSION_SHAPE[vendor].exec(stdout.trim())?.[1];
  if (!version) throw new Error(`${found} --version did not print a ${vendor} version`);
  return { vendor, bin: vendor === 'gemini' ? found : realPath, realPath, version };
}
