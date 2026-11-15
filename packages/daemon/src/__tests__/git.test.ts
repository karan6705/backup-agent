/** Rule 7 at the git boundary. */
import { describe, it, expect, vi, afterEach } from 'vitest';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';
import * as os from 'node:os';

const execFile = vi.hoisted(() => vi.fn());
vi.mock('node:child_process', async (importOriginal) => ({
  ...(await importOriginal<typeof import('node:child_process')>()),
  execFile,
}));

const { createGit, gitSubcommand } = await import('../worktrees/git.js');

afterEach(() => {
  execFile.mockReset();
  for (const key of PLANTED) delete process.env[key];
});

const PLANTED = ['GIT_DIR', 'GIT_CONFIG_PARAMETERS', 'GIT_EXEC_PATH', 'OPENAI_API_KEY', 'ANTHROPIC_API_KEY', 'XAI_API_KEY', 'CODEX_API_KEY'];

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

  it('passes an argument array with no shell, hooks off, and a clean environment', async () => {
    // Placeholders, not keys: only their absence from the child's environment matters.
    for (const key of PLANTED) process.env[key] = `planted-${key.toLowerCase()}`;
    execFile.mockImplementation((_bin, _args, _opts, cb) => cb(null, 'ok\n', ''));
    await expect(createGit()(['status', '--porcelain'], { cwd: '/repo' })).resolves.toEqual({ code: 0, stdout: 'ok\n', stderr: '' });

    const [bin, args, opts] = execFile.mock.calls[0]!;
    expect(bin).toBe('git');
    expect(args).toEqual(expect.arrayContaining(['status', '--porcelain']));
    expect(args.slice(0, 4)).toEqual(['-c', expect.stringMatching(/^core\.hooksPath=/), '-c', 'core.fsmonitor=false']);
    expect(opts).toMatchObject({ cwd: '/repo', shell: false });
    for (const key of PLANTED) expect(opts.env[key], key).toBeUndefined();
    expect(JSON.stringify(opts.env)).not.toContain('planted-');
    expect(opts.env.GIT_CONFIG_NOSYSTEM).toBe('1');
    expect(opts.env.GIT_TERMINAL_PROMPT).toBe('0');
    expect(opts.env.PATH).toBe(process.env.PATH);
    expect(Object.keys(opts.env).filter((k) => k.startsWith('GIT_')).sort()).toEqual(['GIT_CONFIG_NOSYSTEM', 'GIT_TERMINAL_PROMPT']);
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

describe('no push (Stage A)', () => {
  it('refuses push and send-pack before git runs, after -c pairs too', async () => {
    const git = createGit();
    for (const args of [['push'], ['push', 'origin', 'main'], ['-c', 'a.b=c', 'push'], ['send-pack', '.'], ['--no-optional-locks', 'push'], ['--exec-path=/tmp', 'push']]) {
      await expect(git(args, { cwd: os.tmpdir() })).rejects.toThrow(/never pushes/);
    }
    expect(execFile).not.toHaveBeenCalled();
  });

  it('names the subcommand after -c pairs and allowed global flags', () => {
    expect(gitSubcommand(['-c', 'x=y', '-c', 'z=w', 'commit'])).toBe('commit');
    expect(gitSubcommand(['--no-optional-locks', 'status'])).toBe('status');
    expect(gitSubcommand([])).toBeUndefined();
  });

  it('no daemon source asks git to push', () => {
    const src = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
    const offenders: string[] = [];
    const walk = (dir: string) => {
      for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        const p = path.join(dir, entry.name);
        if (entry.isDirectory()) {
          if (entry.name !== '__tests__') walk(p);
        } else if (p.endsWith('.ts') && !p.endsWith(path.join('worktrees', 'git.ts')) && /\[\s*(?:'-c',[^\]]*)?'push'/.test(fs.readFileSync(p, 'utf8'))) offenders.push(path.relative(src, p));
      }
    };
    walk(src);
    expect(offenders).toEqual([]);
  });
});

describe('process launches in the daemon', () => {
  it('happen only in worktrees/git.ts, the login home backup exclusion, the vendor sign-in, the package installer and the check sandbox', () => {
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
    // agents/codex-home.ts runs only /usr/bin/tmutil isexcluded and addexclusion <home>: a fixed binary, an argument array, no shell.
    // cli/agent-login.ts runs only the checked vendor binary's own sign-in (`grok login`, `gemini`), argument arrays, shell: false.
    // chat/start.ts runs only the resolved claude binary's own `auth status --json` (reads only loggedIn), an argument array, no shell.
    // installs/npm.ts runs only sandbox-exec with the daemon's profile, then node and npm's own entry point, argument arrays, shell: false.
    // coordinator/check-sandbox.ts runs only sandbox-exec with the no-network check profile, then the approved check command, argument arrays, shell: false.
    expect(offenders.sort()).toEqual([
      path.join('agents', 'codex-home.ts'),
      path.join('chat', 'start.ts'),
      path.join('cli', 'agent-login.ts'),
      path.join('coordinator', 'check-sandbox.ts'),
      path.join('installs', 'npm.ts'),
      path.join('worktrees', 'git.ts'),
    ]);
    const check = fs.readFileSync(path.join(src, 'coordinator', 'check-sandbox.ts'), 'utf8');
    expect(check.match(/\bspawn\(/g)).toHaveLength(1);
    expect(check).toContain("spawn(SANDBOX_EXEC, ['-f', profile, ...argv], {");
    expect(check).toContain('shell: false');
    expect(check).toContain('onlyLoopback: true');
    const chat = fs.readFileSync(path.join(src, 'chat', 'start.ts'), 'utf8');
    expect(chat.match(/run\(/g)).toHaveLength(1);
    expect(chat).toContain("run(bin, ['auth', 'status', '--json'],");
    const npm = fs.readFileSync(path.join(src, 'installs', 'npm.ts'), 'utf8');
    expect(npm.match(/execFile\(/g)).toHaveLength(1);
    expect(npm).toContain("SANDBOX_EXEC,\n        ['-f', profile, cli.node, cli.cli, ...run.args, ...npmFlags(run)],");
    expect(npm).toContain('shell: false');
    const login = fs.readFileSync(path.join(src, 'cli', 'agent-login.ts'), 'utf8');
    expect(login.match(/\bspawn\(/g)).toHaveLength(1);
    expect(login).toContain('spawn(bin, args, { cwd: home, env, stdio: deps.stdio ?? \'inherit\', shell: false })');
    const home = fs.readFileSync(path.join(src, 'agents', 'codex-home.ts'), 'utf8');
    expect(home.match(/execFile\(/g)).toHaveLength(1);
    expect(home.match(/\brun\([^)]*\)/g)?.filter((c) => !c.startsWith('run(bin')).sort()).toEqual([
      "run(tmutil, ['addexclusion', home], ADD_EXCLUSION_TIMEOUT_MS)",
      "run(tmutil, ['isexcluded', folder], 10_000)",
    ]);
    expect(home).toContain('shell: false');
  });
});
