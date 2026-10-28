/**
 * Built-in workflows.
 *
 * These are ordinary `WorkflowSpec`s — the same thing a caller can hand to
 * `workflow_start` — so the built-ins are not privileged over anything a user
 * writes. Each is a builder rather than a constant because they all need the
 * caller's task, agents, and cwd.
 */

import type { AcceptanceContract } from '../../verify/contract.js';
import type { AgentNode, WorkflowSpec } from '../types.js';

export interface CommonArgs {
  task: string;
  cwd?: string;
  contract?: AcceptanceContract;
}

/** Which engine and model an agent node runs on. */
export interface AgentChoice {
  engine?: AgentNode['engine'];
  model?: string;
  acpAgent?: string;
}

export interface SolveArgs extends CommonArgs {
  /** Engine/model that investigates the task before anything is written. */
  triage?: AgentChoice;
  /** Engine/model that does the implementation. */
  implementer?: AgentChoice;
  /** Ask a human before writing anything. */
  humanGate?: boolean;
  /** How many repair attempts the router allows. Default 3. */
  maxRepairs?: number;
}

/**
 * The flagship: triage → (gate) → implement → verify → repair-until-green.
 *
 * The repair loop is the part that needs the kernel rather than a prompt: the
 * router sends control back to the implementer while the verifier is red and the
 * visit budget holds, and the run cannot leave in `completed` unless the last
 * verification passed.
 */
export function solveWorkflow(args: SolveArgs): WorkflowSpec {
  const maxRepairs = args.maxRepairs ?? 3;
  const nodes: WorkflowSpec['nodes'] = [
    {
      id: 'triage',
      kind: 'agent',
      prompt: `Investigate this task and report what you found. Do not change any files yet.\n\n${args.task}`,
      engine: args.triage?.engine,
      model: args.triage?.model,
      acpAgent: args.triage?.acpAgent,
      permissionMode: 'plan',
      cwd: args.cwd,
    },
  ];

  if (args.humanGate) {
    nodes.push({ id: 'approve', kind: 'human_gate', prompt: `Approve the plan for: ${args.task}` });
  }

  nodes.push({
    id: 'implement',
    kind: 'agent',
    prompt: args.task,
    engine: args.implementer?.engine,
    model: args.implementer?.model,
    acpAgent: args.implementer?.acpAgent,
    cwd: args.cwd,
    // A failed implementation attempt still goes to the verifier, so the
    // evidence bundle records what was actually wrong rather than just "the
    // agent errored".
    onFailure: 'continue',
  });

  nodes.push({ id: 'verify', kind: 'verifier', contract: 'run', cwd: args.cwd, onFailure: 'continue' });

  // Loop back only while the verifier is red AND there is repair budget left.
  // The `visits_lt` guard is what stops this becoming an infinite retry; the
  // kernel's visit bound is the backstop, not the mechanism.
  //
  // One router, not two chained ones. Chaining does not mean AND: a router
  // whose routes all miss falls through to the NEXT node, so on a green verify
  // the red-check missed, control fell into the budget check, and that matched
  // on its own — measured, a first-try green run made four implement passes
  // instead of one, each of which could also edit a tree the verifier had
  // already signed off.
  nodes.push({
    id: 'repair-gate',
    kind: 'router',
    routes: [
      {
        when: {
          type: 'and',
          all: [
            { type: 'node_failed', node: 'verify' },
            { type: 'visits_lt', node: 'implement', n: maxRepairs + 1 },
          ],
        },
        to: 'implement',
      },
    ],
    // Budget spent and still red: fall through, leaving the failed verdict to
    // decide the run.
  });

  // No second verifier at the end: the last `verify` visit already produced the
  // run's verdict, and re-running a contract that shells out to a test suite
  // would double the most expensive part of the run to learn nothing new.
  return {
    name: 'solve',
    cwd: args.cwd,
    contract: args.contract,
    // Each repair pass revisits implement / verify / the router once. The
    // router's own `visits_lt` guard is the real budget; this is the backstop.
    maxNodeVisits: maxRepairs + 3,
    nodes,
  };
}

export type TemplateName = 'solve';

export const TEMPLATE_NAMES: readonly TemplateName[] = ['solve'];
