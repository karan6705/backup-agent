import { describe, it, expect } from 'vitest';
import { EventInput, StoredEvent } from '../events.js';
import { canonicalJson, eventHash, GENESIS_HASH } from '../canonical.js';
import { uuidv7 } from '../ids.js';

const room = '0192f1a2-7b3c-7d4e-8f5a-6b7c8d9e0f1a';
const owner = { kind: 'human', id: 'owner' } as const;
const coordinator = { kind: 'coordinator', id: 'coordinator' } as const;
const codex = { kind: 'agent', id: 'codex' } as const;
const reqId = '0192f1a2-7b3c-7d4e-9f5a-6b7c8d9e0f1b';
const taskId = '0192f1a2-7b3c-7d4e-af5a-6b7c8d9e0f1c';

const message = {
  room_id: room,
  type: 'message',
  origin: 'own_agent',
  actor: codex,
  causal_chain: [],
  payload: { kind: 'board', from: 'codex', to: 'claude', body: 'the API is at /api/todos' },
};

const decision = {
  room_id: room,
  type: 'decision',
  origin: 'owner',
  actor: coordinator,
  causal_chain: [reqId],
  payload: { request_id: reqId, outcome: 'ask', rule_id: 'package-install', reason: 'r', trust: 'own', taint: 'local' },
};

const approval = (action: string, actor: object, origin = 'owner') => ({
  room_id: room,
  type: 'approval',
  origin,
  actor,
  causal_chain: [reqId],
  payload: { action, request_id: reqId, expires_at: '2026-10-28T12:15:00.000Z', scope: 'once' },
});

describe('EventInput', () => {
  it('accepts a board message from an agent', () => {
    expect(EventInput.safeParse(message).success).toBe(true);
  });

  it('rejects unknown keys at every level', () => {
    expect(EventInput.safeParse({ ...message, extra: 1 }).success).toBe(false);
    expect(EventInput.safeParse({ ...message, payload: { ...message.payload, action: 'merge' } }).success).toBe(false);
  });

  it('rejects a body over 32 KiB', () => {
    const big = { ...message, payload: { ...message.payload, body: 'x'.repeat(32_769) } };
    expect(EventInput.safeParse(big).success).toBe(false);
  });

  it('rejects an origin that does not match the actor', () => {
    expect(EventInput.safeParse({ ...message, origin: 'owner' }).success).toBe(false);
    expect(EventInput.safeParse({ ...message, actor: owner, origin: 'remote_user' }).success).toBe(false);
  });

  it('rejects a repeated or malformed causal chain entry', () => {
    expect(EventInput.safeParse({ ...message, causal_chain: [reqId, reqId] }).success).toBe(false);
    expect(EventInput.safeParse({ ...message, causal_chain: ['not-a-uuid'] }).success).toBe(false);
  });
});

// Rule 5: no agent decides, approves its own action, or grants a lease.
describe('authority', () => {
  it('lets only the coordinator record a decision', () => {
    expect(EventInput.safeParse(decision).success).toBe(true);
    expect(EventInput.safeParse({ ...decision, actor: codex, origin: 'own_agent' }).success).toBe(false);
    expect(EventInput.safeParse({ ...decision, actor: owner }).success).toBe(false);
  });

  it('carries a room scope only on a coordinator allow, never from an agent', () => {
    const allow = { ...decision, payload: { ...decision.payload, outcome: 'allow', scope: 'room', grant_id: reqId } };
    expect(EventInput.safeParse(allow).success).toBe(true);
    expect(EventInput.safeParse({ ...allow, actor: codex, origin: 'own_agent' }).success).toBe(false);
    const denyWithScope = { ...decision, payload: { ...decision.payload, outcome: 'deny', scope: 'room' } };
    expect(EventInput.safeParse(denyWithScope).success).toBe(false);
    const onceWithGrant = { ...allow, payload: { ...allow.payload, scope: 'once' } };
    expect(EventInput.safeParse(onceWithGrant).success).toBe(false);
  });

  it('gives an agent no way to ask for a scope on its tool request', () => {
    const request = {
      room_id: room,
      type: 'tool_request',
      origin: 'own_agent',
      actor: codex,
      causal_chain: [],
      payload: {
        request_id: reqId,
        agent: 'codex',
        engine: 'codex',
        vendor_ref: 'i1',
        action_class: 'package_install',
        tool: 'item/commandExecution/requestApproval',
        display: 'npm install left-pad',
        cwd: '/tmp/wt',
        raw_truncated: '{}',
      },
    };
    expect(EventInput.safeParse(request).success).toBe(true);
    expect(EventInput.safeParse({ ...request, payload: { ...request.payload, scope: 'room' } }).success).toBe(false);
  });

  it('lets only a human grant or deny an approval', () => {
    expect(EventInput.safeParse(approval('granted', owner)).success).toBe(true);
    expect(EventInput.safeParse(approval('denied', owner)).success).toBe(true);
    expect(EventInput.safeParse(approval('granted', codex, 'own_agent')).success).toBe(false);
    expect(EventInput.safeParse(approval('granted', coordinator)).success).toBe(false);
  });

  it('lets only the coordinator request or expire an approval', () => {
    expect(EventInput.safeParse(approval('requested', coordinator)).success).toBe(true);
    expect(EventInput.safeParse(approval('expired', coordinator)).success).toBe(true);
    expect(EventInput.safeParse(approval('requested', codex, 'own_agent')).success).toBe(false);
  });

  it('lets an agent propose a plan but only a human approve it', () => {
    const plan = (action: string, actor: object, origin: string) => ({
      room_id: room,
      type: 'plan',
      origin,
      actor,
      causal_chain: [],
      payload: { action, plan_id: reqId, version: 1, tasks: [] },
    });
    expect(EventInput.safeParse(plan('proposed', codex, 'own_agent')).success).toBe(true);
    expect(EventInput.safeParse(plan('approved', codex, 'own_agent')).success).toBe(false);
    expect(EventInput.safeParse(plan('approved', owner, 'owner')).success).toBe(true);
  });

  it('lets only the coordinator grant a lease', () => {
    const lease = (action: string, actor: object, origin: string) => ({
      room_id: room,
      type: 'lease',
      origin,
      actor,
      causal_chain: [],
      payload: { action, lease_id: reqId, agent: 'codex', globs: ['src/**'], mode: 'write', expires_at: '2026-10-28T13:00:00.000Z' },
    });
    expect(EventInput.safeParse(lease('requested', codex, 'own_agent')).success).toBe(true);
    expect(EventInput.safeParse(lease('granted', codex, 'own_agent')).success).toBe(false);
    expect(EventInput.safeParse(lease('granted', coordinator, 'owner')).success).toBe(true);
  });

  it('rejects a lease glob that leaves the worktree', () => {
    const lease = {
      room_id: room,
      type: 'lease',
      origin: 'own_agent',
      actor: codex,
      causal_chain: [],
      payload: { action: 'requested', lease_id: reqId, agent: 'codex', globs: ['../other/**'], mode: 'write' },
    };
    expect(EventInput.safeParse(lease).success).toBe(false);
    lease.payload.globs = ['/etc/**'];
    expect(EventInput.safeParse(lease).success).toBe(false);
  });

  it('names conflicts only on a denied lease', () => {
    const lease = (action: string) => ({
      room_id: room,
      type: 'lease',
      origin: 'owner',
      actor: coordinator,
      causal_chain: [],
      payload: { action, lease_id: reqId, agent: 'codex', globs: ['src/**'], mode: 'write', conflicts_with: [reqId] },
    });
    expect(EventInput.safeParse(lease('denied')).success).toBe(true);
    expect(EventInput.safeParse(lease('granted')).success).toBe(false);
  });

  it('gives every granted lease an expiry', () => {
    const grant = (expires?: string) => ({
      room_id: room,
      type: 'lease',
      origin: 'owner',
      actor: coordinator,
      causal_chain: [],
      payload: { action: 'granted', lease_id: reqId, agent: 'codex', globs: ['src/**'], mode: 'write', ...(expires ? { expires_at: expires } : {}) },
    });
    expect(EventInput.safeParse(grant()).success).toBe(false);
    expect(EventInput.safeParse(grant('2026-10-28T13:00:00.000Z')).success).toBe(true);
  });

  it('lets only the coordinator cancel a task', () => {
    const cancel = (actor: object, origin: string) => ({
      room_id: room,
      type: 'task',
      origin,
      actor,
      causal_chain: [],
      payload: { action: 'cancelled', task_id: taskId },
    });
    expect(EventInput.safeParse(cancel(coordinator, 'owner')).success).toBe(true);
    expect(EventInput.safeParse(cancel(codex, 'own_agent')).success).toBe(false);
    expect(EventInput.safeParse(cancel(owner, 'owner')).success).toBe(false);
  });
});

describe('worktree events', () => {
  const worktree = (over: { actor?: object; origin?: string; payload?: object } = {}) => ({
    room_id: room,
    type: 'worktree',
    origin: over.origin ?? 'owner',
    actor: over.actor ?? coordinator,
    causal_chain: [],
    payload: {
      action: 'allocated',
      task_id: taskId,
      agent: 'codex',
      branch: `room/${room}/codex/${taskId}`,
      path: `/home/me/.agent-rooms-worktrees/${room}/codex/${taskId}`,
      repo: '/home/me/My Projects (old)/todo',
      base_commit: 'a'.repeat(40),
      ...over.payload,
    },
  });

  it('accepts a coordinator record and nothing from an agent', () => {
    expect(EventInput.safeParse(worktree()).success).toBe(true);
    expect(EventInput.safeParse(worktree({ actor: codex, origin: 'own_agent' })).success).toBe(false);
  });

  it('requires the branch the room, agent and task produce', () => {
    expect(EventInput.safeParse(worktree({ payload: { branch: `room/${room}/claude/${taskId}` } })).success).toBe(false);
    expect(EventInput.safeParse(worktree({ payload: { branch: 'main' } })).success).toBe(false);
  });

  it('requires absolute paths without the characters rule 7 refuses', () => {
    for (const path of ['relative/dir', '/tmp/x;rm -rf ~', '/tmp/a$(id)', '/tmp/a`id`', '/tmp/a|b', '/tmp/a\u3000b', '/tmp/a\nb']) {
      expect(EventInput.safeParse(worktree({ payload: { path } })).success, path).toBe(false);
    }
    expect(EventInput.safeParse(worktree({ payload: { repo: 'C:\\Users\\me\\todo' } })).success).toBe(true);
  });

  it('requires a full commit id', () => {
    expect(EventInput.safeParse(worktree({ payload: { base_commit: 'HEAD' } })).success).toBe(false);
    expect(EventInput.safeParse(worktree({ payload: { base_commit: 'abc1234' } })).success).toBe(false);
    expect(EventInput.safeParse(worktree({ payload: { base_commit: 'b'.repeat(64) } })).success).toBe(true);
  });
});

describe('StoredEvent and the hash chain', () => {
  function store(input: object, seq: number, prev_hash: string) {
    const withoutHash = {
      ...input,
      schema_version: 1,
      id: uuidv7(),
      seq,
      ts: '2026-10-28T12:00:00.000Z',
      taint: 'local',
      prev_hash,
    };
    return { ...withoutHash, hash: eventHash(withoutHash as never) };
  }

  it('validates a stored event and chains from genesis', () => {
    const first = store(message, 1, GENESIS_HASH);
    expect(StoredEvent.safeParse(first).success).toBe(true);
    const second = store(decision, 2, first.hash);
    expect(StoredEvent.safeParse(second).success).toBe(true);
    expect(second.prev_hash).toBe(first.hash);
  });

  it('changes the hash when any field changes, including prev_hash', () => {
    const e = store(message, 1, GENESIS_HASH);
    const { hash, ...rest } = e;
    expect(eventHash(rest as never)).toBe(hash);
    expect(eventHash({ ...rest, seq: 2 } as never)).not.toBe(hash);
    expect(eventHash({ ...rest, prev_hash: 'f'.repeat(64) } as never)).not.toBe(hash);
    expect(
      eventHash({ ...rest, payload: { ...message.payload, body: 'the API is at /api/todo' } } as never),
    ).not.toBe(hash);
  });
});

describe('canonicalJson', () => {
  it('sorts keys, drops undefined members and adds no whitespace', () => {
    expect(canonicalJson({ b: 1, a: [true, null, 'x'], c: undefined })).toBe('{"a":[true,null,"x"],"b":1}');
  });

  it('is independent of key insertion order', () => {
    expect(canonicalJson({ x: 1, y: { b: 2, a: 1 } })).toBe(canonicalJson({ y: { a: 1, b: 2 }, x: 1 }));
  });

  it('refuses values JSON cannot represent', () => {
    expect(() => canonicalJson(Number.NaN)).toThrow();
    expect(() => canonicalJson({ f: () => 1 })).toThrow();
  });
});

describe('task actions: agents ask, the coordinator decides', () => {
  const task = (action: string, actor: object, origin: string) => ({
    room_id: room,
    type: 'task',
    origin,
    actor,
    causal_chain: [],
    payload: { action, task_id: taskId, agent: 'codex' },
  });

  it.each(['claim_requested', 'handoff_requested', 'done_reported'])('lets an agent %s', (action) => {
    expect(EventInput.safeParse(task(action, codex, 'own_agent')).success).toBe(true);
    expect(EventInput.safeParse(task(action, coordinator, 'owner')).success).toBe(false);
  });

  it.each(['created', 'claimed', 'claim_denied', 'started', 'handed_off', 'handoff_denied', 'done', 'failed', 'cancelled'])(
    'lets only the coordinator record %s',
    (action) => {
      expect(EventInput.safeParse(task(action, coordinator, 'owner')).success).toBe(true);
      expect(EventInput.safeParse(task(action, codex, 'own_agent')).success).toBe(false);
      expect(EventInput.safeParse(task(action, owner, 'owner')).success).toBe(false);
    },
  );
});

describe('M8 payloads', () => {
  const sha = 'a'.repeat(40);
  const pin = { repo: '/r', fingerprint: 'f'.repeat(64), config: '' };
  it('an apply names its branch, mode and commit after; only an undo names the apply; a new branch has no commit before', async () => {
    const { RepoPayload } = await import('../payloads.js');
    expect(RepoPayload.safeParse({ ...pin, action: 'applied', target_branch: 'agent-work', mode: 'new', after_commit: sha }).success).toBe(true);
    expect(RepoPayload.safeParse({ ...pin, action: 'applied', target_branch: 'main', mode: 'fast_forward', before_commit: sha, after_commit: sha }).success).toBe(true);
    expect(RepoPayload.safeParse({ ...pin, action: 'applied', target_branch: 'agent-work', mode: 'new', before_commit: sha, after_commit: sha }).success).toBe(false);
    expect(RepoPayload.safeParse({ ...pin, action: 'applied', target_branch: 'agent-work', after_commit: sha }).success).toBe(false);
    expect(RepoPayload.safeParse({ ...pin, action: 'applied', target_branch: 'room/x/integration', mode: 'new', after_commit: sha }).success).toBe(false);
    expect(RepoPayload.safeParse({ ...pin, action: 'apply_undone', target_branch: 'agent-work', mode: 'new', after_commit: sha }).success).toBe(false);
    expect(RepoPayload.safeParse({ ...pin, action: 'apply_undone', target_branch: 'agent-work', mode: 'new', after_commit: sha, apply_id: uuidv7() }).success).toBe(true);
    expect(RepoPayload.safeParse({ ...pin, action: 'pinned', target_branch: 'main', mode: 'new', after_commit: sha }).success).toBe(false);
  });

  it('a task review is strict and its commits are full ids', async () => {
    const { TaskPayload } = await import('../payloads.js');
    const review = { ok: true, integration_commit: sha, merge_commit: sha, files: [{ path: 'a.js', change: 'added' }], flags: [], out_of_lease: [], vendor_state: [], protected: [], checks: [{ label: 'x', required: true, outcome: 'passed' }] };
    expect(TaskPayload.safeParse({ action: 'verified', task_id: uuidv7(), review }).success).toBe(true);
    expect(TaskPayload.safeParse({ action: 'verified', task_id: uuidv7(), review: { ...review, merge_commit: 'abc' } }).success).toBe(false);
    expect(TaskPayload.safeParse({ action: 'verified', task_id: uuidv7(), review: { ...review, extra: 1 } }).success).toBe(false);
    expect(TaskPayload.safeParse({ action: 'done', task_id: uuidv7(), commit: sha }).success).toBe(true);
  });
});
