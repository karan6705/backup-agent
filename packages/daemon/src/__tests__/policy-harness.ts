/** Shared setup for the policy tests: a store, a worktree folder, leases, approvals and the engine. */
import * as fs from 'node:fs';
import * as path from 'node:path';
import { EventStore } from '../store/event-store.js';
import { ApprovalService, type ApprovalPrompt } from '../policy/approvals.js';
import { PolicyEngine } from '../policy/engine.js';
import { loadPolicy, type LoadedPolicy, type Policy, type Trust } from '../policy/rules.js';
import type { PolicyContext } from '../policy/normalize.js';
import { LeaseManager } from '../worktrees/leases.js';
import { ROOM, tempDir } from './fixtures.js';

export function defaultPolicy(): Policy {
  const loaded = loadPolicy();
  if (!loaded.ok) throw new Error(loaded.error);
  return loaded.policy;
}

export interface Harness {
  store: EventStore;
  leases: LeaseManager;
  approvals: ApprovalService;
  engine: PolicyEngine;
  worktree: string;
  home: string;
  dataDir: string;
  ctx: (over?: Partial<PolicyContext>) => PolicyContext;
  clock: { now: () => Date; advance: (ms: number) => void };
}

export function harness(options: { policy?: LoadedPolicy; prompt?: ApprovalPrompt } = {}): Harness {
  const base = tempDir('ar-policy-');
  const dataDir = path.join(base, 'data');
  const worktree = path.join(base, 'worktree');
  const home = path.join(base, 'home');
  fs.mkdirSync(path.join(worktree, 'src'), { recursive: true });
  fs.mkdirSync(path.join(home, '.ssh'), { recursive: true });
  let t = Date.parse('2026-11-06T09:00:00.000Z');
  const clock = { now: () => new Date(t), advance: (ms: number) => void (t += ms) };
  const store = EventStore.open(path.join(dataDir, 'rooms.db'), { now: clock.now });
  const leases = new LeaseManager(store, { now: clock.now });
  const approvals = new ApprovalService(store, { now: clock.now, ...(options.prompt ? { prompt: options.prompt } : {}) });
  const engine = new PolicyEngine({
    store,
    leases,
    approvals,
    policy: options.policy ?? loadPolicy(),
    home,
    protectedDirs: [fs.realpathSync(dataDir)],
  });
  const ctx = (over: Partial<PolicyContext> = {}): PolicyContext => ({
    roomId: ROOM,
    agent: 'codex',
    engine: 'codex',
    worktree,
    trust: 'own' as Trust,
    sandboxed: false,
    origin: 'own_agent',
    causalChain: [],
    ...over,
  });
  return { store, leases, approvals, engine, worktree, home, dataDir, ctx, clock };
}
