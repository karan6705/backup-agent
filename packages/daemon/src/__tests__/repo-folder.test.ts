/**
 * Which folders can become a room's repository: never the app's own
 * folders, a home folder, the top of the disk or a system folder, and only
 * a git repository.
 */
import { execFileSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { uuidv7 } from '@agent-rooms/protocol';
import { startDaemon, type Daemon } from '../daemon.js';
import { repoFolderProblem } from '../worktrees/repo-folder.js';
import { tempDir } from './fixtures.js';

const silent = { info() {}, warn() {}, error() {} };
const running: Daemon[] = [];
afterEach(async () => {
  for (const d of running.splice(0)) await d.stop();
});

const ctx = { protectedDirs: ['/Users/me/.agent-rooms', '/Users/me/.agent-rooms-worktrees'], home: '/Users/me' };

describe('repoFolderProblem', () => {
  it('allows project folders, including temporary ones', () => {
    for (const ok of ['/Users/me/code/todo', '/Users/me/Desktop/app', '/private/var/folders/x/T/repo', '/private/tmp/scratch/repo', '/Volumes/Work/project', '/Users/Shared/team/app']) {
      expect(repoFolderProblem(ok, ctx), ok).toBeUndefined();
    }
  });

  it('refuses the app folders, home folders and system folders', () => {
    const cases: Array<[string, RegExp]> = [
      ['/Users/me/.agent-rooms', /inside the Agent Rooms folder/],
      ['/Users/me/.agent-rooms/codex-home', /inside the Agent Rooms folder/],
      ['/Users/me/.agent-rooms-worktrees/r/codex/t', /inside the Agent Rooms folder/],
      ['/Users/me', /home folder/],
      ['/Users/someone', /home folder/],
      ['/Users/me/Library/Application Support/x', /Library folder/],
      ['/', /system folder/],
      ['/Users', /system folder/],
      ['/private/tmp', /system folder/],
      ['/usr/local/src/thing', /system folder \/usr/],
      ['/System/Library', /system folder \/System/],
      ['/Applications/Foo.app', /system folder \/Applications/],
      ['/etc', /system folder \/etc/],
    ];
    for (const [dir, why] of cases) expect(repoFolderProblem(dir, ctx), dir).toMatch(why);
  });

  it('refuses a folder that contains the app folders', () => {
    expect(repoFolderProblem('/data', { protectedDirs: ['/data/ar'], home: '/Users/me' })).toMatch(/contains the Agent Rooms folder/);
  });
});

describe('opening a room', () => {
  async function daemonIn(dataDir: string) {
    const d = await startDaemon({ dataDir, logger: silent, tmutil: null });
    running.push(d);
    return d;
  }

  it('refuses a folder that is not a git repository', async () => {
    const d = await daemonIn(path.join(tempDir(), 'data'));
    const plain = tempDir('ar-plain-');
    await expect(d.worktrees.openRoom(uuidv7(), plain)).rejects.toThrow(/is not in a git repository/);
  });

  it('refuses a repository inside the data folder', async () => {
    const dataDir = path.join(tempDir(), 'data');
    const d = await daemonIn(dataDir);
    const repo = path.join(dataDir, 'sneaky');
    fs.mkdirSync(repo);
    execFileSync('git', ['init', '-q', '-b', 'main'], { cwd: repo });
    await expect(d.worktrees.openRoom(uuidv7(), repo)).rejects.toThrow(/inside the Agent Rooms folder/);
    expect(d.store.rooms()).toHaveLength(0);
  });
});
