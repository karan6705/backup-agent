/**
 * Kernel types — one state vocabulary for every run this runtime executes.
 *
 * Before this module the six orchestration modes each carried their own status
 * union (`CouncilSession.status`, `FanoutSession.status`, `UltraplanResult.status`,
 * `UltrareviewResult.status`, ultraapp's `RunMode`, `AutoloopStatus`) with no
 * overlapping vocabulary, so "is it done" had six different answers and no
 * cross-mode listing was possible. These types replace that.
 *
 * The important distinction encoded here is between *finishing* and *being
 * right*. `RunState` says whether the work stopped; `RunOutcome` says whether
 * anything checked it. A run with no acceptance contract finishes `completed` /
 * `unverified` — it says it does not know, which is not the same as success.
 */

import type { TestSnapshot } from '../verify/protected-tests.js';
import type { AcceptanceContract } from '../verify/contract.js';
import type { AgentBinding, PermissionMode } from '../types.js';

// ─── Run + node state ───────────────────────────────────────────────────────

/**
 * `completed` is entered from `running` once control runs out of nodes; a
 * verifier holds the run in `verifying` only while its checks run. A run
 * carrying a contract whose evidence is red goes to `failed`, never to
 * `completed` — that is the whole point of the state machine — and so does a
 * run that declares a run-level contract and ends without having run it.
 */
export type RunState = 'pending' | 'running' | 'awaiting_human' | 'verifying' | 'completed' | 'failed' | 'cancelled';

/**
 * Whether anything independent of the agent checked the work.
 * - `verified`   — a contract ran and every required check passed.
 * - `unverified` — no contract ran, or its verdict no longer describes the tree. We do not know.
 * - `refuted`    — a contract ran and a required check failed.
 */
export type RunOutcome = 'verified' | 'unverified' | 'refuted';

export type NodeState = 'pending' | 'running' | 'awaiting_human' | 'succeeded' | 'failed' | 'skipped' | 'cancelled';

// ─── Node specs ─────────────────────────────────────────────────────────────

export type NodeKind = 'agent' | 'verifier' | 'human_gate' | 'router' | 'subflow';

export interface NodeBase {
  id: string;
  kind: NodeKind;
  /** Explicit successor. Omitted means "the next node in `nodes` order". */
  next?: string;
  retry?: { max: number; backoffMs?: number };
  /** Wall clock for one attempt. Omitted means the kernel default. */
  timeoutMs?: number;
  /** `continue` records the failure and proceeds; `fail` ends the run. Default `fail`. */
  onFailure?: 'fail' | 'continue';
}

export interface AgentNode extends NodeBase, AgentBinding {
  kind: 'agent';
  prompt: string;
  cwd?: string;
  /** Reuse a named session across nodes; omitted means one session per attempt. */
  sessionName?: string;
  permissionMode?: PermissionMode;
  /** Standing instructions for the session, appended to its system prompt. */
  appendSystemPrompt?: string;
}

export interface VerifierNode extends NodeBase {
  kind: 'verifier';
  /** Inline contract, or `'run'` to use the workflow-level contract. */
  contract: AcceptanceContract | 'run';
  cwd?: string;
}

export interface HumanGateNode extends NodeBase {
  kind: 'human_gate';
  prompt: string;
}

/**
 * Declarative conditions only — no expression string is ever evaluated, so a
 * workflow spec that reached us from an agent cannot execute code.
 */
export type RouterCondition =
  | { type: 'always' }
  | { type: 'node_failed'; node: string }
  | { type: 'node_succeeded'; node: string }
  | { type: 'verified'; node: string }
  | { type: 'visits_lt'; node: string; n: number }
  /**
   * All of them. Added because chaining two routers does not mean AND: a router
   * whose routes all miss falls through to the next node, so a gate that failed
   * to match simply handed control to the router after it, which then matched
   * on its own. The `solve` repair loop read as "red AND budget left" and
   * behaved as "budget left".
   */
  | { type: 'and'; all: RouterCondition[] };

export interface RouterNode extends NodeBase {
  kind: 'router';
  /** First matching route wins. A route may point backwards — that is the loop. */
  routes: Array<{ when: RouterCondition; to: string }>;
  /** Taken when nothing matches. Omitted means "fall through to the next node". */
  default?: string;
}

export interface SubflowNode extends NodeBase {
  kind: 'subflow';
  workflow: string | WorkflowSpec;
}

export type NodeSpec = AgentNode | VerifierNode | HumanGateNode | RouterNode | SubflowNode;

// ─── Workflow spec ──────────────────────────────────────────────────────────

export interface WorkflowSpec {
  name: string;
  nodes: NodeSpec[];
  cwd?: string;
  /**
   * Run-level acceptance contract. When present the kernel appends an implicit
   * terminal verifier unless the spec places its own `contract: 'run'` one, and a
   * run that ends without a verdict from such a verifier fails — so `completed`
   * always means "this contract ran and passed". An outcome of `unverified` on a
   * completed run says the verdict stopped describing the tree afterwards.
   */
  contract?: AcceptanceContract;
  /** Loop bound. Exceeding it fails the run rather than spinning. Default 50. */
  maxNodeVisits?: number;
}

// ─── Persisted records ──────────────────────────────────────────────────────

export interface NodeRecord {
  id: string;
  kind: NodeKind;
  state: NodeState;
  /** Attempts of the current visit (retry counter). */
  attempts: number;
  /** Times the router has sent control here (loop counter). */
  visits: number;
  startedAt?: string;
  endedAt?: string;
  error?: string;
  /** Truncated text output; the full text lives under `nodes/<id>/` when large. */
  output?: string;
  /** Paths relative to the run directory. */
  artifacts?: string[];
  evidenceId?: string;
  /** Subflow nodes: the child run this node started, so it stays addressable. */
  childRunId?: string;
  /**
   * Mode-specific payload, checkpointed with the run.
   *
   * This is what lets the legacy per-mode shapes (`CouncilSession`,
   * `FanoutSession`, …) be projected from a run instead of held in their own
   * in-memory maps. It has to be durable for the same reason the rest of the
   * record does: a fan-out's results used to evaporate 30 minutes after it
   * finished, because the only copy was in a `Map`.
   */
  data?: unknown;
}

/** Advisory only. A vote is recorded, never used as a termination condition. */
export interface ConsensusVote {
  agent: string;
  round: number;
  vote: boolean;
  source: 'strict' | 'variant' | 'none';
}

export interface RunRecord {
  runId: string;
  workflow: string;
  spec: WorkflowSpec;
  state: RunState;
  outcome: RunOutcome;
  cwd: string;
  createdAt: string;
  updatedAt: string;
  endedAt?: string;
  currentNode?: string;
  nodes: Record<string, NodeRecord>;
  error?: string;
  /** Evidence bundle id of the terminal verifier, when one ran. */
  evidenceId?: string;
  /** `git rev-parse HEAD` captured at run start, when cwd is a repo. */
  baseSha?: string;
  /**
   * The test files and test configuration as the run found them, for the
   * protected-tests check. Taken only when the run-level contract or a
   * verifier's inline contract has a `command` check and does not set
   * `protectTests: false`, or the spec has a subflow (`needsTestSnapshot`). A
   * subflow child uses its parent's, when the parent has one.
   */
  baseTests?: TestSnapshot;
  /** Recorded for the record. Never consulted to decide completion. */
  consensusVotes?: ConsensusVote[];
  costUsd?: number;
  /**
   * Why the outcome is what it is, when that needs saying — chiefly when a
   * passing verdict was downgraded because the tree moved after the check.
   */
  outcomeReason?: string;
  /**
   * The verdict currently in force: which node produced it, and the tree digest
   * at that moment. Compared against the tree when the run ends, so evidence
   * overtaken by later edits cannot keep standing as `verified`.
   */
  verdict?: {
    node: string;
    evidenceId: string;
    treeFingerprint?: string;
    /** Where that digest was taken — a verifier may declare its own cwd. */
    fingerprintCwd?: string;
    sideEffectSeq: number;
  };
  /**
   * Count of node results absorbed from kinds that can touch the workspace —
   * every kind but `verifier`, `router` and `human_gate` (`SIDE_EFFECT_KINDS` in
   * the engine). Compared against the value stored on the verdict, so the
   * kernel knows whether anything ran after the checks at all.
   */
  sideEffectSeq?: number;
}

// ─── Events ─────────────────────────────────────────────────────────────────

export type KernelEvent =
  | { ts: string; type: 'run_created'; runId: string; workflow: string }
  | { ts: string; type: 'run_state'; state: RunState; outcome?: RunOutcome; error?: string }
  | { ts: string; type: 'node_state'; node: string; state: NodeState; attempt?: number; error?: string }
  | { ts: string; type: 'node_output'; node: string; text: string }
  | { ts: string; type: 'steer'; node: string; text: string }
  /** A node finished holding `count` steers, taken in the order they were logged. */
  | { ts: string; type: 'steer_consumed'; node: string; count: number }
  | { ts: string; type: 'evidence'; node: string; evidenceId: string; passed: boolean }
  | { ts: string; type: 'log'; level: 'info' | 'warn' | 'error'; message: string };

export const TERMINAL_RUN_STATES: readonly RunState[] = ['completed', 'failed', 'cancelled'];

export function isTerminalRunState(s: RunState): boolean {
  return TERMINAL_RUN_STATES.includes(s);
}
