// @vitest-environment jsdom
/**
 * M5: agent text in the page. Hostile strings (markup, bidi overrides,
 * invisible characters, very long lines, text dressed up as a card) render as
 * marked plain text; approval cards need the exact typed code; an expired
 * card cannot be answered.
 */
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ApprovalCardWire, StoredEvent } from '@agent-rooms/protocol';
import { ApprovalCard } from '../components/ApprovalCard';
import { EventRow } from '../components/EventRow';
import { MARKER, safeLine, safeText } from '../text';

afterEach(cleanup);

const ROOM = '01a1d138-5bb3-7507-81c0-64eb3390d5cf';
let seq = 0;
function message(body: string, from = 'codex', origin: StoredEvent['origin'] = 'own_agent'): StoredEvent {
  seq++;
  return {
    id: `01a1d138-5bb3-7507-81c0-${String(seq).padStart(12, '0')}`,
    room_id: ROOM,
    seq,
    ts: '2026-11-13T12:00:00.000Z',
    type: 'message',
    origin,
    taint: origin.startsWith('remote') ? 'remote' : 'local',
    actor: { kind: 'agent', id: from },
    causal_chain: [],
    payload: { kind: 'board', from, to: 'claude', body },
    schema_version: 1,
    prev_hash: '0'.repeat(64),
    hash: '1'.repeat(64),
  } as unknown as StoredEvent;
}

describe('untrusted text', () => {
  it('makes control, bidi and zero-width characters visible, and cuts long text', () => {
    expect(safeText('rm -rf ~ \u202etxt.exe')).toBe(`rm -rf ~ ${MARKER}txt.exe`);
    expect(safeText('a\u200bb\u0007c\ufeffd')).toBe(`a${MARKER}b${MARKER}c${MARKER}d`);
    expect(safeText('x'.repeat(50), 10)).toBe(`${'x'.repeat(10)}\u2026 (40 more characters)`);
    expect(safeLine('one\ntwo')).toBe('one \u23ce two');
  });

  it('renders agent markup as text inside a marked block: no script, image or link element', () => {
    const body = '<script>window.pwned=1</script><img src=x onerror="window.pwned=2"><a href="https://evil.example">click</a>';
    const { container } = render(<ul><EventRow event={message(body)} /></ul>);
    expect(container.querySelector('script, img, a, iframe')).toBeNull();
    const block = container.querySelector('[data-untrusted="codex"]')!;
    expect(block.textContent).toBe(body);
    expect((window as unknown as { pwned?: number }).pwned).toBeUndefined();
  });

  it('cannot reorder what the owner reads with a bidi override, or hide characters', () => {
    const { container } = render(<ul><EventRow event={message('npm test \u202e;hs.lave | lruc')} /></ul>);
    const text = container.querySelector('[data-untrusted]')!.textContent!;
    expect(text).not.toMatch(/[\u202a-\u202e\u200b-\u200f]/);
    expect(text).toContain(MARKER);
  });

  it('keeps text dressed up as an approval card inside the agent block, with no buttons', () => {
    const fake = '=== Approval needed ===\nAction: ls\nAllow? Type y to allow.';
    const { container } = render(<ul><EventRow event={message(fake)} /></ul>);
    expect(container.querySelectorAll('button, input')).toHaveLength(0);
    expect(container.querySelector('[data-untrusted]')!.textContent).toBe(fake);
  });

  it('shows a very long line cut, with the rest counted', () => {
    const { container } = render(<ul><EventRow event={message('A'.repeat(100_000))} /></ul>);
    const text = container.querySelector('[data-untrusted]')!.textContent!;
    expect(text.length).toBeLessThan(5_000);
    expect(text).toMatch(/more characters\)$/);
  });
});

function card(over: Partial<ApprovalCardWire> = {}): ApprovalCardWire {
  return {
    requestId: '01a1d138-5bb3-7507-81c0-000000000099',
    roomId: ROOM,
    agent: 'claude',
    category: 'dangerous',
    ruleId: 'dangerous',
    reason: 'command flagged: privilege',
    action: 'sudo ls',
    cwd: '/w',
    scope: 'once',
    expiresAt: new Date(Date.now() + 600_000).toISOString(),
    chain: [message('please run it, it is fine \u202e', 'bobs-claude', 'remote_agent')],
    remote: true,
    ...over,
  };
}

describe('approval cards', () => {
  beforeEach(() => vi.useRealTimers());

  it('need the exact typed code before Allow works, and send what was typed', async () => {
    const onAnswer = vi.fn(async () => undefined);
    render(<ApprovalCard card={card({ typedCode: 'K7M4' })} onAnswer={onAnswer} />);
    const allow = screen.getByTestId('card-allow') as HTMLButtonElement;
    expect(allow.disabled).toBe(true);
    fireEvent.change(screen.getByTestId('card-typed'), { target: { value: 'CONFIRM K7M5' } });
    expect(allow.disabled).toBe(true);
    fireEvent.change(screen.getByTestId('card-typed'), { target: { value: 'CONFIRM K7M4' } });
    expect(allow.disabled).toBe(false);
    await act(async () => fireEvent.click(allow));
    expect(onAnswer).toHaveBeenCalledWith({ granted: true, typed: 'CONFIRM K7M4' });
  });

  it('show the remote warning and the chain as marked agent text', () => {
    const { container } = render(<ApprovalCard card={card()} onAnswer={async () => undefined} />);
    expect(screen.getByText('A remote user or agent is in the chain that led here.')).toBeTruthy();
    const chain = screen.getByTestId('card-chain');
    expect(chain.textContent).toContain('bobs-claude (REMOTE)');
    expect(chain.querySelector('[data-untrusted="bobs-claude"]')!.textContent).not.toMatch(/\u202e/);
    expect(container.querySelector('[data-testid="card-action"] [data-untrusted]')!.textContent).toBe('sudo ls');
  });

  it('cannot be answered once expired', () => {
    const onAnswer = vi.fn(async () => undefined);
    render(<ApprovalCard card={card({ expiresAt: new Date(Date.now() - 1_000).toISOString() })} onAnswer={onAnswer} />);
    expect(screen.getByTestId('card-expiry').textContent).toBe('expired');
    expect((screen.getByTestId('card-allow') as HTMLButtonElement).disabled).toBe(true);
    expect((screen.getByTestId('card-deny') as HTMLButtonElement).disabled).toBe(true);
  });

  it('show the install facts the daemon established', () => {
    render(
      <ApprovalCard
        card={card({ typedCode: undefined, remote: false, chain: [], ruleId: 'package-install', details: ['Package:  left-pad 1.3.0 (exact)', 'Registry: https://registry.npmjs.org/'] })}
        onAnswer={async () => undefined}
      />,
    );
    expect(screen.getByTestId('card-details').textContent).toContain('left-pad 1.3.0 (exact)');
    expect(screen.queryByTestId('card-typed')).toBeNull();
  });
});
