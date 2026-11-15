/**
 * Our own macOS Seatbelt sandbox for ACP agents (grok, opencode, gemini,
 * agy). None of them has a sandbox we can drive from ACP and check (opencode
 * has none at all; grok's and gemini's need their own config and cannot
 * block child network on macOS), so the daemon runs the unmodified vendor
 * binary under /usr/bin/sandbox-exec with a profile it writes per session.
 * The profile covers the vendor process and everything it starts: its shell
 * tool, its file tools and the Team Board shim.
 *
 * What it does (verified on macOS 27 with all four agents, compat matrix):
 * - Reads and writes are denied for credential folders in the owner's home
 *   (the shared list in ../env.ts), every vendor's own home in the owner's
 *   home, the login keychains, the daemon's data folder and any other
 *   protected path.
 * - Writes are denied everywhere except the worktree, the session temp
 *   folder, this session's vendor home and /dev. A later allow overrides an
 *   earlier deny (verified), which is how the vendor home and the board token
 *   file are carved out of the denied data folder.
 * - Network stays on: the agent needs its model API. So this does not count
 *   as a confined sandbox for the policy engine; shell commands still ask.
 *
 * Paths are written as SBPL string literals; anything that is not a plain
 * absolute path is refused, so nothing can close the string.
 */

import * as fs from 'node:fs';
import * as path from 'node:path';
import { SANDBOXED_CREDENTIAL_PATHS } from '../env.js';

export const SANDBOX_EXEC = '/usr/bin/sandbox-exec';

/** Our sandbox exists only on macOS for now (docs/TODO.md); elsewhere an ACP agent is refused, never run unsandboxed. */
export function seatbeltAvailable(platform: NodeJS.Platform = process.platform, exists: (p: string) => boolean = fs.existsSync): boolean {
  return platform === 'darwin' && exists(SANDBOX_EXEC);
}

/** Vendor homes and logins in the owner's home that no ACP agent may touch (its own lives elsewhere). */
const VENDOR_HOMES = ['.gemini', '.grok', '.codex', '.claude', '.cursor', '.config/opencode', '.local/share/opencode', '.antigravity', 'Library/Keychains'];

export interface SeatbeltPaths {
  /** The owner's real home folder. */
  home: string;
  worktree: string;
  tempDir: string;
  /** This session's vendor home (GROK_HOME, GEMINI_CLI_HOME, XDG dirs, --gemini-dir). */
  vendorHome: string;
  /** Folders to deny outright, such as the daemon's data folder and the persistent codex home. */
  protectedPaths: string[];
  /** Single files to allow inside a protected folder: the board token file. */
  allowFiles?: string[];
  /**
   * Outbound network only to this port on the loopback address (the daemon's
   * egress allowlist proxy), nothing else. Absent: network stays on.
   */
  onlyLocalPort?: number;
  /**
   * No network beyond this machine: outbound connections only to loopback
   * addresses (any port), so a test may start and reach its own local server.
   * Used for acceptance checks (M8). Ignored when onlyLocalPort is set.
   */
  onlyLoopback?: boolean;
}

export function sbplPath(p: string): string {
  // eslint-disable-next-line no-control-regex -- refusing control characters is the point
  if (!path.isAbsolute(p) || /["\\\u0000-\u001f\u007f]/.test(p)) throw new Error(`not a plain absolute path for the sandbox profile: ${JSON.stringify(p)}`);
  return `"${p}"`;
}

const subpath = (p: string) => `(subpath ${sbplPath(p)})`;
const literal = (p: string) => `(literal ${sbplPath(p)})`;

/**
 * Seatbelt matches real paths (verified: an allow for /tmp/ar-x never matched,
 * because /tmp is a link to /private/tmp, and opencode died with EPERM). So
 * every path is resolved first; one that does not exist yet keeps its name
 * under its parent's real path.
 */
function real(p: string): string {
  sbplPath(p);
  try {
    return fs.realpathSync(p);
  } catch {
    const parent = path.dirname(p);
    return parent === p ? p : path.join(real(parent), path.basename(p));
  }
}

export function seatbeltProfile(input: SeatbeltPaths): string {
  const paths: SeatbeltPaths = {
    home: real(input.home),
    worktree: real(input.worktree),
    tempDir: real(input.tempDir),
    vendorHome: real(input.vendorHome),
    protectedPaths: input.protectedPaths.map(real),
    allowFiles: (input.allowFiles ?? []).map(real),
  };
  const denied = [
    ...new Set([...SANDBOXED_CREDENTIAL_PATHS, ...VENDOR_HOMES].map((rel) => path.join(paths.home, rel))),
    ...paths.protectedPaths,
  ];
  const writable = [paths.worktree, paths.tempDir, paths.vendorHome];
  return [
    '(version 1)',
    '(allow default)',
    `(deny file-read* file-write* ${denied.map(subpath).join(' ')})`,
    '(deny file-write* (subpath "/"))',
    `(allow file-write* ${writable.map(subpath).join(' ')} (subpath "/dev"))`,
    // Carved back out of the denied folders (the worktrees folder holds every room's worktrees):
    // this session's own worktree, home and files. Verified: the later allow wins.
    `(allow file-read* file-write* ${[paths.worktree, paths.vendorHome, paths.tempDir].map(subpath).join(' ')}${(paths.allowFiles ?? []).map((f) => ` ${literal(f)}`).join('')})`,
    // Node and Bun resolve real paths, which needs lstat on every parent folder (verified: gemini and
    // opencode die with EPERM otherwise). Metadata only, of those exact folders, never their contents.
    `(allow file-read-metadata ${ancestors([paths.worktree, paths.vendorHome, paths.tempDir, ...(paths.allowFiles ?? [])]).map(literal).join(' ')})`,
    ...(input.onlyLocalPort !== undefined ? networkOnlyTo(input.onlyLocalPort) : input.onlyLoopback ? LOOPBACK_ONLY : []),
    '',
  ].join('\n');
}

/** Outbound connections only to one loopback port; everything else, unix sockets included, is denied. */
function networkOnlyTo(port: number): string[] {
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error(`not a port: ${port}`);
  return ['(deny network-outbound)', `(allow network-outbound (remote ip "localhost:${port}"))`];
}

/** Outbound connections only to this machine (verified: a public host and DNS lookups are refused, a local server is reached; unix sockets stay denied, so nothing reaches the system resolver). */
const LOOPBACK_ONLY = ['(deny network-outbound)', '(allow network-outbound (remote ip "localhost:*"))'];

/** Every parent folder of these paths, up to the root. */
function ancestors(paths: string[]): string[] {
  const out = new Set<string>();
  for (const p of paths) {
    for (let d = path.dirname(p); d !== path.dirname(d); d = path.dirname(d)) out.add(d);
    out.add('/');
  }
  return [...out];
}

/** The command line: sandbox-exec, our profile file, then the vendor binary and its arguments. */
export function seatbeltCommand(profileFile: string, bin: string, args: string[]): { command: string; args: string[] } {
  return { command: SANDBOX_EXEC, args: ['-f', profileFile, bin, ...args] };
}
