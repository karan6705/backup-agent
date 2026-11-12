/**
 * The installer with the real npm, the real Seatbelt profile and the real
 * registry (network, no model turns, no plan quota). macOS only.
 */
import { afterEach, describe, expect, it } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { seatbeltAvailable } from '@agent-rooms/adapters';
import { startEgressProxy } from '../installs/egress-proxy.js';
import { NPM_REGISTRY_HOST, readLock, sandboxedNpm, type NpmRun } from '../installs/npm.js';
import { tempDir } from './fixtures.js';

const done: Array<() => unknown> = [];
afterEach(async () => {
  for (const d of done.splice(0)) await d();
});

async function setup() {
  const base = fs.realpathSync(tempDir('ar-npm-live-'));
  const wt = path.join(base, 'worktrees', 'room', 'claude', 't1');
  const other = path.join(base, 'worktrees', 'room', 'codex', 't2');
  const data = path.join(base, 'data');
  for (const d of [wt, other, data, path.join(base, 'tmp')]) fs.mkdirSync(d, { recursive: true });
  fs.writeFileSync(path.join(wt, 'package.json'), '{"name":"live","private":true}\n');
  fs.writeFileSync(path.join(other, 'secret.txt'), 'other agent');
  const proxy = await startEgressProxy([NPM_REGISTRY_HOST]);
  done.push(() => proxy.close());
  const run = (over: Partial<NpmRun>): NpmRun => ({
    args: [],
    cwd: wt,
    home: path.join(data, 'installer'),
    tempDir: path.join(base, 'tmp'),
    protectedPaths: [data, path.join(base, 'worktrees')],
    proxyPort: proxy.port,
    scripts: false,
    ...over,
  });
  return { base, wt, other, data, proxy, run, npm: sandboxedNpm() };
}

describe.skipIf(!seatbeltAvailable())('the installer with the real npm (network to the registry only)', () => {
  it('resolves and installs left-pad through the proxy, sandboxed, with an isolated config and cache', async () => {
    const s = await setup();
    const resolved = await s.npm(s.run({ args: ['install', 'left-pad@1.3.0', '--package-lock-only', '--save-exact'] }));
    expect(resolved.code, resolved.output).toBe(0);
    expect(readLock(fs.readFileSync(path.join(s.wt, 'package-lock.json'), 'utf8'), 'left-pad')).toMatchObject({ version: '1.3.0', withScripts: [], offRegistry: [] });
    const ci = await s.npm(s.run({ args: ['ci'] }));
    expect(ci.code, ci.output).toBe(0);
    expect(JSON.parse(fs.readFileSync(path.join(s.wt, 'node_modules', 'left-pad', 'package.json'), 'utf8')).version).toBe('1.3.0');
    // npm's cache is the installer's own, inside the data folder; nothing in the owner's ~/.npm came from this.
    expect(fs.readdirSync(path.join(s.data, 'installer', 'cache')).length).toBeGreaterThan(0);
    expect(s.proxy.refused).toEqual([]);
  });

  it('cannot reach anything but the registry: a tarball URL elsewhere is refused by the proxy', async () => {
    const s = await setup();
    const r = await s.npm(s.run({ args: ['install', 'https://example.com/x.tgz', '--package-lock-only'] }));
    expect(r.code).not.toBe(0);
    expect(s.proxy.refused).toContain('example.com:443');
  });

  it('runs a package script only when scripts are on, and even then cannot read another worktree or write outside its own', async () => {
    const s = await setup();
    // A local package whose install script tries to read the other worktree and write to the owner's home.
    const pkg = path.join(s.wt, 'probe');
    fs.mkdirSync(pkg);
    const marker = path.join(os.homedir(), `.ar-installer-escape-${process.pid}`);
    fs.writeFileSync(
      path.join(pkg, 'package.json'),
      JSON.stringify({
        name: 'probe',
        version: '1.0.0',
        scripts: {
          install: `node -e "const fs=require('fs');let r='';try{fs.readFileSync('${path.join(s.other, 'secret.txt')}');r+='read-other '}catch{r+='no-read-other '}try{fs.writeFileSync('${marker}','x');r+='wrote-home'}catch{r+='no-write-home'}fs.writeFileSync('ran.txt',r)"`,
        },
      }),
    );
    fs.writeFileSync(path.join(s.wt, 'package.json'), JSON.stringify({ name: 'live', private: true, dependencies: { probe: 'file:probe' } }));
    done.push(() => fs.rmSync(marker, { force: true }));
    expect((await s.npm(s.run({ args: ['install', '--package-lock-only'] }))).code).toBe(0);
    expect((await s.npm(s.run({ args: ['ci'] }))).code).toBe(0);
    expect(fs.existsSync(path.join(s.wt, 'node_modules', 'probe', 'ran.txt'))).toBe(false);
    const on = await s.npm(s.run({ args: ['ci'], scripts: true }));
    expect(on.code, on.output).toBe(0);
    expect(fs.readFileSync(path.join(s.wt, 'node_modules', 'probe', 'ran.txt'), 'utf8')).toBe('no-read-other no-write-home');
    expect(fs.existsSync(marker)).toBe(false);
  });
});
