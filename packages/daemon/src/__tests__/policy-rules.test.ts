/** The rules file: versioned YAML, validated, and a broken file denies everything. */
import { describe, it, expect } from 'vitest';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { parse, stringify } from 'yaml';
import { DEFAULT_POLICY_FILE, loadPolicy, type PolicyFile } from '../policy/rules.js';
import { evaluate } from '../policy/engine.js';
import { normalize } from '../policy/normalize.js';
import { tempDir } from './fixtures.js';
import { harness } from './policy-harness.js';

const defaults = () => parse(fs.readFileSync(DEFAULT_POLICY_FILE, 'utf8')) as PolicyFile;
function write(content: string | object): string {
  const file = path.join(tempDir('ar-rules-'), 'rules.yaml');
  fs.writeFileSync(file, typeof content === 'string' ? content : stringify(content));
  return file;
}

describe('the bundled rules', () => {
  it('load and cover every category', () => {
    const loaded = loadPolicy();
    expect(loaded.ok).toBe(true);
  });
});

describe('a broken rules file is refused, never loosened', () => {
  const mutate = (fn: (f: PolicyFile & Record<string, unknown>) => void) => {
    const f = defaults() as PolicyFile & Record<string, unknown>;
    fn(f);
    return write(f);
  };

  it.each([
    ['a missing file', () => path.join(tempDir(), 'nope.yaml'), /ENOENT/],
    ['invalid YAML', () => write('version: 1\nrules: ['), /./],
    ['an unknown version', () => mutate((f) => ((f as { version: number }).version = 2)), /version/],
    ['an unknown key', () => mutate((f) => (f.extra = true)), /extra|Unrecognized/],
    ['allow for a dangerous action', () => mutate((f) => (f.rules.find((r) => r.id === 'dangerous')!.decide.own = 'allow')), /never be allowed/],
    ['allow for other shell commands', () => mutate((f) => (f.rules.find((r) => r.id === 'other-shell')!.decide.own = 'allow')), /never be allowed/],
    ['a room grant outside package install and network', () => mutate((f) => (f.rules.find((r) => r.id === 'other-shell')!.room_grant = ['own'])), /whole room/],
    ['a room grant on a typed confirmation', () => mutate((f) => {
      const r = f.rules.find((x) => x.id === 'network')!;
      r.decide.own = 'ask_typed';
    }), /needs an ask/],
    ['a category with no rule', () => mutate((f) => (f.rules = f.rules.filter((r) => r.id !== 'merge'))), /no rule covers: merge/],
    ['a duplicate rule id', () => mutate((f) => f.rules.push(structuredClone(f.rules[0]!))), /duplicate/],
    ['an unknown decision', () => mutate((f) => ((f.rules[0]!.decide as Record<string, string>).own = 'maybe')), /./],
    ['a bad glob', () => mutate((f) => f.files.secret.push('../x')), /inside the worktree/],
    ['YAML aliases', () => write(fs.readFileSync(DEFAULT_POLICY_FILE, 'utf8').replace('read_only:', 'read_only: &ro').replace('test_runners:', 'test_runners: *ro\n  ignored:')), /alias/i],
    ['duplicate keys', () => write(fs.readFileSync(DEFAULT_POLICY_FILE, 'utf8') + '\nversion: 1\n'), /unique|duplicate/i],
  ])('refuses %s', (_what, file, error) => {
    const loaded = loadPolicy(file());
    expect(loaded.ok).toBe(false);
    expect(!loaded.ok && loaded.error).toMatch(error);
  });

  it('makes the engine deny even a read-only command', () => {
    const h = harness();
    const broken = loadPolicy(write('nonsense'));
    const action = normalize({ kind: 'command', command: 'ls' }, h.ctx(), { policy: (loadPolicy() as { policy: never }).policy, leases: h.leases, home: h.home, protectedDirs: [] });
    expect(evaluate(broken, action, 'own', 'local')).toMatchObject({ outcome: 'deny', ruleId: 'policy-file-invalid' });
  });
});

describe('when rules disagree, the most restrictive wins', () => {
  it('lets an added deny rule override the base allow, but never the reverse', () => {
    const f = defaults();
    f.rules.push({ id: 'no-docker', when: { category: 'other_shell', argv_prefix: ['docker'] }, decide: { own: 'deny', collab: 'deny', delegate: 'deny' } });
    f.rules.push({ id: 'no-dotfiles', when: { category: 'write_in_lease', path: '**/*.sh' }, decide: { own: 'ask', collab: 'ask', delegate: 'ask' } });
    const loaded = loadPolicy(write(f));
    expect(loaded.ok).toBe(true);
    const h = harness({ policy: loaded });
    h.leases.request({ roomId: h.ctx().roomId, agent: 'codex', globs: ['src/**'], mode: 'write' });
    const env = { policy: (loaded as { policy: never }).policy, leases: h.leases, home: h.home, protectedDirs: [] };
    const decide = (action: Parameters<typeof normalize>[0]) => evaluate(loaded, normalize(action, h.ctx(), env), 'own', 'local');
    expect(decide({ kind: 'command', command: 'docker run x' })).toMatchObject({ outcome: 'deny', ruleId: 'no-docker' });
    expect(decide({ kind: 'command', command: 'make x' })).toMatchObject({ outcome: 'ask', ruleId: 'other-shell' });
    expect(decide({ kind: 'file_write', path: 'src/run.sh' })).toMatchObject({ outcome: 'ask', ruleId: 'no-dotfiles' });
    expect(decide({ kind: 'file_write', path: 'src/a.ts' })).toMatchObject({ outcome: 'allow' });
  });

  it('asks when no rule matches', () => {
    const f = defaults();
    const merge = f.rules.find((r) => r.id === 'merge')!;
    merge.when = { category: 'merge', argv_prefix: ['never-used'] };
    const loaded = loadPolicy(write(f));
    const h = harness({ policy: loaded });
    const env = { policy: (loaded as { policy: never }).policy, leases: h.leases, home: h.home, protectedDirs: [] };
    const action = normalize({ kind: 'merge', branch: 'room/x' }, h.ctx(), env);
    expect(evaluate(loaded, action, 'own', 'local')).toMatchObject({ outcome: 'ask', ruleId: 'no-rule' });
  });
});
