/**
 * Package installs, run by the daemon (agents never run a package manager:
 * the policy refuses it). An agent asks with the Team Board's
 * request_install tool (manager, package name, exact version); the board
 * answers at once and the result arrives later as a message.
 *
 * 1. Resolve: npm works out the whole package tree in a staging copy of the
 *    worktree's package.json and package-lock.json (lockfile only, scripts
 *    off, sandboxed, network only to the registry through the egress proxy).
 *    That gives the exact version, every package, and which have install
 *    scripts, before anyone is asked.
 * 2. Ask: one approval card with the exact package, version and registry,
 *    whether any package or the project has install scripts, and any change
 *    to package.json `scripts` since the last approved state (the last
 *    install's, or the worktree's base commit). The policy's package-install
 *    rule decides (ask, room grant).
 * 3. Install scripts need a second, typed confirmation (`dangerous`). Without
 *    it the install still runs, with --ignore-scripts.
 * 4. Install: if package.json and the lockfile are unchanged since step 1,
 *    the staged pair goes into the worktree and `npm ci` installs exactly
 *    that tree, sandboxed the same way.
 * 5. Check that the package is really there, record it, and tell the agent.
 */

import { createHash } from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { uuidv7 } from '@agent-rooms/protocol';
import { COORDINATOR } from '../coordinator/actor.js';
import type { Logger } from '../logger.js';
import type { PolicyEngine } from '../policy/engine.js';
import { StoreClosedError, type EventStore } from '../store/event-store.js';
import { scrubText } from '../security/scrub.js';
import { createGit, gitOk } from '../worktrees/git.js';
import { startEgressProxy } from './egress-proxy.js';
import {
  checkSpec,
  NPM_REGISTRY,
  NPM_REGISTRY_HOST,
  projectInstallScripts,
  readLock,
  sandboxedNpm,
  scriptChanges,
  scriptsOf,
  type NpmRunner,
  type PackageSpec,
} from './npm.js';

export interface InstallRequest extends PackageSpec {
  /** The agent's policy session (registered by the daemon at launch). */
  session: string;
  roomId: string;
  agent: string;
  engine: 'claude' | 'codex' | 'acp';
  /** Real path of the agent's worktree. */
  worktree: string;
  causalChain: string[];
}

export interface InstallOutcome {
  ok: boolean;
  /** What the agent is told. */
  message: string;
  version?: string;
}

export interface InstallServiceDeps {
  store: EventStore;
  policy: PolicyEngine;
  /** The installer's home (npm config and cache), inside the data folder. */
  home: string;
  /** Folders npm may not read. */
  protectedPaths: () => string[];
  /** Makes and removes this install's temp folder. */
  tempDir: () => { dir: string; remove: () => void };
  /** Tells the agent the outcome, as a coordinator message at its next turn boundary. */
  tell: (roomId: string, agent: string, body: string, causalChain: string[]) => void;
  logger: Logger;
  /** Tests: a stand-in npm. Default: the real npm, sandboxed. */
  npm?: NpmRunner;
}

const sha = (text: string | undefined) => (text === undefined ? 'none' : createHash('sha256').update(text).digest('hex'));
const read = (file: string) => (fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : undefined);
const untrusted = (s: string) => `<untrusted>${s}</untrusted>`;

export class InstallService {
  /** Files the daemon wrote in each worktree, with their content hash, and the folder it owns. Not the agent's changes. */
  private readonly owned = new Map<string, Map<string, string>>();
  private npm: NpmRunner | undefined;

  constructor(private readonly deps: InstallServiceDeps) {
    this.npm = deps.npm;
  }

  /**
   * Worktree-relative paths the daemon's installs own right now: node_modules,
   * and package.json / package-lock.json while they still hold what npm wrote.
   */
  ownsPath(worktree: string, relative: string): boolean {
    const files = this.owned.get(worktree);
    if (!files) return false;
    if (relative === 'node_modules' || relative.startsWith('node_modules/')) return true;
    const hash = files.get(relative);
    return hash !== undefined && hash === sha(read(path.join(worktree, relative)));
  }

  /** Installs still running; the daemon waits for them before closing the event log. */
  private readonly running = new Set<Promise<InstallOutcome>>();

  /** Start an install; the board has already answered the agent. Never rejects. */
  request(req: InstallRequest): Promise<InstallOutcome> {
    const p = this.handle(req);
    this.running.add(p);
    void p.finally(() => this.running.delete(p));
    return p;
  }

  /** Resolves when every running install has recorded its final event. */
  async drain(): Promise<void> {
    while (this.running.size > 0) await Promise.allSettled([...this.running]);
  }

  private async handle(req: InstallRequest): Promise<InstallOutcome> {
    let outcome: InstallOutcome;
    try {
      outcome = await this.run(req);
    } catch (err) {
      outcome = { ok: false, message: `The install failed: ${(err as Error).message}` };
    }
    try {
      this.deps.tell(req.roomId, req.agent, outcome.message, req.causalChain);
    } catch (err) {
      // A closed log has already logged the lost write (event store onLateWrite).
      if (!(err instanceof StoreClosedError)) this.deps.logger.warn('could not tell the agent the install result', { agent: req.agent, error: (err as Error).message });
    }
    return outcome;
  }

  private async run(req: InstallRequest): Promise<InstallOutcome> {
    checkSpec(req);
    const { worktree } = req;
    const spec = req.name ? `${req.name}${req.version ? `@${req.version}` : ''}` : undefined;
    const label = spec ?? "the project's dependencies";
    if (fs.existsSync(path.join(worktree, '.npmrc'))) {
      return this.fail(req, label, 'the worktree has an .npmrc, which could change the registry or run commands; remove it first');
    }
    const pkgFile = path.join(worktree, 'package.json');
    const lockFile = path.join(worktree, 'package-lock.json');
    const pkgBefore = read(pkgFile);
    const lockBefore = read(lockFile);
    if (!spec && pkgBefore === undefined) return this.fail(req, label, 'there is no package.json to install from');

    const temp = this.deps.tempDir();
    const proxy = await startEgressProxy([NPM_REGISTRY_HOST]);
    try {
      const npm = (this.npm ??= sandboxedNpm());
      const base = { home: this.deps.home, tempDir: temp.dir, protectedPaths: this.deps.protectedPaths(), proxyPort: proxy.port };

      // 1. Resolve the tree in a staging copy (no .npmrc, nothing else from the worktree).
      const stage = path.join(temp.dir, 'stage');
      fs.mkdirSync(stage, { mode: 0o700 });
      fs.writeFileSync(path.join(stage, 'package.json'), pkgBefore ?? `${JSON.stringify({ private: true }, null, 2)}\n`);
      if (lockBefore !== undefined) fs.writeFileSync(path.join(stage, 'package-lock.json'), lockBefore);
      const resolve = await npm({ ...base, cwd: stage, scripts: false, args: ['install', ...(spec ? [spec] : []), '--package-lock-only', '--save-exact'] });
      const stagedLock = read(path.join(stage, 'package-lock.json'));
      if (resolve.code !== 0 || stagedLock === undefined) {
        return this.fail(req, label, `npm could not resolve it: ${this.clean(resolve.output)}${proxy.refused.length ? ` (blocked: ${proxy.refused.slice(0, 5).join(', ')})` : ''}`);
      }
      const stagedPkg = read(path.join(stage, 'package.json'))!;
      const tree = readLock(stagedLock, req.name);
      if (req.name && !tree.version) return this.fail(req, label, 'npm did not resolve the package');
      const version = tree.version;
      const exact = req.name ? `${req.name}@${version}` : label;

      // 2. The card: daemon-established facts; package.json script text is the agent's, shown as untrusted.
      const scripts = scriptsOf(pkgBefore);
      const changes = scriptChanges(await this.baselineScripts(req), scripts);
      const projectScripts = projectInstallScripts(scripts);
      const details = [
        `Package:  ${req.name ? `${req.name} ${version} (exact)` : "the project's dependencies, from package.json"}`,
        `Manager:  npm, run by the daemon in its installer sandbox (writes only this worktree; network only to ${NPM_REGISTRY_HOST})`,
        `Registry: ${NPM_REGISTRY}`,
        `Tree:     ${tree.packages} package(s) after the install`,
        `Install scripts: ${tree.withScripts.length ? `YES in ${tree.withScripts.slice(0, 10).join(', ')}${tree.withScripts.length > 10 ? ` and ${tree.withScripts.length - 10} more` : ''}` : 'none in the package tree'}; project: ${projectScripts.length ? untrusted(projectScripts.join(', ')) : 'none'}. Scripts stay off unless you allow them separately.`,
        changes.length
          ? `package.json scripts CHANGED since the last approved state: ${untrusted(changes.join('; '))}`
          : 'package.json scripts: unchanged since the last approved state',
        ...(tree.offRegistry.length ? [`Not from the registry: ${untrusted(tree.offRegistry.slice(0, 10).join(', '))}`] : []),
      ];
      const ask = (scriptsOn: boolean) =>
        this.deps.policy.authorize({
          session: req.session,
          origin: 'own_agent',
          causalChain: req.causalChain,
          action: { kind: 'package_install', manager: 'npm', ...(req.name ? { name: req.name } : {}), ...(version ? { version } : {}), registry: NPM_REGISTRY, scripts: scriptsOn, scriptsState: sha(JSON.stringify(scripts)) },
          vendor: { tool: 'request_install', ref: uuidv7(), raw: { manager: 'npm', name: req.name ?? null, version: req.version ?? null } },
          details,
        });
      const install = await ask(false);
      if (install.outcome !== 'allow') return this.fail(req, label, `not approved: ${install.reason}`, false);

      // 3. Install scripts: a separate, typed confirmation.
      const wantsScripts = tree.withScripts.length > 0 || projectScripts.length > 0;
      const scriptsOn = wantsScripts ? (await ask(true)).outcome === 'allow' : false;

      // 4. Install exactly the resolved tree, if nothing changed while the owner decided.
      if (sha(read(pkgFile)) !== sha(pkgBefore) || sha(read(lockFile)) !== sha(lockBefore)) {
        return this.fail(req, label, 'package.json or package-lock.json changed while waiting for approval; ask again');
      }
      fs.writeFileSync(pkgFile, stagedPkg);
      fs.writeFileSync(lockFile, stagedLock);
      const ci = await npm({ ...base, cwd: worktree, scripts: scriptsOn, args: ['ci'] });
      this.own(worktree);
      if (ci.code !== 0) return this.fail(req, exact, `npm ci failed: ${this.clean(ci.output)}`);

      // 5. Really installed?
      if (req.name) {
        const installed = read(path.join(worktree, 'node_modules', req.name, 'package.json'));
        const got = installed ? (JSON.parse(installed) as { version?: string }).version : undefined;
        if (got !== version) return this.fail(req, exact, `npm finished but node_modules/${req.name} ${got ? `is ${got}` : 'is missing'}`);
      }
      this.record(req, 'install_completed', { scriptsRan: scriptsOn, ...(version ? { version } : {}), packageScripts: scriptsOf(read(pkgFile)) });
      const scriptNote = wantsScripts ? (scriptsOn ? ' Install scripts ran (approved).' : ' Install scripts were not run (not approved).') : '';
      return { ok: true, ...(version ? { version } : {}), message: `Installed ${exact} with npm from ${NPM_REGISTRY_HOST}.${scriptNote}` };
    } finally {
      await proxy.close();
      temp.remove();
    }
  }

  /** package.json scripts at the last approved state: after this agent's last install here, else at the worktree's base commit. */
  private async baselineScripts(req: InstallRequest): Promise<Record<string, string>> {
    const events = this.deps.store.events(req.roomId);
    for (let i = events.length - 1; i >= 0; i--) {
      const e = events[i]!;
      if (e.type === 'agent' && e.payload.action === 'install_completed' && e.payload.agent === req.agent && e.payload.install?.package_scripts) {
        return e.payload.install.package_scripts;
      }
    }
    const created = events.find((e) => e.type === 'worktree' && e.payload.action === 'created' && fs.existsSync(e.payload.path) && fs.realpathSync(e.payload.path) === req.worktree);
    if (created?.type !== 'worktree') return {};
    try {
      // cat-file prints the blob as stored: no filters or textconv from the repo's config run.
      return scriptsOf(await gitOk(createGit(), req.worktree, ['cat-file', 'blob', `${created.payload.base_commit}:package.json`]));
    } catch {
      return {};
    }
  }

  private own(worktree: string): void {
    const files = new Map<string, string>();
    for (const f of ['package.json', 'package-lock.json']) files.set(f, sha(read(path.join(worktree, f))));
    this.owned.set(worktree, files);
  }

  private record(req: InstallRequest, action: 'install_completed' | 'install_failed', o: { scriptsRan: boolean; version?: string; packageScripts?: Record<string, string>; error?: string }): void {
    this.deps.store.append({
      room_id: req.roomId,
      type: 'agent',
      ...COORDINATOR,
      causal_chain: req.causalChain.slice(-64),
      payload: {
        action,
        agent: req.agent,
        engine: req.engine,
        install: {
          manager: 'npm',
          ...(req.name ? { name: req.name } : {}),
          ...(o.version ? { version: o.version } : req.version ? { version: req.version } : {}),
          registry: NPM_REGISTRY,
          scripts_ran: o.scriptsRan,
          ...(o.packageScripts ? { package_scripts: o.packageScripts } : {}),
        },
        ...(o.error ? { error: o.error.slice(0, 1024) } : {}),
      },
    });
  }

  private fail(req: InstallRequest, label: string, why: string, record = true): InstallOutcome {
    if (record) this.record(req, 'install_failed', { scriptsRan: false, error: why });
    this.deps.logger.warn('package install failed', { room: req.roomId, agent: req.agent, package: label, error: this.clean(why) });
    return { ok: false, message: `Not installed: ${label}. ${why}` };
  }

  /** npm output, scrubbed and cut, for messages and logs. */
  private clean(output: string): string {
    return scrubText(output.replace(/\s+/g, ' ').trim().slice(-600)).text;
  }
}
