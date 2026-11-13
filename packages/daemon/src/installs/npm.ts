/**
 * Running npm for an approved install: the daemon builds every argument from
 * typed fields (manager, package name, exact version), never from an agent's
 * command string, and runs npm with execFile under its own Seatbelt profile:
 *
 * - writes only to the target folder (the worktree, or a staging copy), the
 *   install's temp folder and the installer's own home (npm config and
 *   cache, in the daemon's data folder: never ~/.npmrc or ~/.npm);
 * - reads denied for credential folders, vendor homes, the data folder and
 *   the worktrees folder, with only the target folder allowed back;
 * - network only to the egress allowlist proxy's loopback port, which
 *   reaches the registry and nothing else (./egress-proxy.ts);
 * - install scripts off (--ignore-scripts) unless the owner typed a separate
 *   confirmation for them.
 *
 * npm reads a project .npmrc from the folder it installs into; a worktree
 * with one is refused (it could set the registry, scripts or a shell).
 */

import { execFile } from 'node:child_process';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { findOnPath, SANDBOX_EXEC, seatbeltProfile } from '@agent-rooms/adapters';
import { nodeBinary } from '../node-runtime.js';

export const NPM_REGISTRY = 'https://registry.npmjs.org/';
export const NPM_REGISTRY_HOST = 'registry.npmjs.org';

/** npm's package name rules (lower case, optional scope, at most 214 characters). */
export const NPM_NAME = /^(?:@[a-z0-9][a-z0-9._~-]*\/)?[a-z0-9][a-z0-9._~-]*$/;
/** An exact version only: no ranges, tags, URLs or git specs. */
export const EXACT_VERSION = /^\d{1,9}\.\d{1,9}\.\d{1,9}(?:-[0-9A-Za-z.-]{1,64})?(?:\+[0-9A-Za-z.-]{1,64})?$/;

/** The project's own lifecycle scripts that `npm ci` runs when scripts are on. */
export const PROJECT_INSTALL_SCRIPTS = ['preinstall', 'install', 'postinstall', 'prepublish', 'preprepare', 'prepare', 'postprepare'];

export interface PackageSpec {
  name?: string;
  version?: string;
}

/** Checks a requested package before anything runs. Throws with a plain reason. */
export function checkSpec(spec: PackageSpec): void {
  if (spec.version !== undefined && spec.name === undefined) throw new Error('a version needs a package name');
  if (spec.name !== undefined && (spec.name.length > 214 || !NPM_NAME.test(spec.name))) throw new Error(`not an npm package name: ${spec.name.slice(0, 80)}`);
  if (spec.version !== undefined && !EXACT_VERSION.test(spec.version)) throw new Error('the version must be exact, like 1.3.0 (no ranges or tags)');
}

export interface NpmCli {
  node: string;
  cli: string;
}

/** npm's own JavaScript entry point, run with this Node (npm on PATH is a link or a shell wrapper). */
export function findNpmCli(env: NodeJS.ProcessEnv = process.env): NpmCli {
  const node = nodeBinary(env);
  const onPath = findOnPath('npm', env.PATH);
  const candidates = [
    ...(onPath ? [fs.realpathSync(onPath)] : []),
    ...(onPath ? [path.resolve(path.dirname(fs.realpathSync(onPath)), '../lib/node_modules/npm/bin/npm-cli.js')] : []),
    path.resolve(path.dirname(node), '../lib/node_modules/npm/bin/npm-cli.js'),
  ];
  const cli = candidates.find((c) => c.endsWith(`${path.sep}npm-cli.js`) && fs.existsSync(c));
  if (!cli) throw new Error('npm is not installed (no npm-cli.js found)');
  return { node, cli };
}

export interface NpmRun {
  /** npm arguments, built by the daemon. */
  args: string[];
  /** Where npm runs and writes: the worktree, or a staging copy. */
  cwd: string;
  /** The installer's own home: npm config files and cache. */
  home: string;
  /** This install's temp folder. */
  tempDir: string;
  /** Folders npm may not read (the data folder, the worktrees folder, login homes). */
  protectedPaths: string[];
  proxyPort: number;
  scripts: boolean;
}

export interface NpmResult {
  code: number;
  output: string;
}

export type NpmRunner = (run: NpmRun) => Promise<NpmResult>;

/** The flags every run gets, whatever config npm finds. */
export function npmFlags(run: Pick<NpmRun, 'scripts'>): string[] {
  return ['--registry', NPM_REGISTRY, '--no-audit', '--no-fund', '--no-update-notifier', ...(run.scripts ? [] : ['--ignore-scripts'])];
}

/** Only these variables; nothing inherited from the daemon. */
export function npmEnv(run: NpmRun, node: string): Record<string, string> {
  const proxy = `http://127.0.0.1:${run.proxyPort}`;
  return {
    PATH: `${path.dirname(node)}:/usr/bin:/bin`,
    HOME: path.join(run.home, 'home'),
    TMPDIR: run.tempDir,
    LANG: 'C',
    npm_config_userconfig: path.join(run.home, 'npmrc'),
    npm_config_globalconfig: path.join(run.home, 'npmrc-global'),
    npm_config_cache: path.join(run.home, 'cache'),
    npm_config_registry: NPM_REGISTRY,
    npm_config_https_proxy: proxy,
    npm_config_proxy: proxy,
    npm_config_noproxy: '',
    npm_config_strict_ssl: 'true',
    npm_config_ignore_scripts: run.scripts ? 'false' : 'true',
    npm_config_audit: 'false',
    npm_config_fund: 'false',
    npm_config_update_notifier: 'false',
    npm_config_loglevel: 'warn',
  };
}

/** The installer home: empty npm config files (so ~/.npmrc and the global one never load) and the cache. */
export function prepareInstallerHome(home: string): void {
  for (const dir of [home, path.join(home, 'home'), path.join(home, 'cache')]) fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  for (const f of ['npmrc', 'npmrc-global']) fs.writeFileSync(path.join(home, f), '', { mode: 0o600 });
}

/** The real runner: npm under sandbox-exec, with execFile and an argument array. */
export function sandboxedNpm(cli: NpmCli = findNpmCli()): NpmRunner {
  return (run) =>
    new Promise((resolve) => {
      prepareInstallerHome(run.home);
      const profile = path.join(run.tempDir, 'installer.sb');
      fs.writeFileSync(
        profile,
        seatbeltProfile({
          home: process.env.HOME ?? '/',
          worktree: run.cwd,
          tempDir: run.tempDir,
          vendorHome: run.home,
          protectedPaths: run.protectedPaths,
          onlyLocalPort: run.proxyPort,
        }),
        { mode: 0o600 },
      );
      execFile(
        SANDBOX_EXEC,
        ['-f', profile, cli.node, cli.cli, ...run.args, ...npmFlags(run)],
        { cwd: run.cwd, env: npmEnv(run, cli.node), shell: false, timeout: 10 * 60_000, maxBuffer: 8 << 20 },
        (err, stdout, stderr) => {
          const code = err ? (typeof (err as { code?: unknown }).code === 'number' ? ((err as { code: number }).code) : 1) : 0;
          resolve({ code, output: `${String(stdout)}\n${String(stderr)}`.trim().slice(-8_000) });
        },
      );
    });
}

export interface LockSummary {
  /** The installed version of the requested package. */
  version?: string;
  packages: number;
  /** Packages npm marks as having install scripts (preinstall, install, postinstall, or a native build). */
  withScripts: string[];
  /** Packages resolved from anywhere but the registry. */
  offRegistry: string[];
}

/** What a package-lock.json (v2 or v3) says will be installed. */
export function readLock(lockText: string, name?: string): LockSummary {
  const lock = JSON.parse(lockText) as { packages?: Record<string, { version?: string; resolved?: string; hasInstallScript?: boolean; link?: boolean }> };
  const entries = Object.entries(lock.packages ?? {}).filter(([k]) => k !== '');
  const nameOf = (k: string) => k.slice(k.lastIndexOf('node_modules/') + 'node_modules/'.length);
  const summary: LockSummary = {
    packages: entries.length,
    withScripts: entries.filter(([, v]) => v.hasInstallScript === true).map(([k, v]) => `${nameOf(k)}@${v.version ?? '?'}`),
    offRegistry: entries.filter(([, v]) => v.link === true || (typeof v.resolved === 'string' && !v.resolved.startsWith(NPM_REGISTRY))).map(([k]) => nameOf(k)),
  };
  const own = name ? lock.packages?.[`node_modules/${name}`]?.version : undefined;
  if (own) summary.version = own;
  return summary;
}

/** The project's install lifecycle scripts that would run with scripts on. */
export function projectInstallScripts(scripts: Record<string, string>): string[] {
  return PROJECT_INSTALL_SCRIPTS.filter((s) => typeof scripts[s] === 'string');
}

/** package.json `scripts`, or {} (a missing or unreadable file has none). */
export function scriptsOf(packageJsonText: string | undefined): Record<string, string> {
  if (packageJsonText === undefined) return {};
  try {
    const scripts = (JSON.parse(packageJsonText) as { scripts?: unknown }).scripts;
    if (!scripts || typeof scripts !== 'object') return {};
    return Object.fromEntries(Object.entries(scripts).filter(([, v]) => typeof v === 'string')) as Record<string, string>;
  } catch {
    return {};
  }
}

/** Lines naming each script added, removed or changed. */
export function scriptChanges(before: Record<string, string>, after: Record<string, string>): string[] {
  const out: string[] = [];
  for (const k of new Set([...Object.keys(before), ...Object.keys(after)])) {
    if (!(k in before)) out.push(`added "${k}": ${after[k]}`);
    else if (!(k in after)) out.push(`removed "${k}"`);
    else if (before[k] !== after[k]) out.push(`changed "${k}": ${after[k]}`);
  }
  return out;
}
