/**
 * Repo globs: the path patterns in plans, leases and diff policies, always
 * relative to a worktree root.
 *
 * The grammar is small on purpose, so that "can one file match both of these
 * globs?" has an exact answer instead of a guess:
 *
 * - `/`-separated segments, none of them empty, `.` or `..`
 * - a segment is `**` (any number of whole segments, including none), or a
 *   run of literal characters `[A-Za-z0-9._@+-]`, `*` (any run of characters
 *   inside the segment), `?` (exactly one) and `{a,b}` alternatives (not
 *   nested, no `/` inside, at most 64 expansions per glob)
 *
 * Character classes, negation, extglobs, escapes, spaces and non-ASCII are
 * refused. Every accepted glob means the same thing to picomatch.
 */

import { codePointLabel } from './validators.js';

export const MAX_GLOB_LENGTH = 512;
export const MAX_GLOB_EXPANSIONS = 64;

const GLOBSTAR = '**';
const LITERAL = /^[A-Za-z0-9._@+-]$/;

/** Why `glob` is refused, or undefined when it is a valid repo glob. */
export function globError(glob: string): string | undefined {
  if (glob.length === 0 || glob.length > MAX_GLOB_LENGTH) return `glob must be 1 to ${MAX_GLOB_LENGTH} characters`;
  if (glob.startsWith('/')) return 'glob must be relative to the worktree';
  let expanded: string[];
  try {
    expanded = expandBraces(glob);
  } catch (err) {
    return (err as Error).message;
  }
  for (const g of expanded) {
    for (const segment of g.split('/')) {
      if (segment === '') return 'glob has an empty segment';
      if (segment === '.' || segment === '..') return 'glob must stay inside the worktree';
      if (segment === GLOBSTAR) continue;
      if (segment.includes(GLOBSTAR)) return '`**` must be a whole segment';
      for (const ch of segment) {
        if (ch !== '*' && ch !== '?' && !LITERAL.test(ch)) {
          return `glob contains a refused character (${codePointLabel(ch.codePointAt(0)!)})`;
        }
      }
    }
  }
  return undefined;
}

function expandBraces(glob: string): string[] {
  let out = [''];
  for (let i = 0; i < glob.length; i++) {
    const ch = glob[i]!;
    if (ch === '}') throw new Error('glob has an unmatched `}`');
    if (ch === ',') throw new Error('`,` is only allowed inside `{}`');
    if (ch !== '{') {
      out = out.map((prefix) => prefix + ch);
      continue;
    }
    const close = glob.indexOf('}', i);
    if (close < 0) throw new Error('glob has an unmatched `{`');
    const body = glob.slice(i + 1, close);
    if (body.includes('{')) throw new Error('`{}` alternatives cannot be nested');
    if (body.includes('/')) throw new Error('`{}` alternatives cannot contain `/`');
    const alternatives = body.split(',');
    if (alternatives.length < 2) throw new Error('`{}` needs at least two alternatives');
    if (out.length * alternatives.length > MAX_GLOB_EXPANSIONS) {
      throw new Error(`glob expands to more than ${MAX_GLOB_EXPANSIONS} patterns`);
    }
    out = out.flatMap((prefix) => alternatives.map((alt) => prefix + alt));
    i = close;
  }
  return out;
}

/** The glob's brace expansions, each split into segments. Throws on an invalid glob. */
function compile(glob: string): string[][] {
  const error = globError(glob);
  if (error) throw new Error(`invalid glob ${JSON.stringify(glob)}: ${error}`);
  return expandBraces(glob).map((g) => g.split('/'));
}

/**
 * Memoised search over positions (i, j) in two sequences of lengths n and m.
 * `step` decides one position and may recurse through `go`.
 */
function search(n: number, m: number, step: (i: number, j: number, go: (i: number, j: number) => boolean) => boolean) {
  const memo = new Uint8Array((n + 1) * (m + 1)); // 0 unknown, 1 yes, 2 no
  const go = (i: number, j: number): boolean => {
    const k = i * (m + 1) + j;
    if (memo[k] === 0) memo[k] = step(i, j, go) ? 1 : 2;
    return memo[k] === 1;
  };
  return go(0, 0);
}

/** Can some segment name match both segment patterns? Case-insensitive, and wildcards may match a leading dot. */
function segmentsOverlap(a: string, b: string): boolean {
  const p = a.toLowerCase();
  const q = b.toLowerCase();
  return search(p.length, q.length, (i, j, go) => {
    if (i === p.length && j === q.length) return true;
    if (p[i] === '*') return go(i + 1, j) || (j < q.length && go(i, j + 1));
    if (q[j] === '*') return go(i, j + 1) || (i < p.length && go(i + 1, j));
    if (i === p.length || j === q.length) return false;
    return (p[i] === '?' || q[j] === '?' || p[i] === q[j]) && go(i + 1, j + 1);
  });
}

function sequencesOverlap(a: string[], b: string[]): boolean {
  return search(a.length, b.length, (i, j, go) => {
    if (i === a.length && j === b.length) return true;
    if (a[i] === GLOBSTAR) return go(i + 1, j) || (j < b.length && go(i, j + 1));
    if (b[j] === GLOBSTAR) return go(i, j + 1) || (i < a.length && go(i + 1, j));
    if (i === a.length || j === b.length) return false;
    return segmentsOverlap(a[i]!, b[j]!) && go(i + 1, j + 1);
  });
}

/**
 * True when some file path could match both globs. Two agents' write leases
 * conflict exactly when this is true.
 *
 * It errs toward yes: letters compare case-insensitively (macOS and Windows
 * file systems usually do) and wildcards may match dotfiles, so two globs
 * that could reach the same file on any of those systems always overlap.
 */
export function globsOverlap(a: string, b: string): boolean {
  const left = compile(a);
  const right = compile(b);
  return left.some((x) => right.some((y) => sequencesOverlap(x, y)));
}

/** A wildcard never matches a leading dot, as in picomatch: `*` does not match `.env`. */
function segmentMatches(pattern: string, name: string): boolean {
  if (name.startsWith('.') && !pattern.startsWith('.')) return false;
  return search(pattern.length, name.length, (i, j, go) => {
    if (i === pattern.length) return j === name.length;
    if (pattern[i] === '*') return go(i + 1, j) || (j < name.length && go(i, j + 1));
    if (j === name.length) return false;
    return (pattern[i] === '?' || pattern[i] === name[j]) && go(i + 1, j + 1);
  });
}

function sequenceMatches(glob: string[], path: string[]): boolean {
  return search(glob.length, path.length, (i, j, go) => {
    if (i === glob.length) return j === path.length;
    if (glob[i] === GLOBSTAR) return go(i + 1, j) || (j < path.length && !path[j]!.startsWith('.') && go(i, j + 1));
    if (j === path.length) return false;
    return segmentMatches(glob[i]!, path[j]!) && go(i + 1, j + 1);
  });
}

/**
 * True when `path`, relative to the worktree root with `/` separators, matches
 * the glob. It errs toward no: letters compare exactly and wildcards skip
 * dotfiles, so a lease never covers a file it does not plainly name. A path
 * that is absolute or holds an empty, `.` or `..` segment never matches.
 */
export function globMatches(glob: string, path: string): boolean {
  const segments = path.split('/');
  if (path.startsWith('/') || segments.some((s) => s === '' || s === '.' || s === '..')) return false;
  return compile(glob).some((g) => sequenceMatches(g, segments));
}
