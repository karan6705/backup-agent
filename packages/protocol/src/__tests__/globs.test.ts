import { describe, it, expect } from 'vitest';
import { globError, globMatches, globsOverlap, MAX_GLOB_LENGTH } from '../globs.js';
import { RepoGlob } from '../payloads.js';

describe('the repo glob grammar', () => {
  it.each([
    'src/**',
    'src/**/*.ts',
    '**/*.test.ts',
    'README.md',
    'packages/*/src/**',
    'src/*.{ts,tsx}',
    '.github/workflows/*.yml',
    'a/b?c',
    '@scope/pkg+x/**',
    'notes{,.bak}',
  ])('accepts %s', (glob) => {
    expect(globError(glob)).toBeUndefined();
    expect(RepoGlob.safeParse(glob).success).toBe(true);
  });

  it.each([
    ['', 'must be 1 to'],
    ['x'.repeat(MAX_GLOB_LENGTH + 1), 'must be 1 to'],
    ['/etc/**', 'relative'],
    ['../x/**', 'inside the worktree'],
    ['src/../x', 'inside the worktree'],
    ['./src', 'inside the worktree'],
    ['src//x', 'empty segment'],
    ['src/', 'empty segment'],
    ['a**/b', 'whole segment'],
    ['**.ts', 'whole segment'],
    ['src/[ab].ts', 'U+005B'],
    ['!src/**', 'U+0021'],
    ['my file.ts', 'U+0020'],
    ['a\\b', 'U+005C'],
    ['x;y', 'U+003B'],
    ['x$y', 'U+0024'],
    ['x`y`', 'U+0060'],
    ['x|y', 'U+007C'],
    ['src/　x', 'U+3000'],
    ['src/é.ts', 'U+00E9'],
    ['src/{a,{b,c}}', 'nested'],
    ['{a/b,c}', 'cannot contain `/`'],
    ['{a}', 'two alternatives'],
    ['a}', 'unmatched `}`'],
    ['{a,b', 'unmatched `{`'],
    ['a,b', 'inside `{}`'],
    ['{a,b}{a,b}{a,b}{a,b}{a,b}{a,b}{a,b}', 'more than 64'],
  ])('refuses %j (%s)', (glob, reason) => {
    expect(globError(glob)).toContain(reason);
    expect(RepoGlob.safeParse(glob).success).toBe(false);
  });
});

describe('globsOverlap', () => {
  it.each([
    ['src/**', 'src/api/*.ts'],
    ['**', 'anything/at/all.txt'],
    ['src/*.ts', 'src/app.*'],
    ['src/*.{ts,tsx}', 'src/App.tsx'],
    ['SRC/**', 'src/index.ts'],
    ['src/*', 'src/.env'],
    ['a/**/b', 'a/b'],
    ['**/*.test.ts', 'packages/x/foo.test.ts'],
    ['a*', '*b'],
    ['src/?.ts', 'src/*.ts'],
    ['server/**', 'server'],
  ])('%s and %s overlap', (a, b) => {
    expect(globsOverlap(a, b)).toBe(true);
    expect(globsOverlap(b, a)).toBe(true);
  });

  it.each([
    ['src/**', 'test/**'],
    ['src/*.ts', 'src/*.css'],
    ['src/*.ts', 'src/a/b.ts'],
    ['client/**', 'server/**'],
    ['*.md', 'docs/*.md'],
    ['a/?', 'a/bc'],
    ['src/*.{ts,tsx}', 'src/*.css'],
    ['src/a*z', 'src/b*'],
  ])('%s and %s are disjoint', (a, b) => {
    expect(globsOverlap(a, b)).toBe(false);
    expect(globsOverlap(b, a)).toBe(false);
  });

  it('throws on a glob outside the grammar', () => {
    expect(() => globsOverlap('src/[ab]', 'src/**')).toThrow(/invalid glob/);
  });
});

describe('globMatches', () => {
  it.each([
    ['src/**', 'src/a/b.ts', true],
    ['src/*.ts', 'src/a.ts', true],
    ['src/*.ts', 'src/a/b.ts', false],
    ['src/*.{ts,tsx}', 'src/App.tsx', true],
    ['src/*.{ts,tsx}', 'src/App.css', false],
    ['.env', '.env', true],
    ['.*', '.env', true],
    ['src/**/.env', 'src/a/.env', true],
  ])('%s against %s is %s', (glob, path, expected) => {
    expect(globMatches(glob, path)).toBe(expected);
  });

  it('never lets a wildcard cover a dotfile or dot folder', () => {
    expect(globMatches('*', '.env')).toBe(false);
    expect(globMatches('?env', '.env')).toBe(false);
    expect(globMatches('src/**', 'src/.env')).toBe(false);
    expect(globMatches('**', '.git/config')).toBe(false);
    expect(globMatches('src/**', 'src/.git/hooks/pre-commit')).toBe(false);
  });

  it('compares letters exactly', () => {
    expect(globMatches('src/**', 'SRC/a.ts')).toBe(false);
  });

  it('never matches a path that is absolute or escapes', () => {
    for (const path of ['/src/a.ts', 'src/../x.ts', 'src//a.ts', './src/a.ts', '']) {
      expect(globMatches('**', path), path).toBe(false);
    }
  });
});

describe('matching and overlap agree', () => {
  const globs = ['src/**', 'src/*.ts', 'src/*.{ts,tsx}', '**/*.test.ts', 'src/a?.ts', '*', '**', 'docs/**', 'src/*/index.ts', '.*'];
  const paths = ['src/a.ts', 'src/ab.ts', 'src/x/index.ts', 'src/x/y.test.ts', 'a.test.ts', 'README.md', 'docs/a/b.md', '.env', 'src/App.tsx'];

  it('reports an overlap whenever one path matches both globs', () => {
    for (const a of globs) {
      for (const b of globs) {
        for (const p of paths) {
          if (globMatches(a, p) && globMatches(b, p)) expect(globsOverlap(a, b), `${a} / ${b} via ${p}`).toBe(true);
        }
      }
    }
  });
});
