// @vitest-environment jsdom
/**
 * M8 in the page: a merge card has no Allow of its own; its review shows the
 * checks, the flags, changes outside the task's files and every file's diff
 * (the agent's code, as text only), and Allow turns on only once all of it
 * has loaded for exactly the card's merge. Apply to my branch shows the
 * daemon's refusal in its words, and Undo is off with the reason.
 */
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { ApplyState, ApprovalCardWire, MergeReviewResult } from '@agent-rooms/protocol';
import { ApprovalCard } from '../components/ApprovalCard';
import { ApplyPanel } from '../components/ApplyPanel';

afterEach(cleanup);

const ROOM = '01a1d138-5bb3-7507-81c0-64eb3390d5cf';
const TASK = '01a1d138-5bb3-7507-81c0-000000000001';
const MERGE = 'a'.repeat(40);
const BASE = 'b'.repeat(40);

function mergeCard(over: Partial<ApprovalCardWire> = {}): ApprovalCardWire {
  return {
    requestId: '01a1d138-5bb3-7507-81c0-000000000099',
    roomId: ROOM,
    agent: 'codex',
    category: 'merge',
    ruleId: 'merge-into-integration',
    reason: 'Every required check passed.',
    action: 'Merge "do a" (codex) into room/x/integration',
    cwd: '/repo',
    scope: 'once',
    expiresAt: new Date(Date.now() + 600_000).toISOString(),
    details: ['Checks: 1 of 1 passed'],
    subject: { kind: 'merge', taskId: TASK, commit: MERGE },
    chain: [],
    remote: false,
    ...over,
  };
}

function review(over: Partial<MergeReviewResult> = {}): MergeReviewResult {
  return {
    taskId: TASK,
    stale: false,
    diffTruncated: false,
    review: {
      ok: true,
      integration_commit: BASE,
      merge_commit: MERGE,
      files: [
        { path: 'src/todo.js', change: 'added' },
        { path: 'docs/x.md', change: 'added' },
      ],
      flags: [{ path: 'package.json', reason: 'package.json scripts changed: they run on install and test' }],
      out_of_lease: ['docs/x.md'],
      vendor_state: [],
      protected: [],
      checks: [{ id: 'tests', label: '`npm test` succeeds', required: true, outcome: 'passed', output: 'Exit code 0.\n<script>alert(1)</script>' }],
      deps: { status: 'cached', packages: 12, scripts: 'off', note: '12 packages from package-lock.json (from the cache), install scripts off' },
    },
    diff: [
      { path: 'src/todo.js', change: 'added', patch: 'diff --git a/src/todo.js b/src/todo.js\n@@ -0,0 +1 @@\n+<img src=x onerror=alert(1)>\n', binary: false, truncated: false },
      { path: 'docs/x.md', change: 'added', patch: 'diff --git a/docs/x.md b/docs/x.md\n@@ -0,0 +1 @@\n+hello\n', binary: false, truncated: false },
    ],
    ...over,
  };
}

function bridge(results: Record<string, unknown | (() => Promise<unknown>)>) {
  const request = vi.fn(async (method: string) => {
    const r = results[method];
    if (r instanceof Error) return { v: 1, id: 1, ok: false, error: { code: 'refused', message: r.message } };
    return { v: 1, id: 1, ok: true, result: typeof r === 'function' ? await (r as () => Promise<unknown>)() : r };
  });
  (window as unknown as { agentRooms: unknown }).agentRooms = { request, onStream: () => () => undefined };
  return request;
}

const withQuery = (node: React.ReactNode) => <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>{node}</QueryClientProvider>;

describe('the merge card', () => {
  it('has no Allow of its own: Allow is in the review, on only once the whole review has loaded', async () => {
    let release: (v: unknown) => void = () => undefined;
    bridge({ 'merge.review': () => new Promise((r) => (release = r)) });
    const onAnswer = vi.fn(async () => undefined);
    const { container } = render(withQuery(<ApprovalCard card={mergeCard()} onAnswer={onAnswer} />));
    expect(screen.queryByTestId('card-allow')).toBeNull();
    expect(screen.getByRole('heading').textContent).toBe('codex finished a task: merge it?');
    fireEvent.click(screen.getByTestId('card-review'));
    const allow = screen.getByTestId('review-allow') as HTMLButtonElement;
    expect(allow.disabled).toBe(true);
    await act(async () => release(review()));
    await screen.findByTestId('review-files');
    expect(allow.disabled).toBe(false);
    // Every file, the flag and the out-of-lease change are on screen.
    expect(screen.getAllByTestId('review-file').map((f) => f.textContent)).toEqual([expect.stringContaining('src/todo.js'), expect.stringContaining('docs/x.md')]);
    expect(screen.getByTestId('review-warnings').textContent).toContain('package.json: package.json scripts changed');
    expect(screen.getByTestId('review-warnings').textContent).toContain('docs/x.md: outside the files this task may change');
    expect(screen.getAllByTestId('review-file')[1]!.textContent).toContain('outside its files');
    expect(screen.getByTestId('review-deps').textContent).toBe('Dependencies: 12 packages from package-lock.json (from the cache), install scripts off. Some packages have install scripts; the checks passed without them.');
    // The agent's code and the check output are text, never markup.
    expect(container.ownerDocument.querySelector('[data-testid="merge-review"] img, [data-testid="merge-review"] script')).toBeNull();
    expect(screen.getByTestId('merge-review').textContent).toContain('+<img src=x onerror=alert(1)>');
    await act(async () => fireEvent.click(allow));
    expect(onAnswer).toHaveBeenCalledWith({ granted: true });
  });

  it('keeps Allow off when the review is for another merge, or stale', async () => {
    bridge({ 'merge.review': review({ stale: true }) });
    render(withQuery(<ApprovalCard card={mergeCard()} onAnswer={async () => undefined} />));
    fireEvent.click(screen.getByTestId('card-review'));
    await screen.findByTestId('review-stale');
    expect((screen.getByTestId('review-allow') as HTMLButtonElement).disabled).toBe(true);
    cleanup();
    bridge({ 'merge.review': review() });
    render(withQuery(<ApprovalCard card={mergeCard({ subject: { kind: 'merge', taskId: TASK, commit: 'c'.repeat(40) } })} onAnswer={async () => undefined} />));
    fireEvent.click(screen.getByTestId('card-review'));
    await screen.findByTestId('review-stale');
    expect((screen.getByTestId('review-allow') as HTMLButtonElement).disabled).toBe(true);
  });

  it('can be denied from the review', async () => {
    bridge({ 'merge.review': review() });
    const onAnswer = vi.fn(async () => undefined);
    render(withQuery(<ApprovalCard card={mergeCard()} onAnswer={onAnswer} />));
    fireEvent.click(screen.getByTestId('card-review'));
    await screen.findByTestId('review-files');
    await act(async () => fireEvent.click(screen.getByTestId('review-deny')));
    expect(onAnswer).toHaveBeenCalledWith({ granted: false });
  });
});

describe('the install scripts card', () => {
  it('is worded as Agent Rooms asking, and needs the typed code', () => {
    render(withQuery(<ApprovalCard card={mergeCard({ category: 'package_install', agent: 'coordinator', typedCode: 'K7M4', subject: { kind: 'install_scripts', taskId: TASK } })} onAnswer={async () => undefined} />));
    expect(screen.getByRole('heading').textContent).toBe('Agent Rooms wants to run install scripts for a check');
    expect((screen.getByTestId('card-allow') as HTMLButtonElement).disabled).toBe(true);
  });
});

describe('Apply to my branch', () => {
  const state = (over: Partial<ApplyState> = {}): ApplyState => ({
    integration: { branch: `room/${ROOM}/integration`, commit: MERGE, baseCommit: BASE, commits: 2 },
    mergedTasks: 1,
    checkout: { branch: 'main', clean: true },
    branches: [
      { name: 'main', commit: BASE, current: true },
      { name: 'feature', commit: BASE, current: false },
    ],
    applies: [
      { applyId: '01a1d138-5bb3-7507-81c0-000000000010', branch: 'agent-work', mode: 'new', after: MERGE, at: '2026-11-15T12:00:00.000Z', undone: false, canUndo: false, undoProblem: 'agent-work has moved since (new commits were added, or it was changed by hand), so Undo is off: nothing of yours will be lost.' },
    ],
    ...over,
  });

  it('asks for a new branch by name, and shows a refusal in the daemon words', async () => {
    const request = bridge({ 'apply.state': state(), 'apply.request': new Error('/repo has uncommitted changes (1 file). Commit or stash them yourself first; Agent Rooms never touches them.') });
    render(withQuery(<ApplyPanel roomId={ROOM} />));
    await screen.findByTestId('apply-panel');
    fireEvent.change(screen.getByTestId('apply-new-name'), { target: { value: 'agent-work-2' } });
    await act(async () => fireEvent.click(screen.getByTestId('apply-request')));
    expect(request).toHaveBeenCalledWith('apply.request', { roomId: ROOM, branch: 'agent-work-2', create: true });
    await waitFor(() => expect(screen.getByTestId('apply-error').textContent).toContain('Commit or stash them yourself first'));
  });

  it('shows earlier applies with Undo off and the reason when the branch moved', async () => {
    bridge({ 'apply.state': state() });
    render(withQuery(<ApplyPanel roomId={ROOM} />));
    await screen.findByTestId('apply-history');
    expect((screen.getByTestId('apply-undo') as HTMLButtonElement).disabled).toBe(true);
    expect(screen.getByTestId('apply-row').textContent).toContain('Undo is off: nothing of yours will be lost.');
    expect(screen.getByTestId('apply-checkout').textContent).toBe('Your folder is on main and has no uncommitted changes.');
  });

  it('picks an existing branch, the checked-out one first', async () => {
    const request = bridge({ 'apply.state': state({ applies: [] }), 'apply.request': { requested: true } });
    render(withQuery(<ApplyPanel roomId={ROOM} />));
    await screen.findByTestId('apply-panel');
    fireEvent.click(screen.getByLabelText('One of my branches'));
    expect((screen.getByTestId('apply-branch') as HTMLSelectElement).value).toBe('main');
    await act(async () => fireEvent.click(screen.getByTestId('apply-request')));
    expect(request).toHaveBeenCalledWith('apply.request', { roomId: ROOM, branch: 'main', create: false });
  });
});
