/**
 * Rule 1: Phase 0 runs Claude on the owner's own login, and the daemon never
 * reads Claude's credential files or keychain entries. This records every
 * file the daemon (with the adapters and engine inlined, see vitest.config)
 * opens, reads or lists during a whole Claude session, against a home folder
 * holding Claude's credential files, and puts a stand-in `security` (the
 * macOS keychain tool) first on PATH. Claude itself may read its own login;
 * the stand-in claude here is a separate process, not recorded.
 */
import { describe, it, expect, vi, afterEach, beforeEach } from 'vitest';

const touched = vi.hoisted(() => [] as string[]);

vi.mock('node:fs', async (importOriginal) => {
  const real = await importOriginal<typeof import('node:fs')>();
  const record =
    <F extends (...args: never[]) => unknown>(fn: F) =>
    (...args: Parameters<F>) => {
      const target = args[0] as unknown;
      if (typeof target === 'string' || target instanceof URL || Buffer.isBuffer(target)) touched.push(String(target));
      return fn(...args);
    };
  const wrapped = {
    ...real,
    open: record(real.open),
    openSync: record(real.openSync),
    readFile: record(real.readFile),
    readFileSync: record(real.readFileSync),
    createReadStream: record(real.createReadStream),
    readdir: record(real.readdir),
    readdirSync: record(real.readdirSync),
    copyFile: record(real.copyFile),
    copyFileSync: record(real.copyFileSync),
    watch: record(real.watch),
    mkdirSync: record(real.mkdirSync),
  };
  return { ...wrapped, default: wrapped };
});
vi.mock('node:fs/promises', async (importOriginal) => {
  const real = await importOriginal<typeof import('node:fs/promises')>();
  const record =
    <F extends (...args: never[]) => unknown>(fn: F) =>
    (...args: Parameters<F>) => {
      touched.push(String(args[0] as unknown));
      return fn(...args);
    };
  const wrapped = { ...real, open: record(real.open), readFile: record(real.readFile), readdir: record(real.readdir), copyFile: record(real.copyFile) };
  return { ...wrapped, default: wrapped };
});

const fs = await import('node:fs');
const path = await import('node:path');
const { claudeRoom, runCleanup } = await import('./claude-harness.js');
const { tempDir } = await import('./fixtures.js');

let home: string;
let shim: string;
const saved = { HOME: process.env.HOME, PATH: process.env.PATH };

beforeEach(() => {
  home = tempDir('ar-home-');
  fs.mkdirSync(path.join(home, '.claude'), { recursive: true });
  fs.writeFileSync(path.join(home, '.claude', '.credentials.json'), '{"claudeAiOauth":{"accessToken":"planted"}}');
  fs.writeFileSync(path.join(home, '.claude.json'), '{"oauthAccount":{"planted":true}}');
  fs.writeFileSync(path.join(home, '.claude', 'settings.json'), '{"disableAllHooks":true}');
  shim = tempDir('ar-shim-');
  fs.writeFileSync(path.join(shim, 'security'), `#!/bin/sh\necho "$@" >> '${path.join(shim, 'called')}'\n`, { mode: 0o755 });
  process.env.HOME = home;
  process.env.PATH = `${shim}:${saved.PATH}`;
  touched.length = 0;
});
afterEach(async () => {
  await runCleanup();
  process.env.HOME = saved.HOME;
  process.env.PATH = saved.PATH;
});

describe('Claude credentials', () => {
  it('are never opened, read or listed by the daemon, and the keychain tool is never run', async () => {
    const { daemon, worktree, turn, agent } = await claudeRoom({ env: { ...process.env } });
    await turn(`DO ${JSON.stringify({ tool: 'Write', input: { file_path: path.join(worktree, 'src', 'a.ts'), content: 'x' } })}`);
    await turn(`DO ${JSON.stringify({ tool: 'Bash', input: { command: 'ls' } })}`);
    await agent.stop();

    const claudeFiles = touched.filter((p) => {
      const rel = path.relative(home, p);
      return !rel.startsWith('..') && (rel === '.claude.json' || rel === '.claude' || rel.startsWith(`.claude${path.sep}`));
    });
    expect(claudeFiles).toEqual([]);
    expect(fs.existsSync(path.join(shim, 'called'))).toBe(false);
    // The recording works, inside the adapters package too: the daemon read its
    // rules file, and the hook server made its run folder.
    expect(touched.some((p) => p.includes('default-rules.yaml'))).toBe(true);
    expect(touched).toContain(path.join(daemon.dataDir, 'run'));
  });
});
