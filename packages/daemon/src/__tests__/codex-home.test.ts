import { describe, it, expect } from 'vitest';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { secureCodexHome } from '../agents/codex-home.js';
import { fakeTmutil } from './claude-harness.js';
import { tempDir } from './fixtures.js';

describe('the persistent codex home', () => {
  it('is created owner-only and excluded from Time Machine backups', async () => {
    const tm = fakeTmutil();
    const home = path.join(tempDir('ar-ch-'), 'codex-home');
    await secureCodexHome(home, { tmutil: tm.bin, platform: 'darwin' });
    expect(fs.statSync(home).mode & 0o777).toBe(0o700);
    expect(tm.calls()).toEqual([`isexcluded ${home}`, `addexclusion ${home}`, `isexcluded ${home}`]);
  });

  it('skips the slow addexclusion when the folder is already excluded', async () => {
    const tm = fakeTmutil();
    const home = path.join(tempDir('ar-ch-'), 'codex-home');
    await secureCodexHome(home, { tmutil: tm.bin, platform: 'darwin' });
    await secureCodexHome(home, { tmutil: tm.bin, platform: 'darwin' });
    expect(tm.calls().filter((c) => c.startsWith('addexclusion'))).toHaveLength(1);
    expect(tm.calls().at(-1)).toBe(`isexcluded ${home}`);
  });

  it('does not warn when addexclusion fails but the folder ends up excluded (the slow exit on macOS 27)', async () => {
    const tm = fakeTmutil({ addExits: 143 });
    const home = path.join(tempDir('ar-ch-'), 'codex-home');
    const warnings: string[] = [];
    await secureCodexHome(home, { tmutil: tm.bin, platform: 'darwin', logger: { warn: (m) => void warnings.push(m) } });
    expect(warnings).toEqual([]);
  });

  it('warns with the reason when the folder is still included afterwards', async () => {
    const tm = fakeTmutil({ ignoreAdds: true });
    const home = path.join(tempDir('ar-ch-'), 'codex-home');
    const warnings: { m: string; f?: Record<string, unknown> }[] = [];
    await secureCodexHome(home, { tmutil: tm.bin, platform: 'darwin', logger: { warn: (m, f) => void warnings.push({ m, f }) } });
    expect(warnings).toEqual([
      { m: 'could not exclude the codex login folder from Time Machine backups', f: { folder: home, error: 'tmutil still reports the folder as included' } },
    ]);
  });

  it('tightens a folder that was opened up', async () => {
    const home = path.join(tempDir('ar-ch-'), 'codex-home');
    fs.mkdirSync(home, { mode: 0o755 });
    await secureCodexHome(home, { tmutil: null });
    expect(fs.statSync(home).mode & 0o777).toBe(0o700);
  });

  it('makes a login file readable by others owner-only, and says so', async () => {
    const home = path.join(tempDir('ar-ch-'), 'codex-home');
    fs.mkdirSync(home, { mode: 0o700 });
    fs.writeFileSync(path.join(home, 'auth.json'), '{}', { mode: 0o644 });
    fs.chmodSync(path.join(home, 'auth.json'), 0o644);
    const warnings: string[] = [];
    await secureCodexHome(home, { tmutil: null, logger: { warn: (m) => void warnings.push(m) } });
    expect(fs.statSync(path.join(home, 'auth.json')).mode & 0o777).toBe(0o600);
    expect(warnings).toEqual(['codex login file was readable by others; set it to owner-only']);
  });

  it('refuses a home or login file that is a link', async () => {
    const base = tempDir('ar-ch-');
    fs.mkdirSync(path.join(base, 'real'));
    fs.symlinkSync(path.join(base, 'real'), path.join(base, 'linked-home'));
    await expect(secureCodexHome(path.join(base, 'linked-home'), { tmutil: null })).rejects.toThrow('must be a folder, not a link or file');
    const home = path.join(base, 'codex-home');
    fs.mkdirSync(home, { mode: 0o700 });
    fs.symlinkSync('/etc/hosts', path.join(home, 'auth.json'));
    await expect(secureCodexHome(home, { tmutil: null })).rejects.toThrow('must be a plain file, not a link');
  });

  it('only warns when tmutil fails, and skips it off macOS', async () => {
    const home = path.join(tempDir('ar-ch-'), 'codex-home');
    const warnings: string[] = [];
    await secureCodexHome(home, { tmutil: '/nonexistent/tmutil', platform: 'darwin', logger: { warn: (m) => void warnings.push(m) } });
    expect(warnings).toEqual(['could not exclude the codex login folder from Time Machine backups']);
    const tm = fakeTmutil();
    await secureCodexHome(home, { tmutil: tm.bin, platform: 'linux' });
    expect(tm.calls()).toEqual([]);
  });
});
