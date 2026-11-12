/**
 * A stand-in npm for the installer tests: it writes what real npm would
 * (a v3 lockfile when resolving, node_modules on `ci`) and records every
 * run, so tests can check the arguments, folders and flags the daemon used.
 * No network, no processes.
 */
import * as fs from 'node:fs';
import * as path from 'node:path';
import type { NpmRun, NpmRunner } from '../installs/npm.js';

export interface FakePackage {
  version: string;
  hasInstallScript?: boolean;
  resolved?: string;
}

export function fakeNpm(registry: Record<string, FakePackage> = { 'left-pad': { version: '1.3.0' } }, options: { failCi?: boolean } = {}) {
  const runs: NpmRun[] = [];
  const npm: NpmRunner = async (run) => {
    runs.push(structuredClone(run));
    const pkgFile = path.join(run.cwd, 'package.json');
    const pkg = JSON.parse(fs.readFileSync(pkgFile, 'utf8')) as { dependencies?: Record<string, string> };
    if (run.args[0] === 'install' && run.args.includes('--package-lock-only')) {
      const spec = run.args.find((a, i) => i > 0 && !a.startsWith('--'));
      if (spec) {
        const name = spec.replace(/(?!^)@.*$/, '');
        const found = registry[name];
        if (!found) return { code: 1, output: `npm error 404 Not Found - GET https://registry.npmjs.org/${name}` };
        pkg.dependencies = { ...pkg.dependencies, [name]: found.version };
        fs.writeFileSync(pkgFile, `${JSON.stringify(pkg, null, 2)}\n`);
      }
      const packages: Record<string, unknown> = { '': { dependencies: pkg.dependencies ?? {} } };
      for (const [name, version] of Object.entries(pkg.dependencies ?? {})) {
        const p = registry[name] ?? { version };
        packages[`node_modules/${name}`] = {
          version: p.version,
          resolved: p.resolved ?? `https://registry.npmjs.org/${name}/-/${name}-${p.version}.tgz`,
          ...(p.hasInstallScript ? { hasInstallScript: true } : {}),
        };
      }
      fs.writeFileSync(path.join(run.cwd, 'package-lock.json'), `${JSON.stringify({ lockfileVersion: 3, packages }, null, 2)}\n`);
      return { code: 0, output: 'up to date' };
    }
    if (run.args[0] === 'ci') {
      if (options.failCi) return { code: 1, output: 'npm error network request failed' };
      const lock = JSON.parse(fs.readFileSync(path.join(run.cwd, 'package-lock.json'), 'utf8')) as { packages: Record<string, { version: string }> };
      for (const [key, v] of Object.entries(lock.packages)) {
        if (!key) continue;
        const dir = path.join(run.cwd, key);
        fs.mkdirSync(dir, { recursive: true });
        fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ name: key.slice('node_modules/'.length), version: v.version }));
      }
      return { code: 0, output: `added ${Object.keys(lock.packages).length - 1} packages` };
    }
    return { code: 1, output: `unexpected npm ${run.args.join(' ')}` };
  };
  return { npm, runs };
}
