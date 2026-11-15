/**
 * File path normalization for the policy engine.
 *
 * A path is judged by where it really lands, not by how it is spelled:
 * every symlink on the way is resolved before the lease is checked, and a
 * write that a symlink carries outside the worktree is denied. Names that
 * Windows (or a case-insensitive disk) would read as something else are
 * refused outright, wherever the daemon runs, because repositories travel.
 */

import * as fs from 'node:fs';
import * as path from 'node:path';
import { findUnsafePathChar, globMatches } from '@agent-rooms/protocol';

export type PathVerdict =
  | {
      ok: true;
      /** Absolute real path. */
      real: string;
      /** Relative to the worktree with `/` separators, when inside it. */
      relative?: string;
      inside: boolean;
      /** A symlink was followed on the way. */
      viaSymlink: boolean;
    }
  | { ok: false; rule: string; reason: string };

/** Device names Windows reserves in every folder, with or without an extension. */
const WINDOWS_RESERVED = /^(con|prn|aux|nul|com[0-9\u00b9\u00b2\u00b3]|lpt[0-9\u00b9\u00b2\u00b3]|conin\$|conout\$)$/i;
/** An 8.3 short name such as `PROGRA~1` or `GIT~1` (a known way to spell `.git`). */
const SHORT_NAME = /~\d/;

/** Why a single path segment is refused, or undefined. */
export function segmentProblem(segment: string): string | undefined {
  if (segment === '.' || segment === '..' || segment === '') return undefined;
  if (segment.includes(':')) return 'holds `:` (an alternate data stream or drive on Windows)';
  if (/[. ]$/.test(segment)) return 'ends with a dot or a space, which Windows drops';
  if (WINDOWS_RESERVED.test(segment.split('.')[0]!.trimEnd())) return 'is a name Windows reserves for a device';
  if (SHORT_NAME.test(segment)) return 'looks like an 8.3 short name';
  return undefined;
}

/** Names agents may never write, at any depth, in any letter case. */
const GIT_INTERNALS = new Set(['.git', '.gitmodules']);

function isInside(child: string, parent: string): boolean {
  const rel = path.relative(parent, child);
  return rel === '' || (rel !== '..' && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel));
}

/** The real path of `abs`, resolving symlinks through the deepest part that exists. */
function realPathOf(abs: string): string {
  const missing: string[] = [];
  let current = abs;
  for (;;) {
    try {
      return path.join(fs.realpathSync(current), ...missing.reverse());
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (code !== 'ENOENT' && code !== 'ENOTDIR') throw err;
      // A dangling symlink: refuse to guess where a write through it would land.
      if (fs.lstatSync(current, { throwIfNoEntry: false })?.isSymbolicLink()) {
        throw new Error(`${current} is a symlink to a missing target`);
      }
      const parent = path.dirname(current);
      if (parent === current) throw err;
      missing.push(path.basename(current));
      current = parent;
    }
  }
}

/**
 * Resolve a path an agent wants to read or write. `worktree` must be a real
 * path; `cwd` defaults to it. Refuses names that are not what they seem,
 * anything inside `.git` or named `.gitmodules`, and a path that a symlink
 * carries out of the worktree.
 */
export function resolvePath(worktree: string, input: string, cwd = worktree): PathVerdict {
  if (input.length === 0 || input.length > 4096) return { ok: false, rule: 'path-unreadable', reason: 'path is empty or too long' };
  const bad = findUnsafePathChar(input);
  if (bad) return { ok: false, rule: 'path-unreadable', reason: `path contains a refused character (${bad})` };
  if (input.includes('\\') && path.sep === '/') {
    return { ok: false, rule: 'path-unreadable', reason: 'path uses `\\`, which is a separator on Windows' };
  }
  for (const segment of input.split(/[\\/]/)) {
    if (GIT_INTERNALS.has(segment.toLowerCase())) {
      return { ok: false, rule: 'git-internals', reason: 'agents never touch .git or .gitmodules' };
    }
    const problem = segmentProblem(segment);
    if (problem) return { ok: false, rule: 'path-windows-name', reason: `path segment ${JSON.stringify(segment)} ${problem}` };
  }

  const abs = path.resolve(cwd, input);
  let real: string;
  try {
    real = realPathOf(abs);
  } catch (err) {
    return { ok: false, rule: 'path-unreadable', reason: (err as Error).message };
  }
  const viaSymlink = real !== abs;
  const inside = isInside(real, worktree);
  if (!inside && viaSymlink && isInside(abs, worktree)) {
    return { ok: false, rule: 'symlink-escape', reason: 'a symlink carries this path outside the worktree' };
  }

  for (const p of [abs, real]) {
    if (!isInside(p, worktree)) continue;
    const segments = path.relative(worktree, p).split(path.sep);
    if (segments.some((s) => GIT_INTERNALS.has(s.toLowerCase()))) {
      return { ok: false, rule: 'git-internals', reason: 'agents never touch .git or .gitmodules' };
    }
  }
  const relative = inside ? path.relative(worktree, real).split(path.sep).join('/') : undefined;
  return { ok: true, real, inside, viaSymlink, ...(relative !== undefined ? { relative } : {}) };
}

/**
 * Credentials outside any repository: SSH and cloud keys, package registry
 * tokens, and every vendor CLI's own login (rule 1). Paths relative to home.
 */
const CREDENTIAL_DIRS = [
  '.ssh',
  '.aws',
  '.azure',
  '.gnupg',
  '.kube',
  '.config/gcloud',
  '.config/gh',
  '.docker',
  '.claude',
  '.codex',
  '.grok',
  '.gemini',
  '.config/opencode',
  '.local/share/opencode',
  'Library/Keychains',
];
const CREDENTIAL_FILES = ['.netrc', '.npmrc', '.pypirc', '.git-credentials', '.claude.json'];
const KEY_FILE = /^(id_(rsa|dsa|ecdsa|ed25519)(\.pub)?|.*\.(pem|p12|pfx|key|keystore|jks))$/i;

/** A file holding credentials: under a credential folder in home, or a key file anywhere. */
export function isCredentialPath(real: string, home: string): boolean {
  if (KEY_FILE.test(path.basename(real))) return true;
  if (!isInside(real, home)) return false;
  const rel = path.relative(home, real).split(path.sep).join('/');
  return (
    CREDENTIAL_FILES.some((f) => rel.toLowerCase() === f.toLowerCase()) ||
    CREDENTIAL_DIRS.some((d) => rel.toLowerCase() === d.toLowerCase() || rel.toLowerCase().startsWith(`${d.toLowerCase()}/`))
  );
}

/**
 * Folders package managers fill with third-party code. Agents' file tools
 * never write here (only package-manager commands do), so anything an agent
 * wrote is outside them; the live tests' leak scan relies on that and skips
 * these folders in worktrees.
 */
export const DEPENDENCY_DIRS: ReadonlySet<string> = new Set([
  'node_modules',
  'bower_components',
  'jspm_packages',
  '.pnpm-store',
  '.yarn',
  '.venv',
  'venv',
  '__pypackages__',
]);

/** A path (relative to the worktree, `/`-separated) inside a dependency folder, at any depth. Letter case is ignored. */
export function isDependencyPath(relative: string): boolean {
  return relative.split('/').some((s) => DEPENDENCY_DIRS.has(s.toLowerCase()));
}

/**
 * Settings and config of the agent CLIs themselves. An agent that could write
 * these could switch off its own hooks, add MCP servers, or loosen its own
 * permissions, so writes are always denied: inside the worktree (where a
 * vendor CLI might load project settings) and in the user's home.
 */
const AGENT_CONFIG_DIRS = ['.claude', '.codex', '.grok', '.opencode', '.gemini', '.cursor', '.agents', '.agent', '_agents', '_agent', '.antigravity'];
const AGENT_CONFIG_FILES = ['.mcp.json', 'opencode.json', 'opencode.jsonc', '.claude.json'];
const HOME_AGENT_CONFIG = ['.config/opencode', '.local/share/opencode'];

export function isAgentConfigPath(real: string, worktree: string, home: string): boolean {
  for (const root of [worktree, home]) {
    if (!isInside(real, root)) continue;
    const segments = path.relative(root, real).split(path.sep).map((s) => s.toLowerCase());
    if (segments.some((s) => AGENT_CONFIG_DIRS.includes(s))) return true;
    if (AGENT_CONFIG_FILES.includes(segments.at(-1) ?? '')) return true;
    const rel = segments.join('/');
    if (root === home && HOME_AGENT_CONFIG.some((d) => rel === d || rel.startsWith(`${d}/`))) return true;
  }
  return false;
}

/**
 * Files agent CLIs read as standing instructions. An agent that could write
 * one could plant instructions for the next agent (or its own next session),
 * so writes are always denied anywhere in the worktree, the daemon passes its
 * instructions on the command line instead, and merges flag any change to
 * them.
 */
const INSTRUCTION_FILES = new Set([
  'claude.md',
  'claude.local.md',
  'agents.md',
  'agents.override.md',
  'gemini.md',
  'copilot-instructions.md',
  '.cursorrules',
  '.windsurfrules',
  '.clinerules',
  '.goosehints',
  // Codex loads skills even from an untrusted project (codex 0.165.0 says so at start-up).
  'skill.md',
]);
const INSTRUCTION_DIRS = ['.cursor/rules', '.windsurf/rules', '.clinerules', '.github/instructions', '.roo/rules', '.kiro/steering', '.agents'];

/** True for an instruction file, given a path relative to the worktree with `/` separators. */
export function isInstructionFile(relative: string): boolean {
  const lower = relative.toLowerCase();
  const name = lower.split('/').at(-1) ?? '';
  return INSTRUCTION_FILES.has(name) || INSTRUCTION_DIRS.some((d) => lower === d || lower.startsWith(`${d}/`) || lower.includes(`/${d}/`));
}

export function isAgentInstructionPath(real: string, worktree: string): boolean {
  return isInside(real, worktree) && isInstructionFile(path.relative(worktree, real).split(path.sep).join('/'));
}

/** A secret inside the worktree, such as `.env`, by the policy's globs. */
export function isSecretFile(relative: string, secretGlobs: string[], publicGlobs: string[]): boolean {
  return secretGlobs.some((g) => globMatches(g, relative)) && !publicGlobs.some((g) => globMatches(g, relative));
}

export interface ChangedFile {
  path: string;
  /** File contents before and after, when known. */
  before?: string;
  after?: string;
}

export interface MergeFlag {
  path: string;
  reason: string;
}

const CI_FILES = [
  '.github/workflows/**',
  '.github/actions/**',
  '.gitlab-ci.yml',
  '.circleci/**',
  '.buildkite/**',
  'azure-pipelines.yml',
  'Jenkinsfile',
  '.travis.yml',
];

function manifestScripts(text: string | undefined): string | undefined {
  if (text === undefined) return undefined;
  const parsed = JSON.parse(text) as { scripts?: unknown };
  return JSON.stringify(parsed.scripts ?? {});
}

/**
 * Changes the merge review must call out even when the acceptance checks
 * pass: `.gitattributes` (it can attach filter and diff drivers), CI
 * workflows (they run with the repository's secrets), and package manifest
 * scripts (they run on install and test).
 */
export function mergeFlags(changes: ChangedFile[]): MergeFlag[] {
  const flags: MergeFlag[] = [];
  for (const change of changes) {
    const name = change.path.split('/').at(-1)!.toLowerCase();
    // Compare with dot-matching off and letters folded, so `.GitHub/Workflows/x.yml` is caught too.
    const lower = change.path.toLowerCase();
    if (name === '.gitattributes') flags.push({ path: change.path, reason: '.gitattributes can attach filter and diff drivers' });
    if (isInstructionFile(change.path)) {
      flags.push({ path: change.path, reason: 'agent instruction file: every agent reads it as standing instructions' });
    }
    if (CI_FILES.some((g) => globMatches(g.toLowerCase(), lower) || lower === g.toLowerCase())) {
      flags.push({ path: change.path, reason: 'CI workflow: runs with the repository secrets' });
    }
    if (name === 'package.json') {
      let changed: boolean;
      try {
        changed = manifestScripts(change.before) !== manifestScripts(change.after);
      } catch {
        changed = true;
      }
      if (changed) flags.push({ path: change.path, reason: 'package.json scripts changed: they run on install and test' });
    }
  }
  return flags;
}

/**
 * Files a vendor CLI writes in the worktree for itself, not as the agent's
 * work. Claude Code 2.1.321 stages its settings writes in a `.cc-writes`
 * folder beside the settings file it writes (`.claude/.cc-writes` for project
 * settings); the folder follows the settings file, so no setting or variable
 * moves it. The lease check ignores these, the integrator never merges them
 * (M8), and they go with the worktree when it is removed.
 */
export const VENDOR_STATE_PATHS = ['.claude/.cc-writes'] as const;

/** Whether a repository path (with `/` separators) is one of VENDOR_STATE_PATHS or inside one. Path only; the disk is not read. */
export function isVendorStatePath(relative: string): boolean {
  const p = relative.replace(/\/+$/, '');
  return VENDOR_STATE_PATHS.some((v) => p === v || p.startsWith(`${v}/`));
}

/**
 * Whether a worktree-relative path is vendor state: one of VENDOR_STATE_PATHS
 * or inside one, or a folder that holds nothing else (git lists the
 * untracked `.claude` folder itself when only the staging folder is in it).
 */
export function isVendorState(worktree: string, relative: string): boolean {
  const p = relative.replace(/\/+$/, '');
  if (VENDOR_STATE_PATHS.some((v) => p === v || p.startsWith(`${v}/`))) return true;
  const inside = VENDOR_STATE_PATHS.filter((v) => v.startsWith(`${p}/`));
  if (inside.length === 0) return false;
  // Every entry under the folder must be vendor state (or a folder leading to it).
  const walk = (rel: string): boolean => {
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(path.join(worktree, rel), { withFileTypes: true });
    } catch {
      return false;
    }
    return entries.every((e) => {
      const child = `${rel}/${e.name}`;
      if (VENDOR_STATE_PATHS.some((v) => child === v || child.startsWith(`${v}/`))) return true;
      return e.isDirectory() && !e.isSymbolicLink() && VENDOR_STATE_PATHS.some((v) => v.startsWith(`${child}/`)) && walk(child);
    });
  };
  return walk(p);
}
