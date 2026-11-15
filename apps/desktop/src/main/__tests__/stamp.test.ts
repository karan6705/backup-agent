/**
 * The app refuses to run with a staged daemon from another build, and the
 * stamp names uncommitted code too.
 */
import { execFileSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { describe, expect, it } from 'vitest';
// @ts-expect-error: a plain .mjs script.
import { buildStamp } from '../../../scripts/build-stamp.mjs';
import { rebuildPage, stagedMismatch } from '../stamp';

const temp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'ar-stamp-'));

describe('staged daemon check', () => {
  it('runs only when the staged daemon has the same stamp', () => {
    const dir = temp();
    expect(stagedMismatch(dir, 'abc')).toMatch(/not been built/);
    fs.writeFileSync(path.join(dir, 'STAGED.json'), JSON.stringify({ electron: '45.1.0', arch: 'arm64' }));
    expect(stagedMismatch(dir, 'abc')).toMatch(/older version of the build script/);
    fs.writeFileSync(path.join(dir, 'STAGED.json'), JSON.stringify({ stamp: 'def' }));
    expect(stagedMismatch(dir, 'abc')).toBe('The window was built from abc but the background service from def.');
    fs.writeFileSync(path.join(dir, 'STAGED.json'), JSON.stringify({ stamp: 'abc' }));
    expect(stagedMismatch(dir, 'abc')).toBeUndefined();
  });

  it('the rebuild page is static: no script, the command shown, text escaped', () => {
    const html = decodeURIComponent(rebuildPage('<b>x</b>').replace(/^data:text\/html;charset=utf-8,/, ''));
    expect(html).not.toMatch(/<script/i);
    expect(html).toContain("default-src 'none'");
    expect(html).toContain('pnpm --filter @agent-rooms/desktop app');
    expect(html).toContain('&#60;b&#62;x&#60;/b&#62;');
  });
});

describe('build stamp', () => {
  it('is the commit when clean, and changes with uncommitted and untracked changes', () => {
    const repo = temp();
    const git = (...args: string[]) => execFileSync('git', args, { cwd: repo, encoding: 'utf8' });
    git('init', '-q', '-b', 'main');
    fs.writeFileSync(path.join(repo, 'a.txt'), 'one\n');
    git('add', '-A');
    git('-c', 'user.name=t', '-c', 'user.email=t@t.invalid', 'commit', '-q', '-m', 'start');
    const commit = git('rev-parse', '--short=12', 'HEAD').trim();
    const env = process.env.AR_BUILD_STAMP;
    delete process.env.AR_BUILD_STAMP;
    try {
      expect(buildStamp(repo)).toBe(commit);
      fs.writeFileSync(path.join(repo, 'a.txt'), 'two\n');
      const edited = buildStamp(repo) as string;
      expect(edited).toMatch(new RegExp(`^${commit}\\+[0-9a-f]{8}$`));
      fs.writeFileSync(path.join(repo, 'b.txt'), 'new\n');
      const untracked = buildStamp(repo) as string;
      expect(untracked).not.toBe(edited);
      fs.writeFileSync(path.join(repo, 'b.txt'), 'newer\n');
      expect(buildStamp(repo)).not.toBe(untracked);
    } finally {
      if (env !== undefined) process.env.AR_BUILD_STAMP = env;
    }
  });
});
