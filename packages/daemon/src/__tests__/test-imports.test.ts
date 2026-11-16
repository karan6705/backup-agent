/** Following test imports, and planning the checks' dependency install (M8). */
import { describe, expect, it } from 'vitest';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { relativeSpecifiers, resolveSpecifier } from '../coordinator/test-imports.js';
import { CheckDeps } from '../installs/check-deps.js';
import { tempDir } from './fixtures.js';

describe('relative imports', () => {
  it('finds import, export-from, side-effect import, dynamic import and require; skips packages', () => {
    const text = [
      "import a from './a';",
      "import { b, c } from '../lib/b.js'",
      "export * from './re-export'",
      "import './side-effect.mjs';",
      "const d = await import('./dynamic.ts');",
      "const e = require('../e')",
      "import fs from 'node:fs'; import x from 'left-pad';",
      "import {\n  multi,\n  line,\n} from './multi';",
      "import q from './query.js?raw';",
    ].join('\n');
    expect(relativeSpecifiers(text).sort()).toEqual(['../e', '../lib/b.js', './a', './dynamic.ts', './multi', './query.js', './re-export', './side-effect.mjs'].sort());
  });

  it('resolves extensions, index files and .js to .ts, and never leaves the repository', () => {
    const files = new Set(['test/a.test.ts', 'src/util.ts', 'src/dir/index.js', 'src/plain.js', 'data.json']);
    const has = (p: string) => files.has(p);
    expect(resolveSpecifier('test/a.test.ts', '../src/util.js', has)).toBe('src/util.ts');
    expect(resolveSpecifier('test/a.test.ts', '../src/dir', has)).toBe('src/dir/index.js');
    expect(resolveSpecifier('test/a.test.ts', '../src/plain', has)).toBe('src/plain.js');
    expect(resolveSpecifier('test/a.test.ts', '../data.json', has)).toBe('data.json');
    expect(resolveSpecifier('test/a.test.ts', '../../outside/x', has)).toBeUndefined();
    expect(resolveSpecifier('test/a.test.ts', './nothing', has)).toBeUndefined();
  });
});

describe('the checks dependency plan', () => {
  const deps = () => new CheckDeps({ cacheDir: tempDir('ar-cache-'), home: tempDir('ar-home-'), protectedPaths: () => [], tempDir: () => ({ dir: tempDir(), remove: () => undefined }) });
  const wt = (files: Record<string, string>) => {
    const dir = tempDir('ar-wt-');
    for (const [f, t] of Object.entries(files)) fs.writeFileSync(path.join(dir, f), t);
    return dir;
  };
  const lock = (resolved: string) => JSON.stringify({ lockfileVersion: 3, packages: { '': {}, 'node_modules/x': { version: '1.0.0', resolved } } });

  it('needs nothing without dependencies, and refuses workspaces, a missing lockfile and packages from elsewhere', () => {
    const d = deps();
    expect(d.plan(wt({}))).toEqual({ status: 'none' });
    expect(d.plan(wt({ 'package.json': '{"name":"x","devDependencies":{}}' }))).toEqual({ status: 'none' });
    expect(d.plan(wt({ 'package.json': '{"dependencies":{"x":"1.0.0"},"workspaces":["a"]}' }))).toMatchObject({ status: 'skipped', reason: expect.stringContaining('workspaces') });
    expect(d.plan(wt({ 'package.json': '{"dependencies":{"x":"1.0.0"}}' }))).toMatchObject({ status: 'skipped', reason: expect.stringContaining('no package-lock.json') });
    expect(d.plan(wt({ 'package.json': '{"dependencies":{"x":"1.0.0"}}', 'package-lock.json': lock('git+ssh://evil/x.git') }))).toMatchObject({ status: 'skipped', reason: expect.stringContaining('do not come from the registry') });
  });

  it('keys the cache by the lockfile and the dependency lists, not by the scripts', () => {
    const d = deps();
    const l = lock('https://registry.npmjs.org/x/-/x-1.0.0.tgz');
    const a = d.plan(wt({ 'package.json': '{"dependencies":{"x":"1.0.0"},"scripts":{"test":"a"}}', 'package-lock.json': l }));
    const b = d.plan(wt({ 'package.json': '{"dependencies":{"x":"1.0.0"},"scripts":{"test":"b"}}', 'package-lock.json': l }));
    const c = d.plan(wt({ 'package.json': '{"dependencies":{"x":"1.0.0"}}', 'package-lock.json': l.replace('1.0.0"', '1.0.1"') }));
    expect(a.status).toBe('ready');
    expect(a.status === 'ready' && b.status === 'ready' && a.key === b.key).toBe(true);
    expect(a.status === 'ready' && c.status === 'ready' && a.key !== c.key).toBe(true);
  });
});
