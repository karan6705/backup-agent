/**
 * docs/ARCHITECTURE.md rule 8 (never use bypass modes) and the engine side of rule 4
 * (default deny). Each check here guards a path a regression could reopen.
 */
import { describe, it, expect } from 'vitest';
import { assertSafeArgv, spawnEngine } from '../engine-spawn.js';
import { decidePermission, isPermissionMode, type PermissionMode, type PermissionRequest } from '../types.js';
import { validateSpec } from '../kernel/engine.js';

const request: PermissionRequest = { engine: 'claude', kind: 'tool', tool: 'Bash', input: {}, vendorRef: 'r1' };

describe('the spawn guard refuses bypass flags on every engine', () => {
  it.each([
    [['-p', '--dangerously-skip-permissions']],
    [['--allow-dangerously-skip-permissions']],
    [['--enable-auto-mode']],
    [['--permission-mode', 'bypassPermissions']],
    [['--permission-mode=auto']],
    [['exec', '--dangerously-bypass-approvals-and-sandbox']],
    [['exec', '--full-auto']],
    [['exec', '--sandbox', 'danger-full-access']],
    [['exec', '--ask-for-approval', 'never']],
    [['exec', '-c', 'sandbox_mode="danger-full-access"']],
    [['exec', '-c', 'approval_policy=never']],
    [['-p', 'hi', '--always-approve']],
    [['--yolo']],
    [['--approval-mode', 'yolo']],
    // Claude Code: these switch hooks off, and hooks carry every tool call to the policy engine.
    [['-p', '--bare']],
    [['--safe-mode']],
  ])('%j', (args) => {
    expect(() => assertSafeArgv(args)).toThrow(/not allowed/);
  });

  it('accepts the argv our wrappers build', () => {
    expect(() =>
      assertSafeArgv([
        '-p',
        '--input-format',
        'stream-json',
        '--permission-mode',
        'manual',
        '--permission-prompts',
        'none',
      ]),
    ).not.toThrow();
    expect(() => assertSafeArgv(['app-server', '--listen', 'stdio://'])).not.toThrow();
    expect(() => assertSafeArgv(['--no-auto-update', 'agent', 'stdio'])).not.toThrow();
  });

  it('refuses before anything is spawned, launcher included', () => {
    expect(() => spawnEngine('claude', ['--dangerously-skip-permissions'], {})).toThrow(/not allowed/);
    expect(() => spawnEngine('claude', ['-p'], { launcher: ['wrap', '--yolo'] })).toThrow(/not allowed/);
  });
});

describe('permission modes', () => {
  it('cannot express a bypass mode in the type', () => {
    // @ts-expect-error bypassPermissions is not a PermissionMode
    const bypass: PermissionMode = 'bypassPermissions';
    // @ts-expect-error auto is not a PermissionMode
    const auto: PermissionMode = 'auto';
    expect([bypass, auto].some(isPermissionMode)).toBe(false);
  });

  it('accepts only the safe modes at runtime', () => {
    for (const mode of ['plan', 'manual', 'acceptEdits', 'dontAsk']) expect(isPermissionMode(mode)).toBe(true);
    for (const mode of ['bypassPermissions', 'auto', 'default', '', undefined, 3]) {
      expect(isPermissionMode(mode)).toBe(false);
    }
  });

  it('rejects a stored workflow spec whose agent node asks for a bypass mode', () => {
    const spec = { name: 'w', nodes: [{ id: 'a', kind: 'agent', prompt: 'p', permissionMode: 'bypassPermissions' }] };
    expect(() => validateSpec(spec as never)).toThrow(/not allowed/);
    expect(() => validateSpec({ name: 'w', nodes: [{ id: 'a', kind: 'agent', prompt: 'p' }] })).not.toThrow();
  });
});

describe('decidePermission defaults to deny', () => {
  it('denies with no broker', async () => {
    expect(await decidePermission(undefined, request)).toMatchObject({ outcome: 'deny' });
  });

  it('denies when the broker throws', async () => {
    const decision = await decidePermission(async () => {
      throw new Error('down');
    }, request);
    expect(decision).toMatchObject({ outcome: 'deny' });
    expect(decision.outcome === 'deny' && decision.reason).toContain('down');
  });

  it('denies anything that is not exactly an allow', async () => {
    expect(await decidePermission(async () => ({ outcome: 'maybe' }) as never, request)).toMatchObject({
      outcome: 'deny',
    });
    expect(await decidePermission(async () => undefined as never, request)).toMatchObject({ outcome: 'deny' });
  });

  it('allows only on an explicit allow, once unless the policy engine says room', async () => {
    expect(await decidePermission(async () => ({ outcome: 'allow' }), request)).toEqual({
      outcome: 'allow',
      scope: 'once',
    });
    expect(await decidePermission(async () => ({ outcome: 'allow', scope: 'room' }), request)).toEqual({
      outcome: 'allow',
      scope: 'room',
    });
    expect(await decidePermission(async () => ({ outcome: 'allow', scope: 'forever' }) as never, request)).toEqual({
      outcome: 'allow',
      scope: 'once',
    });
  });
});
