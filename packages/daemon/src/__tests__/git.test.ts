/** Rule 7 at the git boundary. */
import { describe, it, expect, vi, afterEach } from 'vitest';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';

const execFile = vi.hoisted(() => vi.fn());
vi.mock('node:child_process', async (importOriginal) => ({
  ...(await importOriginal<typeof import('node:child_process')>()),
  execFile,
}));

const { createGit } = await import('../worktrees/git.js');

afterEach(() => {
  execFile.mockReset();
  delete process.env.GIT_DIR;
});

describe('createGit', () => {
  it.each([
    ['`;`', 'x;id'],
    ['`|`', 'x|sh'],
    ['`$`', '$(id)'],
    ['a backtick', '`id`'],
    ['a newline', 'x\ny'],
    ['U+3000', 'x　y'],
    ['NUL', 'x\u0000y'],
  ])('refuses an argument with %s before spawning', async (_what, arg) => {
    await expect(createGit()(['branch', '-D', '--', arg], { cwd: '/' })).rejects.toThrow(/refused character/);
    expect(execFile).not.toHaveBeenCalled();
  });

  it('passes an argument array with no shell, hooks off, and no inherited GIT_ variables', async () => {
    process.env.GIT_DIR = '/somewhere/else/.git';
    execFile.mockImplementation((_bin, _args, _opts, cb) => cb(null, 'ok\n', ''));
    await expect(createGit()(['status', '--porcelain'], { cwd: '/repo' })).resolves.toEqual({ code: 0, stdout: 'ok\n', stderr: '' });

    const [bin, args, opts] = execFile.mock.calls[0]!;
    expect(bin).toBe('git');
    expect(args).toEqual(expect.arrayContaining(['status', '--porcelain']));
    expect(args.slice(0, 4)).toEqual(['-c', expect.stringMatching(/^core\.hooksPath=/), '-c', 'core.fsmonitor=false']);
    expect(opts).toMatchObject({ cwd: '/repo', shell: false });
    expect(opts.env.GIT_DIR).toBeUndefined();
    expect(opts.env.GIT_TERMINAL_PROMPT).toBe('0');
  });

  it('resolves with a non-zero exit and rejects when git cannot run', async () => {
    execFile.mockImplementationOnce((_b, _a, _o, cb) => cb(Object.assign(new Error('exit 1'), { code: 1 }), '', 'nope'));
    await expect(createGit()(['show-ref'], { cwd: '/' })).resolves.toMatchObject({ code: 1, stderr: 'nope' });
    execFile.mockImplementationOnce((_b, _a, _o, cb) => cb(Object.assign(new Error('spawn git ENOENT'), { code: 'ENOENT' }), '', ''));
    await expect(createGit()(['show-ref'], { cwd: '/' })).rejects.toThrow(/ENOENT/);
    execFile.mockImplementationOnce((_b, _a, _o, cb) => cb(Object.assign(new Error('timed out'), { code: null, killed: true }), '', ''));
    await expect(createGit()(['show-ref'], { cwd: '/' })).rejects.toThrow(/timed out/);
  });
});

describe('process launches in the daemon', () => {
  it('happen only in worktrees/git.ts', () => {
    const src = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
    const offenders: string[] = [];
    const walk = (dir: string) => {
      for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        const p = path.join(dir, entry.name);
        if (entry.isDirectory()) {
          if (entry.name !== '__tests__') walk(p);
        } else if (p.endsWith('.ts') && /from ['"](node:)?child_process['"]/.test(fs.readFileSync(p, 'utf8'))) {
          offenders.push(path.relative(src, p));
        }
      }
    };
    walk(src);
    expect(offenders).toEqual([path.join('worktrees', 'git.ts')]);
  });
});
