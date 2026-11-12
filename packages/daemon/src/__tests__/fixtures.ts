import { afterAll } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { uuidv7 } from '@agent-rooms/protocol';

export const ROOM = '0192f1a2-7b3c-7d4e-8f5a-6b7c8d9e0f1a';
export const OTHER_ROOM = '0192f1a2-7b3c-7d4e-8f5a-6b7c8d9e0f2b';

export const owner = { kind: 'human', id: 'owner' } as const;
export const coordinator = { kind: 'coordinator', id: 'coordinator' } as const;
export const agent = (id: string) => ({ kind: 'agent', id }) as const;

const made: string[] = [];
// Registered in whichever test file imports this module: its temp folders go when it finishes.
afterAll(() => {
  for (const dir of made.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

export function tempDir(prefix = 'ar-store-'): string {
  const dir = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), prefix));
  made.push(dir);
  return dir;
}

/**
 * Fake credentials, assembled at runtime so no literal in the repository has
 * a real credential's shape (and no push-protection scanner flags it).
 */
const filler = (n: number, alphabet = 'Ab3Cd5Ef7Gh9Jk2Lm4Np6Qr8St0Uv1Wx') =>
  Array.from({ length: n }, (_, i) => alphabet[(i * 7 + 3) % alphabet.length]).join('');

export const fake = {
  awsAccessKeyId: 'AKIA' + 'Q7T2LMX9ZR4K8WBN',
  awsSecretAccessKey: filler(20) + '/' + filler(19),
  githubClassic: 'gh' + 'p_' + filler(36),
  githubFineGrained: 'github' + '_pat_' + filler(22) + '_' + filler(59),
  openai: 'sk-' + 'proj-' + filler(48),
  anthropic: 'sk-' + 'ant-api03-' + filler(93),
  xai: 'xa' + 'i-' + filler(80),
  slack: 'xo' + 'xb-' + '1234567890-' + filler(24),
  jwt: 'ey' + 'J' + filler(20) + '.ey' + 'J' + filler(30) + '.' + filler(43),
  pem: ['-----BEGIN ' + 'OPENSSH PRIVATE KEY-----', filler(64), filler(64), '-----END ' + 'OPENSSH PRIVATE KEY-----'].join(
    '\n',
  ),
  dbPassword: 'hunter2' + filler(10),
  random: 'Zq8XkP2mR7tN4vB9wL3cY6hJ',
};

export const dotEnv = [
  '# local settings',
  'NODE_ENV=development',
  'PORT=3000',
  `AWS_ACCESS_KEY_ID=${fake.awsAccessKeyId}`,
  `AWS_SECRET_ACCESS_KEY=${fake.awsSecretAccessKey}`,
  `OPENAI_API_KEY=${fake.openai}`,
  `ANTHROPIC_API_KEY=${fake.anthropic}`,
  `XAI_API_KEY=${fake.xai}`,
  `GITHUB_TOKEN=${fake.githubClassic}`,
  `DATABASE_URL=postgres://app:${fake.dbPassword}@db.internal:5432/app`,
  `SESSION_SECRET="${fake.random}"`,
  'LOG_LEVEL=debug',
].join('\n');

export const message = (body: string, room = ROOM, from = 'codex') => ({
  room_id: room,
  type: 'message',
  origin: 'own_agent',
  actor: agent(from),
  causal_chain: [] as string[],
  payload: { kind: 'board', from, to: 'claude', body },
});

/** One event of every type, in an order the coordinator could produce. */
export function roomScript(room = ROOM) {
  const planId = uuidv7();
  const taskA = uuidv7();
  const taskB = uuidv7();
  const leaseId = uuidv7();
  const requestId = uuidv7();
  const task = (t: object) => ({ ...t, depends_on: [], acceptance_checks: [] });
  const tasks = [
    task({ id: taskA, title: 'API endpoint', owner_agent: 'codex', allowed_globs: ['server/**'] }),
    task({ id: taskB, title: 'Tests', owner_agent: 'grok', allowed_globs: ['test/**'] }),
  ];
  const base = { room_id: room, causal_chain: [] as string[] };
  const worktree = {
    task_id: taskA,
    agent: 'codex',
    branch: `room/${room}/codex/${taskA}`,
    path: `/home/me/.agent-rooms-worktrees/${room}/codex/${taskA}`,
    repo: '/home/me/todo',
    base_commit: 'a'.repeat(40),
  };
  const byCoordinator = { ...base, origin: 'owner', actor: coordinator };
  const byOwner = { ...base, origin: 'owner', actor: owner };
  const byAgent = (id: string) => ({ ...base, origin: 'own_agent', actor: agent(id) });
  return [
    { ...byAgent('claude'), type: 'plan', payload: { action: 'proposed', plan_id: planId, version: 1, tasks } },
    { ...byOwner, type: 'plan', payload: { action: 'approved', plan_id: planId, version: 1, tasks } },
    { ...byCoordinator, type: 'task', payload: { action: 'created', task_id: taskA, agent: 'codex' } },
    { ...byCoordinator, type: 'task', payload: { action: 'created', task_id: taskB, agent: 'grok' } },
    { ...byCoordinator, type: 'agent', payload: { action: 'started', agent: 'codex', engine: 'codex' } },
    { ...byAgent('codex'), type: 'task', payload: { action: 'claim_requested', task_id: taskA, agent: 'codex' } },
    { ...byCoordinator, type: 'task', payload: { action: 'claimed', task_id: taskA, agent: 'codex' } },
    { ...byCoordinator, type: 'worktree', payload: { action: 'allocated', ...worktree } },
    { ...byCoordinator, type: 'worktree', payload: { action: 'created', ...worktree } },
    {
      ...byAgent('codex'),
      type: 'lease',
      payload: { action: 'requested', lease_id: leaseId, task_id: taskA, agent: 'codex', globs: ['server/**'], mode: 'write' },
    },
    {
      ...byCoordinator,
      type: 'lease',
      payload: {
        action: 'granted',
        lease_id: leaseId,
        task_id: taskA,
        agent: 'codex',
        globs: ['server/**'],
        mode: 'write',
        expires_at: '2026-10-28T13:00:00.000Z',
      },
    },
    message('the API is at /api/todos', room),
    {
      ...byAgent('codex'),
      type: 'tool_request',
      payload: {
        request_id: requestId,
        agent: 'codex',
        engine: 'codex',
        vendor_ref: 'item-41',
        action_class: 'package_install',
        tool: 'item/commandExecution/requestApproval',
        argv: ['npm', 'install', 'zod'],
        display: 'npm install zod',
        cwd: '/tmp/worktree',
        raw_truncated: '{"command":"npm install zod"}',
      },
    },
    {
      ...byCoordinator,
      type: 'decision',
      payload: { request_id: requestId, outcome: 'ask', rule_id: 'package-install', reason: 'install', trust: 'own', taint: 'local' },
    },
    {
      ...byCoordinator,
      type: 'approval',
      payload: { action: 'requested', request_id: requestId, expires_at: '2026-10-28T12:15:00.000Z', scope: 'room' },
    },
    {
      ...byOwner,
      type: 'approval',
      payload: {
        action: 'granted',
        request_id: requestId,
        expires_at: '2026-10-28T12:15:00.000Z',
        scope: 'room',
        approver: { kind: 'cli', id: 'tty' },
        typed_confirm: false,
      },
    },
    {
      ...byCoordinator,
      type: 'agent',
      payload: { action: 'turn_completed', agent: 'codex', engine: 'codex', usage: { input: 1200, output: 300, cost_usd: 0.012 } },
    },
    {
      ...byCoordinator,
      type: 'agent',
      payload: { action: 'turn_completed', agent: 'codex', engine: 'codex', usage: { input: 800, output: 150, cost_usd: 0.007 } },
    },
    { ...byAgent('codex'), type: 'task', payload: { action: 'done_reported', task_id: taskA, agent: 'codex', summary: 'added GET /api/todos' } },
    { ...byCoordinator, type: 'task', payload: { action: 'done', task_id: taskA, agent: 'codex', summary: 'added GET /api/todos' } },
    {
      ...byCoordinator,
      type: 'lease',
      payload: { action: 'released', lease_id: leaseId, task_id: taskA, agent: 'codex', globs: ['server/**'], mode: 'write' },
    },
    { ...byCoordinator, type: 'agent', payload: { action: 'stopped', agent: 'codex', engine: 'codex' } },
    { ...byCoordinator, type: 'task', payload: { action: 'cancelled', task_id: taskB, note: 'not needed' } },
  ];
}
