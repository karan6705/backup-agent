/**
 * Starting one agent for chat mode, per vendor, and checking whether it can
 * start at all (installed, signed in or has a key). Every check uses the
 * vendor's own status command or our keychain; no credential file is read.
 */

import { execFile } from 'node:child_process';
import * as fs from 'node:fs';
import { promisify } from 'node:util';
import { codexAccountKind, findOnPath, type AgentAdapter } from '@agent-rooms/adapters';
import type { AgentVendor } from '@agent-rooms/protocol';
import { hasLogin, type Daemon } from '../daemon.js';
import { disabledReason } from '../features.js';
import { startAcpAgent } from '../agents/acp.js';
import { startClaudeAgent } from '../agents/claude.js';
import { startCodexAgent } from '../agents/codex.js';
import type { LaunchedAgent } from '../agents/launch.js';

const run = promisify(execFile);

export interface ChatLaunch {
  roomId: string;
  agent: string;
  vendor: AgentVendor;
  worktree: string;
  instructions: string;
  /** The room's planner joins the board as planner (it alone may propose a plan). */
  boardRole?: 'planner' | 'worker';
}

export type ChatStarter = (daemon: Daemon, launch: ChatLaunch) => Promise<LaunchedAgent<AgentAdapter>>;

export type Readiness = { state: 'ready' } | { state: 'needs_login' | 'not_installed' | 'unavailable' | 'disabled'; problem: string };

const hasKey = (daemon: Daemon, name: 'openai' | 'google' | 'xai') => {
  try {
    return daemon.keys.has(name);
  } catch {
    return false;
  }
};

async function codexSignedIn(daemon: Daemon): Promise<boolean> {
  if (!daemon.features.subscription.codex || !fs.existsSync(daemon.codexHome)) return false;
  return (await codexAccountKind({ home: daemon.codexHome }).catch(() => 'none')) === 'chatgpt';
}

/** Claude's own status command; only `loggedIn` is read from its answer. */
async function claudeSignedIn(bin: string): Promise<boolean> {
  try {
    const { stdout } = await run(bin, ['auth', 'status', '--json'], { timeout: 15_000, maxBuffer: 64 * 1024 });
    return (JSON.parse(stdout) as { loggedIn?: unknown }).loggedIn === true;
  } catch {
    return false;
  }
}

/** Whether a vendor can start for chat on this Mac right now. */
export async function chatReadiness(daemon: Daemon, vendor: AgentVendor): Promise<Readiness> {
  const disabled = disabledReason(vendor);
  if (disabled) return { state: 'disabled', problem: disabled };
  const bin = findOnPath(vendor);
  if (!bin) return { state: 'not_installed', problem: `${vendor} is not installed` };
  switch (vendor) {
    case 'claude':
      return (await claudeSignedIn(bin)) ? { state: 'ready' } : { state: 'needs_login', problem: 'Claude is not signed in. Run claude and sign in.' };
    case 'codex':
      return (await codexSignedIn(daemon)) || hasKey(daemon, 'openai')
        ? { state: 'ready' }
        : { state: 'needs_login', problem: 'Codex needs a ChatGPT sign-in or an OpenAI key.' };
    case 'agy':
    case 'gemini':
      return hasKey(daemon, 'google') ? { state: 'ready' } : { state: 'needs_login', problem: 'Needs a Google AI Studio key.' };
    case 'grok':
      return hasKey(daemon, 'xai') || hasLogin(daemon.dataDir, 'grok') ? { state: 'ready' } : { state: 'needs_login', problem: 'Grok needs a sign-in or an xAI key.' };
    case 'opencode':
      return { state: 'unavailable', problem: 'OpenCode chat needs a provider setting (comes with onboarding).' };
  }
}

/** The real starter: read-only launches, each vendor in its most restricted working mode. */
export const startChatAgent: ChatStarter = async (daemon, l) => {
  const disabled = disabledReason(l.vendor);
  if (disabled) throw new Error(`${l.agent}: ${disabled}`);
  const base = { roomId: l.roomId, agent: l.agent, worktree: l.worktree, instructions: l.instructions, readOnly: true, boardDelivery: false, ...(l.boardRole ? { boardRole: l.boardRole } : {}) };
  switch (l.vendor) {
    case 'claude':
      // Claude's own plan mode refuses edits; our policy refuses them too.
      return startClaudeAgent(daemon, { ...base, mode: 'plan' });
    case 'codex': {
      // No write leases: codex's profile is read-only apart from its session temp folder.
      const signedIn = await codexSignedIn(daemon);
      if (!signedIn && !hasKey(daemon, 'openai')) throw new Error('Codex needs a ChatGPT sign-in or an OpenAI key');
      return startCodexAgent(daemon, { ...base, auth: signedIn ? 'subscription' : 'apiKey' });
    }
    case 'agy':
    case 'gemini':
      return startAcpAgent(daemon, { ...base, vendor: l.vendor, auth: 'apiKey' });
    case 'grok':
      return startAcpAgent(daemon, { ...base, vendor: 'grok', auth: hasKey(daemon, 'xai') ? 'apiKey' : 'subscription' });
    case 'opencode':
      throw new Error('OpenCode chat needs a provider setting, which comes with onboarding');
  }
};

/** A task agent: writes allowed inside its task's write leases, board messages delivered at turn boundaries. */
export interface WorkLaunch extends ChatLaunch {
  taskId: string;
}

export type WorkStarter = (daemon: Daemon, launch: WorkLaunch) => Promise<LaunchedAgent<AgentAdapter>>;

/**
 * The real task starter (the dispatcher's). Each vendor in its working mode
 * that still asks: Claude in `default` (our PreToolUse hook decides every
 * call), Codex with write entries only for the task's leases (granted before
 * this runs), ACP agents in their default mode. Never a bypass mode.
 */
export const startWorkAgent: WorkStarter = async (daemon, l) => {
  const disabled = disabledReason(l.vendor);
  if (disabled) throw new Error(`${l.agent}: ${disabled}`);
  const base = { roomId: l.roomId, agent: l.agent, taskId: l.taskId, worktree: l.worktree, instructions: l.instructions, boardRole: 'worker' as const };
  switch (l.vendor) {
    case 'claude':
      return startClaudeAgent(daemon, { ...base, mode: 'manual' });
    case 'codex': {
      const signedIn = await codexSignedIn(daemon);
      if (!signedIn && !hasKey(daemon, 'openai')) throw new Error('Codex needs a ChatGPT sign-in or an OpenAI key');
      return startCodexAgent(daemon, { ...base, auth: signedIn ? 'subscription' : 'apiKey' });
    }
    case 'agy':
    case 'gemini':
      return startAcpAgent(daemon, { ...base, vendor: l.vendor, auth: 'apiKey' });
    case 'grok':
      return startAcpAgent(daemon, { ...base, vendor: 'grok', auth: hasKey(daemon, 'xai') ? 'apiKey' : 'subscription' });
    case 'opencode':
      throw new Error('OpenCode needs a provider setting, which comes with onboarding');
  }
};
