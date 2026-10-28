/**
 * The `acp` engine against a real ACP agent process: the scripted fixture in
 * fixtures/acp-agent.mjs, spoken to over stdio through the SDK, as `kimi acp`
 * or `opencode acp` would be.
 */

import { describe, it, expect, afterEach } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { PersistentAcpSession } from '../persistent-acp-session.js';
import { validatePreset, resolveAcpAgent, resolveCustomEngine, _resetEnginePresetCache } from '../engine-presets.js';
import type { AcpAgentConfig, PermissionRequest, SessionConfig, TurnResult } from '../types.js';

const FIXTURE = fileURLToPath(new URL('./fixtures/acp-agent.mjs', import.meta.url));
const live: PersistentAcpSession[] = [];

function agent(env: Record<string, string> = {}): AcpAgentConfig {
  return { name: 'fixture', command: process.execPath, args: [FIXTURE], env };
}

async function open(over: Partial<SessionConfig> = {}, env: Record<string, string> = {}) {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'clawo-acp-'));
  const s = new PersistentAcpSession({ name: 'acp-test', cwd, acpAgent: agent(env), ...over } as SessionConfig);
  live.push(s);
  await s.start();
  return s;
}

const turn = async (s: PersistentAcpSession, text: string, timeout?: number) =>
  (await s.send(text, { waitForComplete: true, timeout })) as TurnResult;

afterEach(() => {
  for (const s of live.splice(0)) s.stop();
});

describe('acp engine', () => {
  it('redacts secrets from what the agent writes to stderr', async () => {
    const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'clawo-acp-'));
    const s = new PersistentAcpSession({
      name: 'acp-test',
      cwd,
      acpAgent: agent({ FIXTURE_STDERR: 'login: ANTHROPIC_API_KEY=sk-ant-0123456789abcdef' }),
    } as SessionConfig);
    live.push(s);
    const logs: string[] = [];
    s.on('log', (line: string) => logs.push(line));
    await s.start();
    await turn(s, 'hello');
    expect(logs.join('')).toContain('ANTHROPIC_API_KEY=***');
    expect(logs.join('')).not.toContain('0123456789abcdef');
  });

  it('puts the system prompts at the top of the first message of a new session only', async () => {
    const s = await open({ systemPrompt: 'SYS', appendSystemPrompt: 'CHARTER' });
    const first = await turn(s, 'hello');
    expect(first.text).toMatch(/^echo:SYS\n\nCHARTER\n\n---\n\nhello turn=1/);
    const second = await turn(s, 'again');
    expect(second.text).toMatch(/^echo:again turn=2/);
  });

  it('refuses sandboxMode read-only instead of running writable under that label', () => {
    const cwd = os.tmpdir();
    expect(
      () => new PersistentAcpSession({ name: 'ro', cwd, acpAgent: agent(), sandboxMode: 'read-only' } as SessionConfig),
    ).toThrow(/cannot be held to sandboxMode 'read-only'/);
    expect(
      () =>
        new PersistentAcpSession({
          name: 'ww',
          cwd,
          acpAgent: agent(),
          sandboxMode: 'workspace-write',
        } as SessionConfig),
    ).not.toThrow();
  });

  it('runs turns on one agent session and keeps its accounting', async () => {
    const s = await open();
    const chunks: string[] = [];
    const first = (await s.send('hello', {
      waitForComplete: true,
      callbacks: { onText: (c) => chunks.push(c) },
    })) as TurnResult;
    const id = s.agentSessionId!;
    expect(first.text).toBe(`echo:hello turn=1 session=${id}`);
    expect(chunks.join('')).toBe(first.text);
    expect(first.event).toMatchObject({ type: 'result', subtype: 'success', stop_reason: 'end_turn' });

    const second = await turn(s, 'again');
    expect(second.text).toContain(`turn=2 session=${id}`);
    const stats = s.getStats();
    expect(stats).toMatchObject({
      turns: 2,
      turnsSucceeded: 2,
      toolCalls: 2,
      toolErrors: 0,
      // Usage is the session's running total, so it is taken, not summed.
      tokensIn: 200,
      tokensOut: 20,
      cachedTokens: 80,
      costUsd: 0.02,
      contextPercent: 10,
      acpSessionId: id,
    });
  });

  it('asks the permission broker and allows once only when it says allow', async () => {
    const seen: PermissionRequest[] = [];
    const s = await open({
      permissionBroker: async (req) => {
        seen.push(req);
        return { outcome: 'allow' };
      },
    });
    expect((await turn(s, 'PERMISSION')).text).toContain('permission=yes');
    expect(seen).toHaveLength(1);
    expect(seen[0]).toMatchObject({ engine: 'acp', kind: 'tool', tool: 'write file', vendorRef: 'perm-1' });
  });

  it('denies when there is no broker, or the broker fails or says deny', async () => {
    expect((await turn(await open(), 'PERMISSION')).text).toContain('permission=no');
    const failing = await open({
      permissionBroker: async () => {
        throw new Error('policy down');
      },
    });
    expect((await turn(failing, 'PERMISSION')).text).toContain('permission=no');
    const denying = await open({ permissionBroker: async () => ({ outcome: 'deny' }) });
    expect((await turn(denying, 'PERMISSION')).text).toContain('permission=no');
  });

  it('rejects in plan mode without asking the broker', async () => {
    let asked = false;
    const s = await open({
      permissionMode: 'plan',
      permissionBroker: async () => {
        asked = true;
        return { outcome: 'allow' };
      },
    });
    expect((await turn(s, 'PERMISSION')).text).toContain('permission=no');
    expect(asked).toBe(false);
  });

  it('never picks a standing allow_always grant, even for a room-scoped allow', async () => {
    const s = await open({ permissionBroker: async () => ({ outcome: 'allow', scope: 'room' }) });
    expect((await turn(s, 'PERMISSION ALWAYS')).text).toContain('permission=cancelled');
    expect((await turn(s, 'PERMISSION')).text).toContain('permission=yes');
  });

  it('fails a turn the agent did not end normally, and counts it', async () => {
    const s = await open();
    await expect(turn(s, 'REFUSE')).rejects.toThrow(/stopped the turn: refusal/);
    expect(s.getStats()).toMatchObject({ turns: 1, turnsSucceeded: 0 });
  });

  it('resumes the stored agent session, without counting its replay', async () => {
    const first = await open();
    await turn(first, 'one');
    const id = first.agentSessionId!;
    first.stop();

    // A resumed conversation already holds its instructions: they are not sent again.
    const again = await open({ resumeSessionId: id, appendSystemPrompt: 'CHARTER' }, { FIXTURE_PRIOR_TURNS: '1' });
    expect(again.agentSessionId).toBe(id);
    const r = await turn(again, 'two');
    expect(r.text).toBe(`echo:two turn=2 session=${id}`);
    expect(again.getStats().toolCalls).toBe(1);
  });

  it('refuses to resume on an agent that cannot load a session, instead of starting a new one', async () => {
    await expect(open({ resumeSessionId: 'fx-old' }, { FIXTURE_LOAD: '0' })).rejects.toThrow(/cannot resume a session/);
  });

  it('fails the turn when the agent process dies, and times a hung turn out', async () => {
    const crashing = await open();
    await expect(turn(crashing, 'CRASH')).rejects.toThrow(/exited/);
    expect(crashing.isReady).toBe(false);
    const slow = await open();
    await expect(turn(slow, 'SLOW', 300)).rejects.toThrow(/Timeout/);
  });

  it('runs the agent under the launcher', async () => {
    const marker = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'clawo-acp-l-')), 'launched');
    const launcher = ['/bin/sh', '-c', `touch ${marker}; exec "$@"`, 'launcher'];
    const s = await open({ launcher });
    expect((await turn(s, 'hi')).text).toContain('echo:hi');
    expect(fs.existsSync(marker)).toBe(true);
  });
});

describe('acp presets', () => {
  const provenance = { maintainer: 'someone', verifiedAgainst: '1.0.0', verifiedOn: '2026-10-24' };

  it('validates an ACP preset and keeps the two kinds apart', () => {
    const ok = validatePreset(
      {
        id: 'demo-acp',
        tier: 'community',
        description: 'd',
        provenance,
        acp: { name: 'demo', command: 'demo', args: ['acp'] },
      },
      'demo-acp.json',
    );
    expect(ok.acp?.command).toBe('demo');
    expect(() =>
      validatePreset(
        { id: 'demo-acp', tier: 'community', description: 'd', provenance, acp: { name: 'x', command: '/usr/bin/x' } },
        'f',
      ),
    ).toThrow(/command name/);
    expect(() =>
      validatePreset(
        {
          id: 'demo-acp',
          tier: 'community',
          description: 'd',
          provenance,
          acp: { name: 'x', command: 'x' },
          engine: { name: 'x', bin: 'x', args: {} },
        },
        'f',
      ),
    ).toThrow(/exactly one/);
  });

  it('resolves the bundled ACP presets, and not as custom engines', () => {
    _resetEnginePresetCache();
    expect(resolveAcpAgent('grok')).toMatchObject({
      command: 'grok',
      args: ['--no-auto-update', 'agent', 'stdio'],
      authMethod: 'xai.api_key',
    });
    expect(resolveAcpAgent('opencode')).toMatchObject({ command: 'opencode', args: ['acp'] });
    expect(() => resolveCustomEngine('grok')).toThrow(/ACP agent/);
  });

  it('makes opencode ask before edits, shell and web fetches', () => {
    _resetEnginePresetCache();
    const config = JSON.parse(resolveAcpAgent('opencode')!.env!.OPENCODE_CONFIG_CONTENT!);
    expect(config.permission).toMatchObject({ edit: 'ask', bash: 'ask', webfetch: 'ask' });
  });

  it('rejects an authMethod that is not a string', () => {
    expect(() =>
      validatePreset(
        { id: 'demo-acp', tier: 'community', description: 'd', provenance, acp: { name: 'x', command: 'x', authMethod: 1 } },
        'f',
      ),
    ).toThrow(/authMethod/);
  });
});
