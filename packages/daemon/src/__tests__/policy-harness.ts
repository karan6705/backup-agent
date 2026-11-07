/** Shared setup for the policy tests: a store, a worktree folder, leases, approvals and the engine. */
import * as fs from 'node:fs';
import * as path from 'node:path';
import { EventStore } from '../store/event-store.js';
import { ApprovalService, type ApprovalPrompt } from '../policy/approvals.js';
import { PolicyEngine, type AuthorizeResult, type SessionLaunch } from '../policy/engine.js';
import type { ActionInput } from '../policy/normalize.js';
import { loadPolicy, type LoadedPolicy, type Policy, type Trust } from '../policy/rules.js';
import type { PolicyContext } from '../policy/normalize.js';
import { LeaseManager } from '../worktrees/leases.js';
import { ROOM, tempDir } from './fixtures.js';

/** The policy inside a load result that must have succeeded. */
export function policyOf(loaded: LoadedPolicy): Policy {
  if (!loaded.ok) throw new Error(loaded.error);
  return loaded.policy;
}

export const defaultPolicy = (): Policy => policyOf(loadPolicy());

export interface Harness {
  store: EventStore;
  leases: LeaseManager;
  approvals: ApprovalService;
  engine: PolicyEngine;
  worktree: string;
  home: string;
  dataDir: string;
  ctx: (over?: Partial<PolicyContext>) => PolicyContext;
  /** Register a session the way the daemon would at launch, then authorize one action in it. */
  run: (action: ActionInput, over?: Partial<PolicyContext>) => Promise<AuthorizeResult>;
  /** Register one session; then runIn() sends several requests through it. */
  session: (over?: Partial<PolicyContext>) => string;
  runIn: (session: string, action: ActionInput, causalChain?: string[]) => Promise<AuthorizeResult>;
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
    now: clock.now,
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
  const session = (over: Partial<PolicyContext> = {}) => {
    const c = ctx(over);
    const launch: SessionLaunch = {
      roomId: c.roomId,
      agent: c.agent,
      ...(c.taskId !== undefined ? { taskId: c.taskId } : {}),
      engine: c.engine,
      worktree: c.worktree,
      trust: c.trust,
      sandbox: c.sandboxed ? { kind: 'codex-workspace-write', writableRoots: [c.worktree], networkAccess: false } : { kind: 'none' },
    };
    return engine.registerSession(launch);
  };
  const runIn = (id: string, action: ActionInput, causalChain: string[] = []) =>
    engine.authorize({ session: id, origin: 'own_agent', causalChain, action, vendor: { tool: 'Bash', ref: 'toolu_1' } });
  const run = (action: ActionInput, over: Partial<PolicyContext> = {}) => {
    const c = ctx(over);
    return engine.authorize({ session: session(over), origin: c.origin, causalChain: c.causalChain, action, vendor: { tool: 'Bash', ref: 'toolu_1' } });
  };
  return { store, leases, approvals, engine, worktree, home, dataDir, ctx, run, session, runIn, clock };
}
