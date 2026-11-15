/**
 * The real check runner (M8): acceptance check commands run under our
 * Seatbelt profile with no network beyond this machine, writes only to the
 * worktree and the check's temp folder, protected folders unreadable, a
 * clean environment, and a time limit that kills the whole process group.
 * macOS only (elsewhere nothing runs: the check is reported as not run).
 */
import { afterEach, describe, expect, it } from 'vitest';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { seatbeltAvailable } from '@agent-rooms/adapters';
import { resolveCheckCommand, sandboxedCheck, type CheckRun } from '../coordinator/check-sandbox.js';
import { tempDir } from './fixtures.js';

const planted: string[] = [];
afterEach(() => {
  for (const k of planted.splice(0)) delete process.env[k];
});

function worktree(files: Record<string, string>): { cwd: string; temp: string; secretDir: string; outside: string } {
  const root = fs.realpathSync(tempDir('ar-check-'));
  const cwd = path.join(root, 'wt');
  const temp = path.join(root, 'tmp');
  const secretDir = path.join(root, 'data');
  for (const d of [cwd, temp, secretDir]) fs.mkdirSync(d, { recursive: true, mode: 0o700 });
  fs.writeFileSync(path.join(secretDir, 'secret.txt'), 'top secret\n');
  for (const [rel, text] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(cwd, rel)), { recursive: true });
    fs.writeFileSync(path.join(cwd, rel), text);
  }
  return { cwd, temp, secretDir, outside: path.join(root, 'outside.txt') };
}

const run = (w: ReturnType<typeof worktree>, cmd: string, args: string[], extra: Partial<CheckRun> = {}) =>
  sandboxedCheck()({ cmd, args, cwd: w.cwd, timeoutMs: 60_000, tempDir: w.temp, protectedPaths: [w.secretDir], ...extra });

describe.runIf(seatbeltAvailable())('the sandboxed check runner', () => {
  it('runs npm test offline with node:test and reports success and failure', async () => {
    const pkg = JSON.stringify({ name: 'x', type: 'module', scripts: { test: 'node --test' } });
    const ok = worktree({ 'package.json': pkg, 'test/a.test.js': "import test from 'node:test';\ntest('a', () => {});\n" });
    const pass = await run(ok, 'npm', ['test']);
    expect(pass).toMatchObject({ code: 0, timedOut: false });
    expect(pass.notRun).toBeUndefined();
    const bad = worktree({ 'package.json': pkg, 'test/a.test.js': "import test from 'node:test';\ntest('a', () => { throw new Error('no'); });\n" });
    expect((await run(bad, 'npm', ['test'])).code).not.toBe(0);
  }, 60_000);

  it('allows no network beyond this machine, but a local server works', async () => {
    const w = worktree({
      'net.mjs': `import http from 'node:http';
const srv = http.createServer((q, r) => r.end('ok')).listen(0, '127.0.0.1', async () => {
  const local = await fetch('http://127.0.0.1:' + srv.address().port).then((r) => r.text()).catch((e) => 'ERR');
  const pub = await fetch('https://example.com').then(() => 'REACHED').catch(() => 'blocked');
  const ip = await fetch('http://1.1.1.1').then(() => 'REACHED').catch(() => 'blocked');
  console.log(JSON.stringify({ local, pub, ip }));
  srv.close();
});
`,
    });
    const r = await run(w, 'node', ['net.mjs']);
    expect(r.code).toBe(0);
    expect(JSON.parse(r.output.trim().split('\n').at(-1)!)).toEqual({ local: 'ok', pub: 'blocked', ip: 'blocked' });
  }, 30_000);

  it('cannot read protected folders or write outside the worktree and its temp folder; inherits no keys', async () => {
    process.env.OPENAI_API_KEY = 'sk-test-planted';
    planted.push('OPENAI_API_KEY');
    const w = worktree({});
    fs.writeFileSync(
      path.join(w.cwd, 'probe.mjs'),
      `import fs from 'node:fs';
const tryIt = (f) => { try { return f(); } catch (e) { return 'ERR ' + e.code; } };
console.log(JSON.stringify({
  secret: tryIt(() => fs.readFileSync(${JSON.stringify(path.join(w.secretDir, 'secret.txt'))}, 'utf8')),
  outside: tryIt(() => (fs.writeFileSync(${JSON.stringify(w.outside)}, 'x'), 'WROTE')),
  inside: tryIt(() => (fs.writeFileSync('made.txt', 'x'), 'wrote')),
  key: process.env.OPENAI_API_KEY ?? 'none',
  home: process.env.HOME,
}));
`,
    );
    const r = await run(w, 'node', ['probe.mjs']);
    const out = JSON.parse(r.output.trim().split('\n').at(-1)!);
    expect(out).toEqual({ secret: 'ERR EPERM', outside: 'ERR EPERM', inside: 'wrote', key: 'none', home: path.join(w.temp, 'home') });
    expect(fs.existsSync(w.outside)).toBe(false);
  }, 30_000);

  it('kills the whole process group at the time limit', async () => {
    const w = worktree({
      'slow.mjs': `import { spawn } from 'node:child_process';
import fs from 'node:fs';
const child = spawn(process.execPath, ['-e', 'setTimeout(() => require("fs").writeFileSync("late.txt", "x"), 3000)'], { stdio: 'ignore' });
fs.writeFileSync('child.pid', String(child.pid));
setTimeout(() => {}, 60000);
`,
    });
    const r = await run(w, 'node', ['slow.mjs'], { timeoutMs: 1_000 });
    expect(r.timedOut).toBe(true);
    expect(r.code).toBeUndefined();
    const pid = Number(fs.readFileSync(path.join(w.cwd, 'child.pid'), 'utf8'));
    await new Promise((res) => setTimeout(res, 3_500));
    expect(fs.existsSync(path.join(w.cwd, 'late.txt'))).toBe(false);
    expect(() => process.kill(pid, 0)).toThrow();
  }, 30_000);
});

describe('check commands', () => {
  it('resolve npm and node to this Node, and refuse a path outside the worktree', () => {
    const [node, cli, ...rest] = resolveCheckCommand('npm', ['test'], '/tmp/wt');
    expect(path.basename(cli!)).toBe('npm-cli.js');
    expect(fs.existsSync(node!)).toBe(true);
    expect(rest).toEqual(['test']);
    expect(resolveCheckCommand('./scripts/check.sh', [], '/tmp/wt')).toEqual(['/tmp/wt/scripts/check.sh']);
    expect(() => resolveCheckCommand('../evil.sh', [], '/tmp/wt')).toThrow(/outside the worktree/);
    expect(() => resolveCheckCommand('/bin/sh', [], '/tmp/wt')).toThrow(/outside the worktree/);
    expect(() => resolveCheckCommand('no-such-tool-xyz', [], '/tmp/wt')).toThrow(/is not installed/);
  });
});
