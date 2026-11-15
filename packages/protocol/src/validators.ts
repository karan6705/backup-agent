/**
 * Rule 7: nothing an agent or a remote user can influence reaches git or a
 * shell unchecked. Branch names are built only by the daemon, from validated
 * ids, and anything else bound for git is screened for characters that a
 * shell, git or a terminal would treat specially.
 *
 * Reference case: the 2026 Codex branch-name command injection, where a
 * branch name carried shell syntax into a command line.
 */

import { AGENT_ID_RE, UUID_RE } from './ids.js';

/**
 * Code points refused in any value bound for git or a process argv: C0 and C1
 * controls, Unicode spaces and separators other than the ASCII space (U+3000
 * among them), and bidi and zero-width format characters.
 */
const REFUSED_RANGES: ReadonlyArray<readonly [number, number]> = [
  [0x0000, 0x001f],
  [0x007f, 0x009f],
  [0x00a0, 0x00a0],
  [0x1680, 0x1680],
  [0x180e, 0x180e],
  [0x2000, 0x200f],
  [0x2028, 0x202f],
  [0x205f, 0x206f],
  [0x3000, 0x3000],
  [0xfeff, 0xfeff],
];

/** ASCII characters a shell, git or a glob would treat specially. */
const SHELL_META = new Set(';|$`&<>(){}[]\\\'"*?!~#');

export function codePointLabel(cp: number): string {
  return `U+${cp.toString(16).toUpperCase().padStart(4, '0')}`;
}

function firstRefused(value: string, meta: ReadonlySet<string>): string | undefined {
  for (const ch of value) {
    const cp = ch.codePointAt(0)!;
    if (meta.has(ch) || REFUSED_RANGES.some(([lo, hi]) => cp >= lo && cp <= hi)) return codePointLabel(cp);
  }
  return undefined;
}

/** The first refused character in `value`, as a code point like `U+3000`, or undefined. */
export function findUnsafeChar(value: string): string | undefined {
  return firstRefused(value, SHELL_META);
}

export function assertSafeText(value: string, what: string): void {
  const bad = findUnsafeChar(value);
  if (bad) throw new Error(`${what} contains a refused character (${bad})`);
}

/**
 * The characters rule 7 names, for local paths bound for git: controls,
 * non-ASCII spaces and format characters, `;`, `|`, `$` and backticks. A path
 * keeps ordinary punctuation such as spaces and parentheses, which a user's
 * folder names can hold and an argv element carries safely.
 */
const PATH_META = new Set(';|$`');

/** The first refused character in a local path, as a code point, or undefined. */
export function findUnsafePathChar(value: string): string | undefined {
  return firstRefused(value, PATH_META);
}

export function assertSafePath(value: string, what: string): void {
  const bad = findUnsafePathChar(value);
  if (bad) throw new Error(`${what} contains a refused character (${bad})`);
}

const BRANCH_RE = new RegExp(
  `^room/(${UUID_RE.source.slice(1, -1)})/(${AGENT_ID_RE.source.slice(1, -1)})/(${UUID_RE.source.slice(1, -1)})$`,
);

/** The only branch shape the daemon creates: `room/<roomUuid>/<agentId>/<taskUuid>`. */
export function branchName(roomId: string, agentId: string, taskId: string): string {
  if (!UUID_RE.test(roomId)) throw new Error('branch room id must be a lower-case UUID');
  if (!AGENT_ID_RE.test(agentId)) throw new Error('branch agent id must match ^[a-z][a-z0-9-]{0,31}$');
  if (!UUID_RE.test(taskId)) throw new Error('branch task id must be a lower-case UUID');
  return `room/${roomId}/${agentId}/${taskId}`;
}

const INTEGRATION_RE = new RegExp(`^room/(${UUID_RE.source.slice(1, -1)})/integration$`);

/** A room's integration branch: `room/<roomUuid>/integration`. Task branches merge into it (M8), only with the owner's approval. */
export function integrationBranchName(roomId: string): string {
  if (!UUID_RE.test(roomId)) throw new Error('branch room id must be a lower-case UUID');
  return `room/${roomId}/integration`;
}

export function isIntegrationBranchName(name: string): boolean {
  return INTEGRATION_RE.test(name);
}

/**
 * True only for a name `branchName` could have produced. Every segment is
 * ASCII lower-case alphanumerics and hyphens and none starts with `-`, so the
 * name cannot be read as a git option, hold `..`, `@{` or `.lock`, or carry a
 * character outside the allowlist.
 */
export function isDaemonBranchName(name: string): boolean {
  return BRANCH_RE.test(name);
}

/**
 * A branch of the owner's that "Apply to my branch" may write to: plain ASCII
 * (letters, digits, `.`, `_`, `-`, `/`), at most 200 characters, never one of
 * the daemon's own `room/...` branches, and no shape git refuses (`..`, `//`,
 * a leading `-` or `.`, a trailing `/`, `.` or `.lock`). The daemon also asks
 * `git check-ref-format --branch` before using one.
 */
export function isOwnerBranchName(name: string): boolean {
  if (!/^[A-Za-z0-9_][A-Za-z0-9._/-]{0,199}$/.test(name)) return false;
  if (name === 'HEAD' || name.startsWith('room/') || name === 'room') return false;
  if (name.includes('..') || name.includes('//') || name.endsWith('/') || name.endsWith('.') || name.endsWith('.lock')) return false;
  return name.split('/').every((seg) => seg !== '' && !seg.startsWith('.') && !seg.endsWith('.lock'));
}
