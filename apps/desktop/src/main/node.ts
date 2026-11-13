/**
 * Stage A (self-alpha): the daemon's helper processes (board shim, hook
 * client, npm) run on the system's own Node, found here and passed to the
 * daemon as AR_NODE_BIN. Never the Electron binary with ELECTRON_RUN_AS_NODE.
 * Stage B ships a bundled, signed Node instead and turns Electron's
 * RunAsNode fuse off (M10).
 *
 * A Mac app started from the Finder gets a minimal PATH, so the usual
 * install folders are checked too. Node 22 or newer, the same as the daemon.
 */

import { execFileSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as path from 'node:path';

const FALLBACK_DIRS = ['/opt/homebrew/bin', '/usr/local/bin'];
export const MIN_NODE_MAJOR = 22;

export interface NodeProbe {
  exists: (file: string) => boolean;
  version: (file: string) => string | undefined;
}

const realProbe: NodeProbe = {
  exists: (f) => {
    try {
      fs.accessSync(f, fs.constants.X_OK);
      return fs.statSync(f).isFile();
    } catch {
      return false;
    }
  },
  version: (f) => {
    try {
      return execFileSync(f, ['--version'], { encoding: 'utf8', timeout: 10_000, shell: false, env: { PATH: '/usr/bin:/bin' } }).trim();
    } catch {
      return undefined;
    }
  },
};

/** The first Node on PATH (then the usual folders) whose version is new enough, as a real path. */
export function findSystemNode(pathVar: string | undefined, probe: NodeProbe = realProbe): string | undefined {
  const dirs = [...(pathVar ?? '').split(':').filter((d) => path.isAbsolute(d)), ...FALLBACK_DIRS];
  for (const dir of [...new Set(dirs)]) {
    const file = path.join(dir, 'node');
    if (!probe.exists(file)) continue;
    const major = Number(/^v(\d+)\./.exec(probe.version(file) ?? '')?.[1]);
    if (major >= MIN_NODE_MAJOR) return probe === realProbe ? fs.realpathSync(file) : file;
  }
  return undefined;
}
