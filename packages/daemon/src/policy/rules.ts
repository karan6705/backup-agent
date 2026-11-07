/**
 * The policy rules file: versioned YAML, validated by zod. A file that is
 * missing, unreadable or invalid in any way yields a policy that denies
 * everything; there is no permissive fallback.
 */

import * as fs from 'node:fs';
import { fileURLToPath } from 'node:url';
import { RepoGlob, TrustLevel } from '@agent-rooms/protocol';
import { parse } from 'yaml';
import { z } from 'zod';
import type { CommandLists } from './commands.js';

export const CATEGORIES = [
  'plan_execute',
  'write_in_lease',
  'write_outside_lease',
  'read_inside',
  'read_outside',
  'read_only_shell',
  'other_shell',
  'package_install',
  'network',
  'dangerous',
  'secret',
  'merge',
  'push',
  'mcp',
  'board',
] as const;
export type Category = (typeof CATEGORIES)[number];

/** Categories no rule may auto-allow, at any trust level. */
export const NEVER_ALLOW: ReadonlySet<Category> = new Set([
  'plan_execute',
  'write_outside_lease',
  'other_shell',
  'package_install',
  'network',
  'dangerous',
  'secret',
  'merge',
  'push',
]);

/** Categories whose approval may be granted once per room (the matrix's package install and network row). */
export const ROOM_GRANTABLE: ReadonlySet<Category> = new Set(['package_install', 'network']);

export const OUTCOMES = ['allow', 'ask', 'ask_typed', 'deny'] as const;
export type Outcome = (typeof OUTCOMES)[number];
export type Trust = z.infer<typeof TrustLevel>;

const Outcome = z.enum(OUTCOMES);
const Word = z.string().min(1).max(128);
const CommandList = z.array(z.array(Word).min(1).max(8)).max(512);

const Rule = z
  .strictObject({
    id: z.string().regex(/^[a-z0-9][a-z0-9-]{0,63}$/, 'rule id must be lower-case words joined by hyphens'),
    description: z.string().max(500).optional(),
    when: z.strictObject({
      category: z.enum(CATEGORIES),
      /** The command must start with these words (the first compared by name). */
      argv_prefix: z.array(Word).min(1).max(8).optional(),
      /** The path, relative to the worktree, must match this glob. */
      path: RepoGlob.optional(),
      /** The network host, lower case. */
      host: z.string().regex(/^[a-z0-9.-]{1,253}$/).optional(),
    }),
    decide: z.strictObject({ own: Outcome, collab: Outcome, delegate: Outcome }),
    room_grant: z.array(TrustLevel).max(3).optional(),
  })
  .superRefine((rule, ctx) => {
    const category = rule.when.category;
    for (const trust of ['own', 'collab', 'delegate'] as const) {
      if (rule.decide[trust] === 'allow' && NEVER_ALLOW.has(category)) {
        ctx.addIssue({ code: 'custom', path: ['decide', trust], message: `${category} can never be allowed automatically` });
      }
    }
    for (const trust of rule.room_grant ?? []) {
      if (!ROOM_GRANTABLE.has(category)) {
        ctx.addIssue({ code: 'custom', path: ['room_grant'], message: `${category} approvals cannot be granted for a whole room` });
      } else if (rule.decide[trust] !== 'ask') {
        ctx.addIssue({ code: 'custom', path: ['room_grant'], message: `a room grant needs an ask decision for ${trust}` });
      }
    }
  });
export type Rule = z.infer<typeof Rule>;

export const PolicyFile = z
  .strictObject({
    version: z.literal(1),
    commands: z.strictObject({
      read_only: CommandList,
      test_runners: CommandList,
      package_installers: CommandList,
      network: CommandList,
      push: CommandList,
      secrets: CommandList,
      shells: z.array(Word).min(1).max(128),
      privilege: z.array(Word).min(1).max(32),
    }),
    files: z.strictObject({
      secret: z.array(RepoGlob).max(256),
      public: z.array(RepoGlob).max(256),
    }),
    rules: z.array(Rule).min(1).max(1000),
  })
  .superRefine((file, ctx) => {
    const ids = new Set<string>();
    for (const [i, rule] of file.rules.entries()) {
      if (ids.has(rule.id)) ctx.addIssue({ code: 'custom', path: ['rules', i, 'id'], message: `duplicate rule id ${rule.id}` });
      ids.add(rule.id);
    }
    const covered = new Set(file.rules.map((r) => r.when.category));
    const missing = CATEGORIES.filter((c) => !covered.has(c));
    if (missing.length > 0) ctx.addIssue({ code: 'custom', path: ['rules'], message: `no rule covers: ${missing.join(', ')}` });
  });
export type PolicyFile = z.infer<typeof PolicyFile>;

export interface Policy {
  version: 1;
  file: string;
  commands: CommandLists;
  secretFiles: string[];
  publicFiles: string[];
  rules: Rule[];
}

export type LoadedPolicy = { ok: true; policy: Policy } | { ok: false; file: string; error: string };

export const DEFAULT_POLICY_FILE = fileURLToPath(new URL('../../policy/default-rules.yaml', import.meta.url));

/** Parse and validate a rules file. Never throws: a failure is returned, and the engine then denies everything. */
export function loadPolicy(file: string = DEFAULT_POLICY_FILE): LoadedPolicy {
  try {
    // No aliases: a rules file has no use for them, and they are how YAML bombs are built.
    const raw: unknown = parse(fs.readFileSync(file, 'utf8'), { maxAliasCount: 0, uniqueKeys: true, prettyErrors: false });
    const result = PolicyFile.safeParse(raw);
    if (!result.success) {
      const issues = result.error.issues.map((i) => `${i.path.join('.') || '(root)'}: ${i.message}`);
      return { ok: false, file, error: issues.slice(0, 10).join('; ') };
    }
    const f = result.data;
    return {
      ok: true,
      policy: {
        version: f.version,
        file,
        commands: {
          readOnly: f.commands.read_only,
          testRunners: f.commands.test_runners,
          packageInstallers: f.commands.package_installers,
          network: f.commands.network,
          push: f.commands.push,
          secrets: f.commands.secrets,
          shells: f.commands.shells,
          privilege: f.commands.privilege,
        },
        secretFiles: f.files.secret,
        publicFiles: f.files.public,
        rules: f.rules,
      },
    };
  } catch (err) {
    return { ok: false, file, error: err instanceof Error ? err.message : String(err) };
  }
}
