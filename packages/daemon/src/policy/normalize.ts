/**
 * Turning what an agent asked for into one normalized action: a category
 * from the approval matrix, the exact subject (argv, real path, host and
 * port), and a key over both. Room grants match that key and nothing
 * broader. Built-in guards that no rules file can loosen resolve to the
 * `forbidden` category here.
 */

import { createHash } from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { canonicalJson, type ActionClass, type ToolAction } from '@agent-rooms/protocol';
import type { LeaseManager } from '../worktrees/leases.js';
import { analyzeCommand, DANGEROUS_FLAGS, type CommandAnalysis } from './commands.js';
import { isAgentConfigPath, isAgentInstructionPath, isCredentialPath, isDependencyPath, isSecretFile, resolvePath } from './paths.js';
import type { Category, Policy, Trust } from './rules.js';

/** The Team Board tool agents use to ask for a package install. */
export const INSTALL_TOOL = 'request_install';

export interface PolicyContext {
  roomId: string;
  agent: string;
  taskId?: string;
  engine: 'claude' | 'codex' | 'acp';
  /** Real path of the agent's worktree. */
  worktree: string;
  trust: Trust;
  /**
   * The agent's vendor sandbox confines its commands to the worktree. The
   * engine derives this from the daemon's own launch record (sandboxActive),
   * never from a request.
   */
  sandboxed: boolean;
  origin: 'own_agent' | 'remote_agent';
  causalChain: string[];
}

/** What an adapter reports; the shared shape lives in the protocol package. */
export type ActionInput = ToolAction;

export interface NormalizedAction {
  category: Category | 'forbidden';
  /** The built-in guard behind a `forbidden` action. */
  guard?: string;
  reason: string;
  actionClass: ActionClass;
  /** What the action touches, exactly. The key is computed over this and the category. */
  subject: Record<string, string | number | string[]>;
  key: string;
  /** What the approval card shows. Agent-influenced text: render it as untrusted. */
  display: string;
  cwd: string;
  paths?: string[];
  /** Every command's words, for argv_prefix rules. */
  commands?: string[][];
  /** Worktree-relative path, for path rules. */
  relative?: string;
  host?: string;
  leaseId?: string;
}

export interface NormalizeEnv {
  policy: Policy;
  leases: LeaseManager;
  home: string;
  /** Folders no agent may touch at all, such as the daemon's data folder. */
  protectedDirs: string[];
}

const DEFAULT_PORTS: Record<string, number> = { 'http:': 80, 'https:': 443, 'ws:': 80, 'wss:': 443, 'ssh:': 22, 'git:': 9418, 'ftp:': 21 };

function isInside(child: string, parent: string): boolean {
  const rel = path.relative(parent, child);
  return rel === '' || (rel !== '..' && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel));
}

type Unkeyed = Omit<NormalizedAction, 'key'>;
const finish = (partial: Unkeyed): Unkeyed => partial;

/**
 * Normalize an action. Its key covers the agent, the category and the exact
 * subject, so a room grant never carries over to another agent or a
 * different action.
 */
export function normalize(action: ActionInput, ctx: PolicyContext, env: NormalizeEnv): NormalizedAction {
  const unkeyed = classify(action, ctx, env);
  const key = createHash('sha256')
    .update(canonicalJson({ agent: ctx.agent, category: unkeyed.category, subject: unkeyed.subject }))
    .digest('hex');
  return { ...unkeyed, key };
}

function classify(action: ActionInput, ctx: PolicyContext, env: NormalizeEnv): Unkeyed {
  const worktree = ctx.worktree;
  // Deny-then-allow: the worktrees folder is protected as a whole, this session's own worktree is not.
  const protectedReal = (real: string) => !isInside(real, worktree) && env.protectedDirs.some((d) => isInside(real, d));

  switch (action.kind) {
    case 'command': {
      const display = Array.isArray(action.command) ? action.command.join(' ') : (action.command as string);
      const cwdVerdict = resolvePath(worktree, action.cwd ?? '.');
      const cwd = cwdVerdict.ok ? cwdVerdict.real : worktree;
      const base = { actionClass: 'shell' as ActionClass, display, cwd };
      const subject = {
        command: Array.isArray(action.command) ? [...action.command] : (action.command as string),
        cwd: cwdVerdict.ok && cwdVerdict.relative !== undefined ? cwdVerdict.relative : cwd,
      };
      const a = analyzeCommand(action.command, env.policy.commands, { worktree, cwd });
      const result = (category: Category, reason: string, actionClass: ActionClass = 'shell') =>
        finish({ ...base, actionClass, category, reason, subject: a.simple ? { argv: a.argv!, cwd: subject.cwd } : subject, commands: a.commands });

      const danger = DANGEROUS_FLAGS.find((f) => a.flags.has(f));
      if (danger) return result('dangerous', `command flagged: ${danger.replace(/_/g, ' ')}`);
      const touched = touchedFiles(a, cwd, env.home);
      if (touched.some((p) => isCredentialPath(p, env.home) || protectedReal(p))) {
        return result('dangerous', 'command names a credential file or the daemon data folder', 'secret');
      }
      if (touched.some((p) => isAgentConfigPath(p, worktree, env.home))) {
        return result('dangerous', 'command names an agent settings file (.claude, .mcp.json and the like)');
      }
      if (touched.some((p) => isAgentInstructionPath(p, worktree))) {
        return result('dangerous', 'command names an agent instruction file (CLAUDE.md, AGENTS.md and the like)');
      }
      if (a.kind === 'push') return result('push', 'push, publish or deploy', 'push');
      const secretFile = touched.some((p) => {
        const rel = isInside(p, worktree) ? path.relative(worktree, p).split(path.sep).join('/') : undefined;
        return rel !== undefined && rel !== '' && isSecretFile(rel, env.policy.secretFiles, env.policy.publicFiles);
      });
      if (a.kind === 'secret' || secretFile) return result('secret', 'reads environment variables, a keychain or a secret file', 'secret');
      if (a.kind === 'package_install') {
        // The daemon runs installs itself, from typed fields, in its own sandbox (installs/): never an agent's command.
        return finish({
          ...base,
          actionClass: 'package_install',
          category: 'forbidden',
          guard: 'agent-package-install',
          reason: `agents do not run package managers; ask with the Team Board's ${INSTALL_TOOL} tool (npm), and the daemon installs it after the owner approves`,
          subject: a.simple ? { argv: a.argv!, cwd: subject.cwd } : subject,
          commands: a.commands,
        });
      }
      if (a.kind === 'network') return result('network', 'reaches the network', 'network');
      if (!cwdVerdict.ok || !cwdVerdict.inside) return result('other_shell', 'runs outside the worktree');
      if (a.simple && touched.some((p) => !isInside(p, worktree))) {
        return result('other_shell', 'names a path that resolves outside the worktree');
      }
      if (a.simple && a.kind === 'read_only') return result('read_only_shell', 'read-only command');
      if (a.simple && a.kind === 'test_runner') {
        return ctx.sandboxed
          ? result('read_only_shell', 'test runner inside the vendor sandbox')
          : result('other_shell', 'test runner runs agent-written code and no vendor sandbox is on');
      }
      if (a.flags.has('symlink')) return result('other_shell', 'creates a symlink');
      return result('other_shell', a.simple ? 'not on the read-only list' : 'not a single simple command');
    }

    case 'file_write':
    case 'file_read':
    case 'symlink': {
      const write = action.kind !== 'file_read';
      const actionClass: ActionClass = write ? 'file_write' : 'file_read';
      const display = action.kind === 'symlink' ? `symlink ${action.path} -> ${action.target}` : action.path;
      const base = { actionClass, display, cwd: worktree };
      const v = resolvePath(worktree, action.path, action.cwd ? path.resolve(worktree, action.cwd) : worktree);
      if (!v.ok) {
        if (!write && v.rule === 'git-internals') {
          return finish({ ...base, category: 'read_inside', reason: 'reads git metadata', subject: { path: action.path } });
        }
        if (!write && v.rule === 'symlink-escape') {
          return finish({ ...base, category: 'read_outside', reason: 'a symlink leads outside the worktree', subject: { path: action.path } });
        }
        return finish({ ...base, category: 'forbidden', guard: v.rule, reason: v.reason, subject: { path: action.path } });
      }
      const subject = { op: action.kind, path: v.real, ...(action.kind === 'symlink' ? { target: action.target } : {}) };
      const extra = { paths: [v.real], ...(v.relative !== undefined ? { relative: v.relative } : {}) };
      const result = (category: Category | 'forbidden', reason: string, more: Partial<NormalizedAction> = {}) =>
        finish({ ...base, ...extra, ...more, category, reason, subject });

      if (protectedReal(v.real)) return result('forbidden', 'the daemon data folder is off limits', { guard: 'daemon-data' });
      if (write && isAgentConfigPath(v.real, worktree, env.home)) {
        return result('forbidden', 'agents never change agent settings (.claude, .mcp.json and the like)', { guard: 'agent-config' });
      }
      if (write && isAgentInstructionPath(v.real, worktree)) {
        return result('forbidden', 'agents never write instruction files (CLAUDE.md, AGENTS.md and the like)', {
          guard: 'agent-instructions',
        });
      }
      if (write && v.inside && v.relative !== undefined && isDependencyPath(v.relative)) {
        return result('forbidden', 'agents never write into installed dependencies (node_modules, .venv and the like); package managers do', {
          guard: 'dependency-folder',
        });
      }
      if (isCredentialPath(v.real, env.home)) return result('dangerous', 'a credential file', { actionClass: 'secret' });
      if (v.inside && v.relative && isSecretFile(v.relative, env.policy.secretFiles, env.policy.publicFiles)) {
        return result('secret', 'a secret file', { actionClass: 'secret' });
      }
      if (action.kind === 'symlink') return result('other_shell', 'creates a symlink');
      if (!write) return result(v.inside ? 'read_inside' : 'read_outside', v.inside ? 'inside the worktree' : 'outside the worktree');
      if (!v.inside || v.relative === undefined) return result('write_outside_lease', 'outside the worktree');
      const lease = env.leases.covering({ roomId: ctx.roomId, agent: ctx.agent, taskId: ctx.taskId, path: v.relative, mode: 'write' });
      return lease
        ? result('write_in_lease', `inside lease ${lease.leaseId}`, { leaseId: lease.leaseId })
        : result('write_outside_lease', 'no write lease of this agent covers the path');
    }

    case 'network': {
      let url: URL;
      try {
        url = new URL(action.url);
      } catch {
        return finish({
          category: 'dangerous',
          reason: 'network address could not be read',
          actionClass: 'network',
          subject: { url: action.url },
          display: action.url,
          cwd: worktree,
        });
      }
      const host = url.hostname.toLowerCase().replace(/\.$/, '');
      const port = url.port ? Number(url.port) : (DEFAULT_PORTS[url.protocol] ?? 0);
      return finish({
        category: 'network',
        reason: `connects to ${host}:${port}`,
        actionClass: 'network',
        subject: { scheme: url.protocol.replace(/:$/, ''), host, port },
        display: `${url.protocol}//${host}:${port}${url.pathname}`,
        cwd: worktree,
        host,
      });
    }

    case 'secret':
      return finish({ category: 'secret', reason: 'secret access', actionClass: 'secret', subject: { name: action.name }, display: action.name, cwd: worktree });
    case 'plan_execute':
      return finish({ category: 'plan_execute', reason: 'run an approved plan', actionClass: 'other', subject: { plan: action.planId }, display: `plan ${action.planId}`, cwd: worktree });
    case 'merge':
      return finish({ category: 'merge', reason: 'merge to the integration branch', actionClass: 'merge', subject: { branch: action.branch }, display: `merge ${action.branch}`, cwd: worktree });
    case 'push':
      return finish({ category: 'push', reason: 'push, deploy or open a PR', actionClass: 'push', subject: { target: action.target }, display: action.target, cwd: worktree });
    case 'unreadable_command':
      return finish({
        category: 'dangerous',
        reason: 'a shell command the adapter could not read; it needs a typed confirmation',
        actionClass: 'shell',
        subject: { tool: action.tool },
        display: action.tool,
        cwd: worktree,
      });
    case 'other_tool':
      return finish({
        category: 'other_shell',
        reason: `a tool the policy does not know (${action.tool.slice(0, 64)}); never automatic`,
        actionClass: 'other',
        subject: { tool: action.tool },
        display: action.tool,
        cwd: worktree,
      });
    case 'board':
      return finish({
        category: 'board',
        reason: 'a Team Board tool: the board binds the sender and only the coordinator grants requests',
        actionClass: 'mcp',
        subject: { tool: action.tool },
        display: `team board: ${action.tool.slice(0, 64)}`,
        cwd: worktree,
      });
    case 'package_install': {
      const spec = action.name ? `${action.name}${action.version ? `@${action.version}` : ''}` : "the project's dependencies";
      const subject = {
        manager: action.manager,
        name: action.name ?? '',
        version: action.version ?? '',
        registry: action.registry,
        scripts_state: action.scriptsState ?? 'none',
      };
      return action.scripts
        ? finish({
            category: 'dangerous',
            reason: 'runs install scripts: code from the registry runs on this machine (in the installer sandbox)',
            actionClass: 'package_install',
            subject: { ...subject, scripts: 'run' },
            display: `npm: run install scripts for ${spec}`,
            cwd: worktree,
          })
        : finish({
            category: 'package_install',
            reason: 'installs packages (the daemon runs npm, scripts off)',
            actionClass: 'package_install',
            subject,
            display: `npm install ${spec} from ${action.registry}`,
            cwd: worktree,
          });
    }
    case 'mcp':
      return finish({ category: 'mcp', reason: 'MCP tool', actionClass: 'mcp', subject: { server: action.server, tool: action.tool }, display: `${action.server}.${action.tool}`, cwd: worktree });
  }
}

/** The real path when it exists, else the path as given. */
function realOrSelf(p: string): string {
  try {
    return fs.realpathSync(p);
  } catch {
    return p;
  }
}

/** Real paths of every argument that could be a file, `~` expanded. Best effort, for spotting secrets and escapes. */
function touchedFiles(a: CommandAnalysis, cwd: string, home: string): string[] {
  const out: string[] = [];
  for (const words of a.commands) {
    for (const w of words.slice(1)) {
      const value = w.startsWith('-') && w.includes('=') ? w.slice(w.indexOf('=') + 1) : w;
      if (value.startsWith('-') || value === '') continue;
      const expanded = value === '~' ? home : value.startsWith('~/') ? path.join(home, value.slice(2)) : value;
      out.push(realOrSelf(path.resolve(cwd, expanded)));
    }
  }
  return out;
}
