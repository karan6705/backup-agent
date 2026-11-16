/**
 * The project's dependencies for acceptance checks (M8). The integrator's
 * worktree is a fresh checkout with no node_modules, and the checks run with
 * no network, so the dependencies are installed first, by the daemon's own
 * installer path:
 *
 * - lockfile only: `npm ci` from package.json and package-lock.json, which
 *   refuses a lockfile that does not match; no lockfile, no install;
 * - in the installer sandbox (writes only the install folder, its temp folder
 *   and the installer home), network only to the registry through the egress
 *   proxy; packages from anywhere else (git, file, other hosts) are refused;
 * - install scripts off (--ignore-scripts) unless the owner allowed them for
 *   this check with a typed confirmation;
 * - cached per lockfile: the installed node_modules is kept under the data
 *   folder, keyed by a hash of the lockfile, the dependency lists in
 *   package.json and whether scripts ran, and copied (cloned, on APFS) into
 *   each check's worktree. The 10 most recently used installs are kept.
 *
 * npm workspaces are not supported yet: such a project is checked without
 * an install, and the review says so.
 */

import { createHash } from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { uuidv7 } from '@agent-rooms/protocol';
import { scrubText } from '../security/scrub.js';
import { startEgressProxy } from './egress-proxy.js';
import { NPM_REGISTRY_HOST, projectInstallScripts, readLock, sandboxedNpm, scriptsOf, type NpmRunner } from './npm.js';

export interface CheckDepsOptions {
  /** Where installs are cached (in the data folder). */
  cacheDir: string;
  /** The installer's home (npm config files and cache). */
  home: string;
  protectedPaths: () => string[];
  tempDir: () => { dir: string; remove: () => void };
  /** Tests: a stand-in npm. */
  npm?: NpmRunner;
  keep?: number;
}

export type DepsPlan =
  | { status: 'none' }
  | { status: 'skipped'; reason: string }
  | { status: 'ready'; key: string; pkg: string; lock: string; packages: number; withScripts: string[]; projectScripts: string[] };

export interface DepsResult {
  status: 'installed' | 'cached' | 'failed';
  note: string;
}

const DEP_FIELDS = ['dependencies', 'devDependencies', 'optionalDependencies', 'peerDependencies'] as const;
const read = (file: string) => (fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : undefined);

export class CheckDeps {
  private npm: NpmRunner | undefined;

  constructor(private readonly options: CheckDepsOptions) {
    this.npm = options.npm;
  }

  /** What installing this worktree's dependencies would take. */
  plan(worktree: string): DepsPlan {
    const pkg = read(path.join(worktree, 'package.json'));
    if (pkg === undefined) return { status: 'none' };
    let manifest: Record<string, unknown>;
    try {
      manifest = JSON.parse(pkg) as Record<string, unknown>;
    } catch {
      return { status: 'skipped', reason: 'package.json is not valid JSON' };
    }
    const deps = Object.fromEntries(DEP_FIELDS.map((f) => [f, manifest[f] ?? {}]));
    if (DEP_FIELDS.every((f) => !deps[f] || typeof deps[f] !== 'object' || Object.keys(deps[f] as object).length === 0)) return { status: 'none' };
    if (manifest.workspaces !== undefined) return { status: 'skipped', reason: 'npm workspaces are not supported yet, so dependencies were not installed' };
    const lock = read(path.join(worktree, 'package-lock.json'));
    if (lock === undefined) return { status: 'skipped', reason: 'there is no package-lock.json, and dependencies are installed from a lockfile only' };
    let tree: ReturnType<typeof readLock>;
    try {
      tree = readLock(lock);
    } catch {
      return { status: 'skipped', reason: 'package-lock.json is not valid JSON' };
    }
    if (tree.offRegistry.length > 0) return { status: 'skipped', reason: `some packages do not come from the registry (${tree.offRegistry.slice(0, 5).join(', ')}), so dependencies were not installed` };
    const key = createHash('sha256').update(JSON.stringify(deps)).update('\0').update(lock).digest('hex').slice(0, 32);
    return { status: 'ready', key, pkg, lock, packages: tree.packages, withScripts: tree.withScripts, projectScripts: projectInstallScripts(scriptsOf(pkg)) };
  }

  /** Install (or take from the cache) and copy node_modules into the worktree. */
  async install(worktree: string, plan: Extract<DepsPlan, { status: 'ready' }>, scripts: boolean): Promise<DepsResult> {
    fs.mkdirSync(this.options.cacheDir, { recursive: true, mode: 0o700 });
    const dir = path.join(this.options.cacheDir, `${plan.key}${scripts ? '-scripts' : ''}`);
    let status: DepsResult['status'] = 'cached';
    if (!fs.existsSync(path.join(dir, '.complete'))) {
      const made = await this.fresh(plan, scripts);
      if ('error' in made) return { status: 'failed', note: made.error };
      fs.rmSync(dir, { recursive: true, force: true });
      try {
        fs.renameSync(made.dir, dir);
      } catch {
        fs.rmSync(made.dir, { recursive: true, force: true });
      }
      status = 'installed';
    }
    const now = new Date();
    fs.utimesSync(dir, now, now);
    const target = path.join(worktree, 'node_modules');
    fs.rmSync(target, { recursive: true, force: true });
    if (fs.existsSync(path.join(dir, 'node_modules'))) {
      fs.cpSync(path.join(dir, 'node_modules'), target, { recursive: true, verbatimSymlinks: true, mode: fs.constants.COPYFILE_FICLONE });
    }
    this.prune();
    const what = `${plan.packages} ${plan.packages === 1 ? 'package' : 'packages'} from package-lock.json`;
    return { status, note: `${what}${status === 'cached' ? ' (from the cache)' : ''}, install scripts ${scripts ? 'run (you allowed them)' : 'off'}` };
  }

  private async fresh(plan: Extract<DepsPlan, { status: 'ready' }>, scripts: boolean): Promise<{ dir: string } | { error: string }> {
    const dir = path.join(this.options.cacheDir, `.tmp-${uuidv7()}`);
    fs.mkdirSync(dir, { mode: 0o700 });
    fs.writeFileSync(path.join(dir, 'package.json'), plan.pkg);
    fs.writeFileSync(path.join(dir, 'package-lock.json'), plan.lock);
    const temp = this.options.tempDir();
    const proxy = await startEgressProxy([NPM_REGISTRY_HOST]);
    try {
      const npm = (this.npm ??= sandboxedNpm());
      const r = await npm({ args: ['ci'], cwd: dir, home: this.options.home, tempDir: temp.dir, protectedPaths: this.options.protectedPaths(), proxyPort: proxy.port, scripts });
      if (r.code !== 0) {
        fs.rmSync(dir, { recursive: true, force: true });
        const blocked = proxy.refused.length > 0 ? ` (blocked: ${proxy.refused.slice(0, 5).join(', ')})` : '';
        return { error: `npm ci failed: ${scrubText(r.output.replace(/\s+/g, ' ').trim().slice(-500)).text}${blocked}` };
      }
      fs.writeFileSync(path.join(dir, '.complete'), '');
      return { dir };
    } finally {
      await proxy.close();
      temp.remove();
    }
  }

  /** Keep the most recently used installs only, and drop installs a crash left half made. */
  private prune(): void {
    const keep = this.options.keep ?? 10;
    for (const e of fs.readdirSync(this.options.cacheDir)) {
      const p = path.join(this.options.cacheDir, e);
      if (e.startsWith('.tmp-') && Date.now() - fs.statSync(p).mtimeMs > 60 * 60_000) fs.rmSync(p, { recursive: true, force: true });
    }
    const entries = fs
      .readdirSync(this.options.cacheDir, { withFileTypes: true })
      .filter((e) => e.isDirectory() && !e.name.startsWith('.tmp-'))
      .map((e) => ({ p: path.join(this.options.cacheDir, e.name), t: fs.statSync(path.join(this.options.cacheDir, e.name)).mtimeMs }))
      .sort((a, b) => b.t - a.t);
    for (const e of entries.slice(keep)) fs.rmSync(e.p, { recursive: true, force: true });
  }
}
