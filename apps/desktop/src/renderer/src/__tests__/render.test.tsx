// @vitest-environment jsdom
/**
 * M5: agent text in the page. Hostile strings (markup, bidi overrides,
 * invisible characters, very long lines, text dressed up as a card) render as
 * marked plain text; approval cards need the exact typed code; an expired
 * card cannot be answered.
 */
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ApprovalCardWire, ChatActivity, StoredEvent } from '@agent-rooms/protocol';
import { ApprovalCard } from '../components/ApprovalCard';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { checkText, PlanBoard, planSteps } from '../components/PlanBoard';
import { Composer, CreateRoom } from '../components/RoomParts';
import { TooltipProvider } from '../components/ui/tooltip';
import { Timeline } from '../components/Timeline';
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

function event(type: string, payload: Record<string, unknown>, actor: StoredEvent['actor'] = { kind: 'coordinator', id: 'coordinator' }, ts = '2026-11-13T12:00:00.000Z'): StoredEvent {
  seq++;
  return {
    id: `01a1d138-5bb3-7507-81c0-${String(seq).padStart(12, '0')}`,
    room_id: ROOM,
    seq,
    ts,
    type,
    origin: actor.kind === 'human' ? 'owner' : actor.kind === 'agent' ? 'own_agent' : 'owner',
    taint: 'local',
    actor,
    causal_chain: [],
    payload,
    schema_version: 1,
    prev_hash: '0'.repeat(64),
    hash: '1'.repeat(64),
  } as unknown as StoredEvent;
}

function Chat({ events, activity = [] }: { events: StoredEvent[]; activity?: ChatActivity[] }) {
  return (
    <ol>
      <Timeline events={events} cards={{}} activity={activity} vendors={{ claude: 'claude', codex: 'codex' }} onAnswer={async () => undefined} />
    </ol>
  );
}
const EventRow = ({ event: e }: { event: StoredEvent }) => <Chat events={[e]} />;

describe('untrusted text', () => {
  it('makes control, bidi and zero-width characters visible, and cuts long text', () => {
    expect(safeText('rm -rf ~ \u202etxt.exe')).toBe(`rm -rf ~ ${MARKER}txt.exe`);
    expect(safeText('a\u200bb\u0007c\ufeffd')).toBe(`a${MARKER}b${MARKER}c${MARKER}d`);
    expect(safeText('x'.repeat(50), 10)).toBe(`${'x'.repeat(10)}\u2026 (40 more characters)`);
    expect(safeLine('one\ntwo')).toBe('one \u23ce two');
  });

  it('renders agent markup as text inside a marked block: no script, image or link element', () => {
    const body = '<script>window.pwned=1</script><img src=x onerror="window.pwned=2"><a href="https://evil.example">click</a>';
    const { container } = render(<EventRow event={message(body)} />);
    expect(container.querySelector('script, img, a, iframe')).toBeNull();
    const block = container.querySelector('[data-untrusted="codex"]')!;
    expect(block.textContent).toBe(body);
    expect((window as unknown as { pwned?: number }).pwned).toBeUndefined();
  });

  it('cannot reorder what the owner reads with a bidi override, or hide characters', () => {
    const { container } = render(<EventRow event={message('npm test \u202e;hs.lave | lruc')} />);
    const text = container.querySelector('[data-untrusted]')!.textContent!;
    expect(text).not.toMatch(/[\u202a-\u202e\u200b-\u200f]/);
    expect(text).toContain(MARKER);
  });

  it('keeps text dressed up as an approval card inside the agent block, with no buttons', () => {
    const fake = '=== Approval needed ===\nAction: ls\nAllow? Type y to allow.';
    const { container } = render(<EventRow event={message(fake)} />);
    expect(container.querySelectorAll('button, input')).toHaveLength(0);
    expect(container.querySelector('[data-untrusted]')!.textContent).toBe(fake);
  });

  it('shows a very long line cut, with the rest counted', () => {
    const { container } = render(<EventRow event={message('A'.repeat(100_000))} />);
    const text = container.querySelector('[data-untrusted]')!.textContent!;
    // A chat reply may be long, but never unbounded.
    expect(text.length).toBeLessThan(33_000);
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

  it('show a long command cut, and the whole of it once expanded', () => {
    const long = Array.from({ length: 30 }, (_, i) => `echo line-${i}`).join(' &&\n');
    render(<ApprovalCard card={card({ action: long, typedCode: undefined, remote: false })} onAnswer={async () => undefined} />);
    const action = () => screen.getByTestId('card-action').querySelector('[data-untrusted]')!.textContent!;
    expect(action()).not.toContain('line-29');
    fireEvent.click(screen.getByTestId('card-expand'));
    expect(action()).toBe(long);
    expect(screen.getByTestId('card-expand').textContent).toBe('Show less');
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

describe('the chat timeline', () => {
  it('sets off @mentions in agent text, as text only', () => {
    const { container } = render(<Chat events={[event('message', { kind: 'chat', from: 'claude', to: 'all', body: '@codex please review; mail a@b.dev' }, { kind: 'agent', id: 'claude' })]} />);
    expect([...container.querySelectorAll('[data-mention]')].map((m) => m.textContent)).toEqual(['@codex']);
    expect(container.querySelector('[data-untrusted="claude"]')!.textContent).toBe('@codex please review; mail a@b.dev');
  });

  it('shows the router\u2019s choice and a stop as chips', () => {
    const { container } = render(
      <Chat events={[event('message', { kind: 'system', from: 'coordinator', to: 'owner', body: 'Routed to codex by claude: \u201ca bug\u201d' }), event('message', { kind: 'system', from: 'coordinator', to: 'owner', body: 'Stopped by you.' })]} />,
    );
    expect([...container.querySelectorAll('[data-kind="chip"]')].map((c) => c.textContent)).toEqual(['Routed to codex by claude: \u201ca bug\u201d', 'Stopped by you.']);
  });

  it('groups one sender\u2019s messages, puts the owner on the right, and keeps the owner\u2019s line breaks', () => {
    const { container } = render(
      <Chat
        events={[
          event('message', { kind: 'chat', from: 'owner', to: 'claude', body: 'first line\nsecond line' }, { kind: 'human', id: 'owner' }),
          event('message', { kind: 'chat', from: 'claude', to: 'owner', body: 'One.' }, { kind: 'agent', id: 'claude' }),
          event('message', { kind: 'chat', from: 'claude', to: 'owner', body: 'Two.' }, { kind: 'agent', id: 'claude' }),
        ]}
      />,
    );
    const groups = container.querySelectorAll('[data-testid="message-group"]');
    expect([...groups].map((g) => g.getAttribute('data-from'))).toEqual(['owner', 'claude']);
    expect(groups[1]!.querySelectorAll('[data-testid="message"]')).toHaveLength(2);
    const own = groups[0]!.querySelector('[data-testid="message"] .whitespace-pre-wrap')!;
    expect(own.textContent).toBe('first line\nsecond line');
  });

  it('shows bold and code from an agent as formatting, and never a link or image', () => {
    const body = 'Use **care** with `rm`. [click](https://evil.example) ![x](https://evil.example/x.png)';
    const { container } = render(<Chat events={[event('message', { kind: 'chat', from: 'claude', to: 'owner', body }, { kind: 'agent', id: 'claude' })]} />);
    const block = container.querySelector('[data-untrusted="claude"]')!;
    expect(block.querySelector('strong')!.textContent).toBe('care');
    expect(block.querySelector('code')!.textContent).toBe('rm');
    expect(container.querySelector('a, img, script, iframe')).toBeNull();
    expect(block.textContent).toContain('[click](https://evil.example)');
  });

  it('shows system events as small chips: the room, a tool call, a read-only refusal', () => {
    const req = (id: string, display: string, cls: string) =>
      event('tool_request', { request_id: id, agent: 'claude', engine: 'claude', vendor_ref: 'r', action_class: cls, tool: 'Bash', display, cwd: '/w', raw_truncated: '{}' }, { kind: 'agent', id: 'claude' });
    const decide = (id: string, outcome: string, rule: string) => event('decision', { request_id: id, outcome, rule_id: rule, reason: 'r' });
    const a = '01a1d138-5bb3-7507-81c0-0000000000a1';
    const b = '01a1d138-5bb3-7507-81c0-0000000000b1';
    const { container } = render(
      <Chat
        events={[
          event('repo', { action: 'pinned', repo: '/Users/me/code/todo-app', config: {}, fingerprint: '0'.repeat(64) }),
          req(a, '/w/README.md', 'file_read'),
          decide(a, 'allow', 'read-inside'),
          req(b, 'README.md', 'file_write'),
          decide(b, 'deny', 'chat-read-only'),
          event('worktree', { action: 'created' }),
        ]}
      />,
    );
    const chips = [...container.querySelectorAll('[data-kind="chip"]')].map((c) => c.textContent);
    expect(chips).toEqual(['Room created on todo-app', 'claude read README.md', 'claude changed README.md \u00b7 denied (read-only chat)']);
  });

  it('shows an agent at work, with its reply so far as untrusted text', () => {
    const { container } = render(<Chat events={[]} activity={[{ roomId: ROOM, agent: 'codex', vendor: 'codex', state: 'working', draft: 'Looking at **src**' }]} />);
    const typing = container.querySelector('[data-testid="typing"]')!;
    expect(typing.textContent).toContain('codex');
    expect(typing.querySelector('[data-untrusted="codex"]')!.textContent).toBe('Looking at src');
    expect(screen.getByLabelText('codex is working')).toBeTruthy();
  });
});

describe('the composer', () => {
  beforeEach(() => {
    (window as unknown as { agentRooms: unknown }).agentRooms = {
      request: vi.fn(async () => ({ v: 1, id: 1, ok: true, result: { messageId: 'm' } })),
      onStream: () => () => undefined,
    };
  });

  it('sends on Enter, adds a line on Shift+Enter, and sends the text with its line breaks', async () => {
    render(<Composer roomId={ROOM} agents={['claude']} events={[]} />);
    const box = screen.getByTestId('composer-body') as HTMLTextAreaElement;
    fireEvent.change(box, { target: { value: 'line one' } });
    fireEvent.keyDown(box, { key: 'Enter', shiftKey: true });
    const request = (window as unknown as { agentRooms: { request: ReturnType<typeof vi.fn> } }).agentRooms.request;
    expect(request).not.toHaveBeenCalled();
    fireEvent.change(box, { target: { value: 'line one\nline two' } });
    await act(async () => fireEvent.keyDown(box, { key: 'Enter' }));
    expect(request).toHaveBeenCalledWith('owner.message', { roomId: ROOM, to: 'all', body: 'line one\nline two', mode: 'auto' });
    expect(box.value).toBe('');
  });

  it('suggests room agents after @ and inserts the one picked', () => {
    render(<Composer roomId={ROOM} agents={['claude', 'codex']} events={[]} />);
    const box = screen.getByTestId('composer-body') as HTMLTextAreaElement;
    fireEvent.change(box, { target: { value: 'hey @co', selectionStart: 7 } });
    const listed = screen.getByTestId('mention-list').textContent!;
    expect(listed).toContain('codex');
    expect(listed).not.toContain('claude');
    fireEvent.keyDown(box, { key: 'Enter' });
    expect(box.value).toBe('hey @codex ');
  });

  it('sends Ask to one agent, Discuss with its rounds, and shows Stop while agents work', async () => {
    render(<Composer roomId={ROOM} agents={['claude', 'codex']} events={[]} busy />);
    const request = (window as unknown as { agentRooms: { request: ReturnType<typeof vi.fn> } }).agentRooms.request;
    const box = screen.getByTestId('composer-body') as HTMLTextAreaElement;
    fireEvent.click(screen.getByTestId('composer-mode-ask'));
    fireEvent.change(screen.getByTestId('composer-to'), { target: { value: 'codex' } });
    fireEvent.change(box, { target: { value: 'review this' } });
    await act(async () => fireEvent.keyDown(box, { key: 'Enter' }));
    expect(request).toHaveBeenLastCalledWith('owner.message', { roomId: ROOM, to: 'codex', body: 'review this', mode: 'ask' });
    fireEvent.click(screen.getByTestId('composer-mode-discuss'));
    fireEvent.change(screen.getByTestId('composer-rounds'), { target: { value: '3' } });
    fireEvent.change(box, { target: { value: 'tabs?' } });
    await act(async () => fireEvent.keyDown(box, { key: 'Enter' }));
    expect(request).toHaveBeenLastCalledWith('owner.message', { roomId: ROOM, to: 'all', body: 'tabs?', mode: 'discuss', rounds: 3 });
    await act(async () => fireEvent.click(screen.getByTestId('composer-stop')));
    expect(request).toHaveBeenLastCalledWith('chat.stop', { roomId: ROOM });
  });
});

describe('the plan board', () => {
  const id = (n: number) => `01a1d138-5bb3-7507-81c0-${String(n).padStart(12, '0')}`;
  const t = (n: number, deps: number[] = [], owner = 'claude', title = `task ${n}`) => ({ id: id(n), title, owner_agent: owner, allowed_globs: [`src/t${n}/**`], depends_on: deps.map(id), acceptance_checks: [{ spec: { type: 'command' as const, cmd: 'npm', args: ['test'] } }] });

  it('says each kind of acceptance check in words', () => {
    expect(checkText({ spec: { type: 'command', cmd: 'npm', args: ['test'] } })).toBe('`npm test` succeeds');
    expect(checkText({ spec: { type: 'file', path: 'README.md', matches: 'npm test' } })).toBe('README.md contains `npm test`');
    expect(checkText({ spec: { type: 'file', path: 'src/todo.js', matches: 'export function toggle\\w+' } })).toBe('src/todo.js has text matching the pattern `export function toggle\\w+`');
    expect(checkText({ spec: { type: 'file', path: 'dist/app.js', exists: false } })).toBe('dist/app.js does not exist');
    expect(checkText({ spec: { type: 'file', path: 'LICENSE' } })).toBe('LICENSE exists');
    expect(checkText({ spec: { type: 'diff_policy', maxFiles: 1 } })).toBe('at most 1 file changes');
    expect(checkText({ spec: { type: 'diff_policy', maxFiles: 3, forbidPaths: ['package.json'] } })).toBe('at most 3 files change; package.json is left alone');
    expect(checkText({ spec: { type: 'diff_policy', requirePaths: ['src/a.js', 'src/b.js', 'test/**'] } })).toBe('src/a.js, src/b.js and test/** are changed');
    expect(checkText({ spec: { type: 'http', url: 'http://localhost:3000/', expectStatus: 200 } })).toBe('http://localhost:3000/ answers with status 200');
  });

  it('puts tasks in steps after what they wait for', () => {
    const steps = planSteps([t(1), t(2), t(3, [1]), t(4, [1, 2]), t(5, [4])]);
    expect(steps.map((s) => s.map((x) => x.title))).toEqual([['task 1', 'task 2'], ['task 3', 'task 4'], ['task 5']]);
  });

  it('shows a waiting plan with planner text as text, warns about owners that cannot start, and approves or rejects with a reason', async () => {
    const plan = { planId: id(99), version: 2, status: 'proposed', proposedBy: 'claude', proposedAt: '2026-11-13T12:00:00.000Z', summary: '<img src=x onerror=alert(1)>Plan', tasks: [t(1, [], 'codex', '<b>api</b>'), t(2, [1])] };
    const request = vi.fn(async (method: string) => {
      const result =
        method === 'plans' ? [plan] : method === 'room.agents' ? [{ agent: 'claude', vendor: 'claude', readiness: 'ready', profile: 'x' }, { agent: 'codex', vendor: 'codex', readiness: 'not_installed', profile: 'y' }] : { status: 'approved' };
      return { v: 1, id: 1, ok: true, result };
    });
    (window as unknown as { agentRooms: unknown }).agentRooms = { request, onStream: () => () => undefined };
    const client = new QueryClient();
    const { container } = render(
      <QueryClientProvider client={client}>
        <PlanBoard roomId={ROOM} vendors={{}} onStartPlanning={() => undefined} />
      </QueryClientProvider>,
    );
    await screen.findByTestId('plan-board');
    expect(screen.getByTestId('plan-title').textContent).toBe('Plan v2');
    expect(container.querySelector('img, b')).toBeNull();
    await screen.findByTestId('plan-task-problem');
    expect(screen.getAllByTestId('plan-task-problem').map((p) => p.textContent)).toEqual(['codex is not installed, so this task cannot start yet.']);
    expect(screen.getAllByTestId('plan-step')).toHaveLength(2);

    fireEvent.click(screen.getByTestId('plan-reject'));
    fireEvent.change(screen.getByTestId('plan-reject-note'), { target: { value: 'split the API' } });
    await act(async () => fireEvent.click(screen.getByTestId('plan-reject-confirm')));
    expect(request).toHaveBeenCalledWith('plan.decide', { roomId: ROOM, planId: id(99), approve: false, note: 'split the API' });
    await act(async () => fireEvent.click(screen.getByTestId('plan-approve')));
    expect(request).toHaveBeenCalledWith('plan.decide', { roomId: ROOM, planId: id(99), approve: true });
  });
});

describe('new room', () => {
  it('shows a disabled agent as not selectable, with the reason, and leaves it out of the room', () => {
    render(
      <TooltipProvider>
        <CreateRoom
          agents={[
            { vendor: 'claude', installed: true, verified: true, experimental: false },
            { vendor: 'codex', installed: true, verified: true, experimental: false },
            { vendor: 'agy', installed: true, verified: true, experimental: false, disabled: 'Temporarily disabled: it ran some commands without asking first. See docs/TODO.md.' },
          ]}
          onCreated={() => undefined}
          onCancel={() => undefined}
        />
      </TooltipProvider>,
    );
    expect(screen.getByTestId('room-agent-claude')).toBeTruthy();
    expect(screen.queryByTestId('room-agent-agy')).toBeNull();
    expect(screen.getByTestId('room-agent-disabled-agy').textContent).toContain('temporarily disabled, see TODO');
    expect([...(screen.getByTestId('room-planner') as HTMLSelectElement).options].map((o) => o.value)).toEqual(['claude', 'codex']);
    expect(screen.getByTestId('room-repo').textContent).toContain('No folder chosen');
  });
});
