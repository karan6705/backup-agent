/** The board's tool list and argument schemas. */
import { describe, it, expect } from 'vitest';
import { BOARD_TOOLS, BOARD_TOOL_NAMES } from '../schemas.js';

describe('board tools', () => {
  it('are exactly the ARCHITECTURE.md list: nothing approves, merges, assigns or marks done', () => {
    expect(BOARD_TOOL_NAMES).toEqual([
      'post_message',
      'read_inbox',
      'list_tasks',
      'claim_task',
      'request_lease',
      'release_lease',
      'handoff',
      'ask_human',
      'report_done',
      'request_install',
      'route_reply',
      'propose_plan',
    ]);
    for (const name of BOARD_TOOL_NAMES) expect(name).not.toMatch(/approve|grant|merge|assign|complete|mark|admin/);
  });

  it('take no sender, role or status from the agent', () => {
    for (const name of BOARD_TOOL_NAMES) {
      const fields = Object.keys(BOARD_TOOLS[name].args.shape);
      for (const f of ['from', 'sender', 'agent', 'actor', 'role', 'status', 'as']) expect(fields, name).not.toContain(f);
    }
    expect(BOARD_TOOLS.post_message.args.safeParse({ to: 'claude', body: 'hi', from: 'grok' }).success).toBe(false);
  });

  it('limit sizes', () => {
    expect(BOARD_TOOLS.post_message.args.safeParse({ to: 'claude', body: 'x'.repeat(8_001) }).success).toBe(false);
    expect(BOARD_TOOLS.post_message.args.safeParse({ to: 'claude', body: '' }).success).toBe(false);
    expect(BOARD_TOOLS.post_message.args.safeParse({ to: 'Claude!', body: 'x' }).success).toBe(false);
    const task = { key: 't', title: 'x', owner_agent: 'codex', allowed_globs: ['src/**'], depends_on: [], acceptance_checks: [] };
    expect(BOARD_TOOLS.propose_plan.args.safeParse({ tasks: Array.from({ length: 31 }, (_, i) => ({ ...task, key: `t${i}` })) }).success).toBe(false);
    expect(BOARD_TOOLS.propose_plan.args.safeParse({ tasks: [{ ...task, id: '0192f1a2-7b3c-7d4e-8f5a-6b7c8d9e0f1a' }] }).success).toBe(false);
    expect(BOARD_TOOLS.propose_plan.args.safeParse({ tasks: [{ ...task, allowed_globs: ['/etc/**'] }] }).success).toBe(false);
  });
});
