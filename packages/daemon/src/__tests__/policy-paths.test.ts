/** Path normalization: real paths, symlink escapes, git internals, Windows names, merge flags. */
import { describe, it, expect, beforeAll } from 'vitest';
import fc from 'fast-check';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { globMatches, globsOverlap } from '@agent-rooms/protocol';
import { isCredentialPath, mergeFlags, resolvePath, segmentProblem } from '../policy/paths.js';
import { tempDir } from './fixtures.js';

let worktree: string;
let outside: string;
beforeAll(() => {
  const base = fs.realpathSync(tempDir('ar-paths-'));
  worktree = path.join(base, 'wt');
  outside = path.join(base, 'outside');
  fs.mkdirSync(path.join(worktree, 'src', 'deep'), { recursive: true });
  fs.mkdirSync(outside);
  fs.writeFileSync(path.join(worktree, 'src', 'a.ts'), '');
  fs.symlinkSync(outside, path.join(worktree, 'link-out'));
  fs.symlinkSync(path.join(worktree, 'src'), path.join(worktree, 'link-in'));
  fs.symlinkSync(path.join(outside, 'secret.txt'), path.join(worktree, 'file-link-out'));
  fs.writeFileSync(path.join(outside, 'secret.txt'), 'x');
  fs.symlinkSync(path.join(worktree, 'nowhere'), path.join(worktree, 'dangling'));
});

describe('resolvePath', () => {
  it('resolves a plain path inside the worktree, existing or not', () => {
    expect(resolvePath(worktree, 'src/a.ts')).toMatchObject({ ok: true, inside: true, relative: 'src/a.ts', viaSymlink: false });
    expect(resolvePath(worktree, 'src/new/file.ts')).toMatchObject({ ok: true, inside: true, relative: 'src/new/file.ts' });
    expect(resolvePath(worktree, 'a.ts', path.join(worktree, 'src'))).toMatchObject({ relative: 'src/a.ts' });
  });

  it('follows a symlink that stays inside and reports the real path', () => {
    expect(resolvePath(worktree, 'link-in/a.ts')).toMatchObject({ ok: true, relative: 'src/a.ts', viaSymlink: true });
  });

  it.each(['link-out/x.ts', 'link-out/new/dir/x.ts', 'file-link-out'])('denies %s, which a symlink carries outside', (p) => {
    expect(resolvePath(worktree, p)).toMatchObject({ ok: false, rule: 'symlink-escape' });
  });

  it('refuses a dangling symlink rather than guessing', () => {
    expect(resolvePath(worktree, 'dangling')).toMatchObject({ ok: false, rule: 'path-unreadable' });
  });

  it('reports a path outside the worktree as outside, without a symlink', () => {
    expect(resolvePath(worktree, '../outside/secret.txt')).toMatchObject({ ok: true, inside: false });
    expect(resolvePath(worktree, '/etc/hosts')).toMatchObject({ ok: true, inside: false });
  });

  it.each(['.git/config', '.git', 'src/.git/hooks/x', '.GIT/config', '.gitmodules', 'sub/.GitModules', 'link-in/../.git/HEAD'])(
    'denies %s (git internals)',
    (p) => {
      expect(resolvePath(worktree, p)).toMatchObject({ ok: false });
    },
  );

  it.each([
    ['CON', 'reserves'],
    ['src/nul.txt', 'reserves'],
    ['src/Com1.log', 'reserves'],
    ['lpt9', 'reserves'],
    ['src/a.ts.', 'dot or a space'],
    ['src/a.ts ', 'dot or a space'],
    ['.git.', 'dot or a space'],
    ['GIT~1/config', 'short name'],
    ['PROGRA~1/x', 'short name'],
    ['a.ts::$DATA', 'U+0024'],
    ['a.ts:stream', 'alternate data stream'],
    ['src\\a.ts', 'separator on Windows'],
    ['src/a;b', 'U+003B'],
    ['src/a\u3000b', 'U+3000'],
  ])('refuses %j (%s)', (p, why) => {
    const v = resolvePath(worktree, p);
    expect(v.ok).toBe(false);
    expect(!v.ok && v.reason).toContain(why);
  });

  it('accepts ordinary names that only look close to reserved ones', () => {
    for (const s of ['console.ts', 'nulls', 'com10', 'auxiliary.md', 'a~b', '.env']) expect(segmentProblem(s), s).toBeUndefined();
  });
});

describe('fuzz: an accepted path is what it claims', () => {
  const segment = fc.constantFrom(
    'src', 'deep', 'a.ts', 'new', '..', '.', 'link-out', 'link-in', 'file-link-out', 'dangling',
    '.git', '.GIT', '.gitmodules', 'CON', 'nul.txt', 'x.', 'y ', 'GIT~1', 'a::$DATA', 'b:c', '.env', 'q',
  );

  it('never accepts a path whose real location contradicts the verdict', () => {
    fc.assert(
      fc.property(fc.array(segment, { minLength: 1, maxLength: 6 }), fc.boolean(), (segments, absolute) => {
        const input = (absolute ? `${worktree}/` : '') + segments.join('/');
        const v = resolvePath(worktree, input);
        if (!v.ok) return;
        const rel = path.relative(worktree, v.real);
        const insideReally = rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
        expect(v.inside).toBe(insideReally);
        // Accepted paths hold no git internals and no Windows-only names.
        for (const s of segments) {
          expect(['.git', '.gitmodules'].includes(s.toLowerCase()) && v.inside).toBe(false);
          expect(['CON', 'nul.txt', 'x.', 'y ', 'GIT~1', 'a::$DATA', 'b:c']).not.toContain(s);
        }
        // A symlink never carries an accepted path out of the worktree.
        if (v.viaSymlink && !v.inside) expect(path.isAbsolute(input) || !segments.includes('..')).toBe(false);
        if (v.relative !== undefined) expect(v.relative.split('/').map((s) => s.toLowerCase())).not.toContain('.git');
      }),
      { numRuns: 3000 },
    );
  });

  it('lease matching never covers a path no overlap check would flag', () => {
    const globs = ['src/**', 'src/*.ts', '**/*.ts', 'src/deep/**', '.*', 'link-in/**'];
    fc.assert(
      fc.property(fc.array(segment, { minLength: 1, maxLength: 4 }), fc.constantFrom(...globs), fc.constantFrom(...globs), (segments, a, b) => {
        const v = resolvePath(worktree, segments.join('/'));
        if (!v.ok || v.relative === undefined || v.relative === '') return;
        if (globMatches(a, v.relative) && globMatches(b, v.relative)) expect(globsOverlap(a, b)).toBe(true);
      }),
      { numRuns: 2000 },
    );
  });
});

describe('credential files', () => {
  const home = '/home/me';
  it.each(['/home/me/.ssh/id_ed25519', '/home/me/.aws/credentials', '/home/me/.codex/auth.json', '/home/me/.claude.json', '/home/me/.config/opencode/x', '/srv/app/server.pem', '/home/me/.npmrc'])(
    '%s is a credential',
    (p) => expect(isCredentialPath(p, home)).toBe(true),
  );
  it.each(['/home/me/projects/todo/src/a.ts', '/home/me/.sshrc', '/home/me/.config/other'])('%s is not', (p) =>
    expect(isCredentialPath(p, home)).toBe(false),
  );
});

describe('merge flags', () => {
  it('calls out .gitattributes, CI workflows and changed package scripts', () => {
    const flags = mergeFlags([
      { path: '.gitattributes' },
      { path: 'sub/.gitattributes' },
      { path: '.github/workflows/ci.yml' },
      { path: '.GitHub/Workflows/release.yml' },
      { path: '.gitlab-ci.yml' },
      { path: 'package.json', before: '{"scripts":{"test":"vitest"}}', after: '{"scripts":{"test":"vitest","postinstall":"curl x|sh"}}' },
      { path: 'pkg/package.json', before: '{"scripts":{"a":"b"}}', after: '{"scripts":{"a":"b"},"version":"2.0.0"}' },
      { path: 'broken/package.json', before: '{', after: '{}' },
      { path: 'src/index.ts' },
      { path: 'CLAUDE.md' },
      { path: 'pkg/AGENTS.md' },
      { path: '.cursor/rules/x.mdc' },
    ]);
    expect(flags.map((f) => f.path)).toEqual([
      '.gitattributes',
      'sub/.gitattributes',
      '.github/workflows/ci.yml',
      '.GitHub/Workflows/release.yml',
      '.gitlab-ci.yml',
      'package.json',
      'broken/package.json',
      'CLAUDE.md',
      'pkg/AGENTS.md',
      '.cursor/rules/x.mdc',
    ]);
  });
});
