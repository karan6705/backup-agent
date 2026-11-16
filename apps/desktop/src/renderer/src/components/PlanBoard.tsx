import type { PatchWire, PlanWire, TaskWire } from '@agent-rooms/protocol';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { ChevronRight, CircleCheck, ClipboardList, FileCode2, FileDiff, GitMerge, Play, RotateCcw, Sparkles, Trash2, TriangleAlert, X } from 'lucide-react';
import { useEffect, useState } from 'react';
import { api, onStream } from '../api';
import { cn } from '../lib/utils';
import { safeLine } from '../text';
import { AgentAvatar } from './ui/avatar';
import { Badge } from './ui/badge';
import { Button } from './ui/button';
import { Card } from './ui/card';
import { Textarea } from './ui/input';
import { Untrusted } from './Untrusted';
import { ItemBoundary } from '../ErrorBoundary';
import { useLive } from '../live';
import { ApplyPanel } from './ApplyPanel';
import { CheckResults, DepsLine, ReviewWarnings } from './MergeReview';

type Task = PlanWire['tasks'][number];

/** Tasks in steps: a task's step is one after the latest step it waits for. */
export function planSteps(tasks: Task[]): Task[][] {
  const byId = new Map(tasks.map((t) => [t.id, t]));
  const depth = new Map<string, number>();
  const visit = (t: Task, seen: Set<string>): number => {
    const known = depth.get(t.id);
    if (known !== undefined) return known;
    if (seen.has(t.id)) return 0; // the daemon refuses cycles; never loop here
    seen.add(t.id);
    const d = Math.max(-1, ...t.depends_on.map((id) => (byId.has(id) ? visit(byId.get(id)!, seen) : -1))) + 1;
    depth.set(t.id, d);
    return d;
  };
  for (const t of tasks) visit(t, new Set());
  const steps: Task[][] = [];
  for (const t of tasks) (steps[depth.get(t.id)!] ??= []).push(t);
  return steps.filter(Boolean);
}

const STATUS: Record<
  PlanWire['status'],
  {
    label: string;
    variant: 'warning' | 'success' | 'destructive' | 'secondary';
  }
> = {
  proposed: { label: 'Waiting for you', variant: 'warning' },
  approved: { label: 'Approved', variant: 'success' },
  rejected: { label: 'Rejected', variant: 'destructive' },
  superseded: { label: 'Replaced', variant: 'secondary' },
};

/** An acceptance check in words. */
const plural = (n: number, one: string, many: string) => `${n} ${n === 1 ? one : many}`;
const list = (items: string[]) => (items.length <= 1 ? (items[0] ?? '') : `${items.slice(0, -1).join(', ')} and ${items.at(-1)}`);
/** A file check's pattern is a regular expression (engine/src/verify/runner.ts); one without special characters is plain text. */
const isPlainText = (pattern: string) => !/[\\^$.|?*+()[\]{}]/.test(pattern);

/** What a check proves, in plain words. */
export function checkText(c: Task['acceptance_checks'][number]): string {
  const s = c.spec;
  switch (s.type) {
    case 'command':
      return `\`${[s.cmd, ...s.args].join(' ')}\` succeeds`;
    case 'http':
      return `${s.url} answers${s.expectStatus ? ` with status ${s.expectStatus}` : ''}`;
    case 'file':
      if (s.exists === false) return `${s.path} does not exist`;
      if (s.matches === undefined || s.matches === '') return `${s.path} exists`;
      return isPlainText(s.matches) ? `${s.path} contains \`${s.matches}\`` : `${s.path} has text matching the pattern \`${s.matches}\``;
    case 'diff_policy': {
      const parts = [
        s.maxFiles ? `at most ${plural(s.maxFiles, 'file changes', 'files change')}` : '',
        s.requirePaths?.length ? `${list(s.requirePaths)} ${s.requirePaths.length === 1 ? 'is' : 'are'} changed` : '',
        s.forbidPaths?.length ? `${list(s.forbidPaths)} ${s.forbidPaths.length === 1 ? 'is' : 'are'} left alone` : '',
      ].filter(Boolean);
      return parts.length > 0 ? parts.join('; ') : 'the change stays within its files';
    }
  }
}

const TASK_STATE: Record<TaskWire['status'], { label: string; variant: 'secondary' | 'warning' | 'success' | 'destructive' | 'default' }> = {
  planned: { label: 'Waiting to start', variant: 'secondary' },
  working: { label: 'Working', variant: 'default' },
  verifying: { label: 'Done, being checked', variant: 'success' },
  done: { label: 'Merged', variant: 'success' },
  failed: { label: 'Failed', variant: 'destructive' },
  stopped: { label: 'Stopped', variant: 'warning' },
};

/** Where a task stands, for its card: state, why it failed or stopped, its turns and cost, and Retry. */
function TaskState({ roomId, state, waiting }: { roomId: string; state: TaskWire; waiting: string[] }) {
  const client = useQueryClient();
  const [error, setError] = useState<string>();
  const s = TASK_STATE[state.status];
  const cardWaiting = useLive((l) => Object.values(l.cards).some((c) => c.subject?.kind === 'merge' && c.subject.taskId === state.taskId));
  const review = state.review;
  const label =
    state.status === 'planned' && waiting.length > 0
      ? 'Waiting for its dependencies to merge'
      : state.status === 'verifying' && review?.ok
        ? cardWaiting
          ? 'Checks passed: waiting for your review'
          : 'Checks passed: not merged yet'
        : s.label;
  const reviewAgain = async () => {
    setError(undefined);
    try {
      await api.mergeRequest(roomId, state.taskId);
    } catch (err) {
      setError((err as Error).message);
    }
  };
  const retry = async () => {
    setError(undefined);
    try {
      await api.taskRetry(roomId, state.taskId);
      await client.invalidateQueries({ queryKey: ['tasks', roomId] });
    } catch (err) {
      setError((err as Error).message);
    }
  };
  return (
    <div data-testid="task-state" data-status={state.status} className="space-y-1.5 rounded-md bg-muted/60 px-2 py-1.5 text-[12px]">
      <div className="flex items-center gap-2">
        <Badge variant={s.variant}>{label}</Badge>
        {state.turns > 0 && (
          <span className="text-subtle-foreground">
            {state.turns} {state.turns === 1 ? 'turn' : 'turns'}
            {state.costUsd > 0 ? ` · $${state.costUsd.toFixed(2)}` : ''}
          </span>
        )}
        {(state.status === 'failed' || state.status === 'stopped') && (
          <Button data-testid="task-retry" size="sm" variant="outline" className="ml-auto h-6 px-2 text-[12px]" onClick={() => void retry()}>
            <RotateCcw />
            Retry
          </Button>
        )}
        {state.status === 'verifying' && review?.ok && !cardWaiting && (
          <Button data-testid="task-review" size="sm" variant="outline" className="ml-auto h-6 px-2 text-[12px]" onClick={() => void reviewAgain()}>
            <GitMerge />
            Review the merge
          </Button>
        )}
      </div>
      {state.status === 'done' && state.mergedCommit && <p className="text-muted-foreground">In the room's integration branch at {state.mergedCommit.slice(0, 8)}.</p>}
      {review && (state.status === 'verifying' || state.status === 'failed') && (
        <details data-testid="task-review-details" className="group" open={state.status === 'failed' && !review.ok}>
          <summary className="flex cursor-pointer list-none items-center gap-1 text-muted-foreground hover:text-foreground">
            <ChevronRight className="size-3.5 transition-transform group-open:rotate-90" />
            The integrator's checks ({review.checks.filter((c) => c.outcome === 'passed').length} of {review.checks.length} passed
            {review.flags.length + review.out_of_lease.length > 0 ? `, ${review.flags.length + review.out_of_lease.length} to look at` : ''})
          </summary>
          <div className="mt-1.5 space-y-2">
            <CheckResults review={review} />
            <DepsLine review={review} />
            <ReviewWarnings review={review} />
          </div>
        </details>
      )}
      {state.note && <p className="text-muted-foreground">{safeLine(state.note, 300)}</p>}
      {state.summary && (
        <p className="text-muted-foreground">
          <Untrusted text={state.summary} from={state.owner} line max={300} />
        </p>
      )}
      {error && <p className="text-destructive">{safeLine(error, 300)}</p>}
    </div>
  );
}

/** Unfinished work saved from failed or stopped tasks: readable only by the owner, kept 7 days, deletable now. */
function SavedWork({ roomId, patches }: { roomId: string; patches: PatchWire[] }) {
  const client = useQueryClient();
  const [error, setError] = useState<string>();
  if (patches.length === 0) return null;
  const remove = async (taskId: string) => {
    setError(undefined);
    try {
      await api.patchDelete(roomId, taskId);
      await client.invalidateQueries({ queryKey: ['patches', roomId] });
    } catch (err) {
      setError((err as Error).message);
    }
  };
  return (
    <section data-testid="saved-work" className="mt-6 max-w-3xl">
      <h4 className="mb-2 text-[11px] font-semibold uppercase tracking-wider text-muted-foreground">Unfinished work saved as patches</h4>
      <ul className="space-y-2">
        {patches.map((p) => (
          <li key={p.taskId} data-testid={`patch-${p.taskId}`} className="rounded-md border border-border px-3 py-2 text-[12px]">
            <div className="flex items-center gap-2">
              <FileDiff className="size-4 shrink-0 text-subtle-foreground" />
              <span className="min-w-0 flex-1 truncate">
                <span className="font-medium">{safeLine(p.agent, 32)}</span> on <Untrusted text={p.title} line max={120} /> · {p.files} {p.files === 1 ? 'file' : 'files'}
              </span>
              <Button data-testid={`patch-delete-${p.taskId}`} size="sm" variant="outline" className="h-6 px-2 text-[12px]" onClick={() => void remove(p.taskId)}>
                <Trash2 />
                Delete now
              </Button>
            </div>
            {p.secretWarning && (
              <p data-testid="patch-secret-warning" className="mt-1.5 flex items-start gap-1.5 rounded-md bg-warning-soft px-2 py-1 text-warning-foreground">
                <TriangleAlert className="mt-0.5 size-3.5 shrink-0" />
                Something in this patch looks like a secret. It is not shown here; check the patch before you share it.
              </p>
            )}
            <p className="mt-1 text-subtle-foreground">
              Readable only by you. Deleted on {new Date(p.expiresAt).toLocaleDateString([], { dateStyle: 'medium' })}.{' '}
              <span className="select-all font-mono text-[11px]">{safeLine(p.path, 300)}</span>
            </p>
          </li>
        ))}
      </ul>
      {error && <p className="mt-1 text-[12px] text-destructive">{safeLine(error, 300)}</p>}
    </section>
  );
}

function TaskCard({ task, titles, vendors, problem, state }: { task: Task; titles: Map<string, string>; vendors: Record<string, string>; problem?: string; state?: { roomId: string; task: TaskWire; waiting: string[] } }) {
  return (
    <Card data-testid="plan-task" className="space-y-2.5 p-3 text-[13px]">
      <div className="flex items-start gap-2">
        <AgentAvatar name={task.owner_agent} {...(vendors[task.owner_agent] ? { vendor: vendors[task.owner_agent] } : {})} size="sm" className="mt-0.5" />
        <div className="min-w-0 flex-1">
          <div className="font-medium leading-snug">
            <Untrusted text={task.title} from="planner" line max={200} />
          </div>
          <div className="text-[12px] text-muted-foreground">{safeLine(task.owner_agent, 32)}</div>
        </div>
      </div>
      {state && <TaskState roomId={state.roomId} state={state.task} waiting={state.waiting} />}
      {problem && (!state || state.task.status === 'planned') && (
        <p data-testid="plan-task-problem" className="flex items-start gap-1.5 rounded-md bg-warning-soft px-2 py-1 text-[12px] text-warning-foreground">
          <TriangleAlert className="mt-0.5 size-3.5 shrink-0" />
          {safeLine(problem, 200)}
        </p>
      )}
      <div>
        <div className="mb-1 text-[11px] font-medium uppercase tracking-wider text-subtle-foreground">Can change</div>
        <div className="flex flex-wrap gap-1">
          {task.allowed_globs.map((g) => (
            <span key={g} className="inline-flex items-center gap-1 rounded-sm bg-muted px-1.5 py-0.5 font-mono text-[11px]">
              <FileCode2 className="size-3 text-subtle-foreground" />
              <Untrusted text={g} line max={120} />
            </span>
          ))}
        </div>
      </div>
      {task.depends_on.length > 0 && (
        <div className="text-[12px] text-muted-foreground">
          After:{' '}
          {task.depends_on.map((id, i) => (
            <span key={id}>
              {i > 0 && ', '}
              <Untrusted text={titles.get(id) ?? 'an unknown task'} line max={80} />
            </span>
          ))}
        </div>
      )}
      {task.acceptance_checks.length > 0 && (
        <div>
          <div className="mb-1 text-[11px] font-medium uppercase tracking-wider text-subtle-foreground">Done when these pass</div>
          <ul className="space-y-0.5">
            {task.acceptance_checks.map((c, i) => (
              <li key={i} className="flex items-center gap-1.5 font-mono text-[11px]">
                <CircleCheck className="size-3 shrink-0 text-subtle-foreground" />
                <Untrusted text={checkText(c)} line max={200} />
              </li>
            ))}
          </ul>
        </div>
      )}
    </Card>
  );
}

/** Ask the planner for a plan: one goal in the owner's words. */
export function StartPlanning({ roomId, planner, onStarted, onCancel }: { roomId: string; planner: string; onStarted: () => void; onCancel: () => void }) {
  const [goal, setGoal] = useState('');
  const [error, setError] = useState<string>();
  const [busy, setBusy] = useState(false);
  const submit = async () => {
    setBusy(true);
    try {
      await api.planStart(roomId, goal.trim());
      onStarted();
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setBusy(false);
    }
  };
  return (
    <Card data-testid="start-planning-form" className="absolute right-6 top-14 z-20 w-96 space-y-3 p-4">
      <div>
        <h3 className="text-[14px] font-semibold">What should the agents build?</h3>
        <p className="text-[12px] text-muted-foreground">{safeLine(planner, 32)} reads the code and proposes tasks for you to approve. Nothing changes until you do.</p>
      </div>
      <Textarea
        data-testid="plan-goal"
        autoFocus
        rows={3}
        maxLength={4_000}
        value={goal}
        onChange={(e) => setGoal(e.target.value)}
        onKeyDown={(e) => {
          if (e.key === 'Enter' && (e.metaKey || e.ctrlKey) && goal.trim()) void submit();
          if (e.key === 'Escape') onCancel();
        }}
        placeholder="Add login with email and password"
      />
      {error && <p className="text-[12px] text-destructive">{safeLine(error, 300)}</p>}
      <div className="flex justify-end gap-2">
        <Button variant="ghost" onClick={onCancel}>
          Cancel
        </Button>
        <Button data-testid="plan-goal-start" disabled={!goal.trim() || busy} onClick={() => void submit()}>
          <Sparkles />
          Plan it
        </Button>
      </div>
    </Card>
  );
}

/** The room's plans: the latest one as steps of task cards, with Approve and Reject while it waits. */
export function PlanBoard({ roomId, vendors, onStartPlanning }: { roomId: string; vendors: Record<string, string>; onStartPlanning: () => void }) {
  const client = useQueryClient();
  const plans = useQuery({
    queryKey: ['plans', roomId],
    queryFn: () => api.plans(roomId),
  });
  const agents = useQuery({ queryKey: ['room-agents', roomId], queryFn: () => api.roomAgents(roomId) });
  const tasks = useQuery({ queryKey: ['tasks', roomId], queryFn: () => api.tasks(roomId) });
  const patches = useQuery({ queryKey: ['patches', roomId], queryFn: () => api.patches(roomId) });
  // Task owners that cannot start: installed, signed in, or keyed (shown on their task cards).
  const notReady = new Map(
    (agents.data ?? [])
      .filter((a) => a.readiness !== 'ready')
      .map((a) => [a.agent, `${a.agent} ${a.readiness === 'not_installed' ? 'is not installed' : a.readiness === 'needs_login' ? 'needs to sign in' : 'is unavailable'}, so this task cannot start yet.`]),
  );
  const [rejecting, setRejecting] = useState(false);
  const [note, setNote] = useState('');
  const [error, setError] = useState<string>();
  const [busy, setBusy] = useState(false);
  useEffect(
    () =>
      onStream((m) => {
        if (m.stream !== 'event' || m.event.room_id !== roomId) return;
        if (m.event.type === 'plan') void client.invalidateQueries({ queryKey: ['plans', roomId] });
        // Task changes, turns, and the coordinator's notes (a saved patch is announced with one).
        if (m.event.type === 'plan' || m.event.type === 'task' || m.event.type === 'agent') void client.invalidateQueries({ queryKey: ['tasks', roomId] });
        if (m.event.type === 'message' && m.event.payload.from === 'coordinator') void client.invalidateQueries({ queryKey: ['patches', roomId] });
      }),
    [client, roomId],
  );
  const list = plans.data ?? [];
  const plan = list.at(-1);
  if (!plan) {
    return (
      <div data-testid="plan-empty" className="flex h-full flex-col items-center justify-center px-8 text-center">
        <div className="mb-3 flex size-10 items-center justify-center rounded-full bg-primary-soft text-primary">
          <ClipboardList className="size-5" />
        </div>
        <h3 className="text-[15px] font-semibold">No plan yet</h3>
        <p className="mt-1 max-w-sm text-[13px] text-muted-foreground">Start planning, and the planner proposes tasks: who does what, which files each may change, and how you will know it works.</p>
        <Button className="mt-4" onClick={onStartPlanning}>
          <Sparkles />
          Start planning
        </Button>
      </div>
    );
  }
  const titles = new Map(plan.tasks.map((t) => [t.id, t.title]));
  const states = new Map((tasks.data ?? []).filter((t) => t.planId === plan.planId).map((t) => [t.taskId, t]));
  const started = [...states.values()].some((t) => t.dispatched);
  const waitingFor = (t: TaskWire) => t.dependsOn.filter((id) => states.get(id)?.status !== 'done');
  const run = async () => {
    setBusy(true);
    setError(undefined);
    try {
      await api.planRun(roomId, plan.planId);
      await client.invalidateQueries({ queryKey: ['tasks', roomId] });
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setBusy(false);
    }
  };
  const status = STATUS[plan.status];
  const decide = async (approve: boolean) => {
    setBusy(true);
    setError(undefined);
    try {
      await api.planDecide(roomId, plan.planId, approve, approve ? undefined : note.trim() || undefined);
      setRejecting(false);
      setNote('');
      await Promise.all([client.invalidateQueries({ queryKey: ['plans', roomId] }), client.invalidateQueries({ queryKey: ['rooms'] })]);
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setBusy(false);
    }
  };
  return (
    <div data-testid="plan-board" className="flex h-full min-h-0 flex-col">
      <div className="min-h-0 flex-1 overflow-y-auto px-6 py-5">
        <div className="mb-4 flex flex-wrap items-center gap-2">
          <h3 data-testid="plan-title" className="text-[15px] font-semibold">
            Plan v{plan.version}
          </h3>
          <Badge data-testid="plan-status" variant={status.variant}>
            {status.label}
          </Badge>
          <span className="text-[12px] text-muted-foreground">
            proposed by {safeLine(plan.proposedBy, 32)} · {plan.tasks.length} {plan.tasks.length === 1 ? 'task' : 'tasks'}
          </span>
        </div>
        {plan.summary && (
          <p className="mb-4 max-w-3xl text-[13px] leading-relaxed text-muted-foreground">
            <Untrusted text={plan.summary} from={plan.proposedBy} variant="rich" />
          </p>
        )}
        {plan.status === 'rejected' && plan.note && <p className="mb-4 text-[13px] text-destructive">You rejected it: {safeLine(plan.note, 500)}</p>}
        <div className="flex gap-3 overflow-x-auto pb-2">
          {planSteps(plan.tasks).map((step, i) => (
            <div key={i} data-testid="plan-step" className="flex w-72 shrink-0 flex-col gap-3">
              <div className="flex items-center gap-1.5 text-[11px] font-semibold uppercase tracking-wider text-muted-foreground">
                Step {i + 1}
                {step.length > 1 && <span className="font-normal normal-case tracking-normal text-subtle-foreground">· {step.length} at the same time</span>}
              </div>
              {step.map((t) => (
                <ItemBoundary key={t.id}>
                  <TaskCard
                    task={t}
                    titles={titles}
                    vendors={vendors}
                    {...(notReady.has(t.owner_agent) ? { problem: notReady.get(t.owner_agent)! } : {})}
                    {...(states.get(t.id)?.dispatched ? { state: { roomId, task: states.get(t.id)!, waiting: waitingFor(states.get(t.id)!) } } : {})}
                  />
                </ItemBoundary>
              ))}
            </div>
          ))}
        </div>
        {started && (
          <ItemBoundary>
            <ApplyPanel roomId={roomId} />
          </ItemBoundary>
        )}
        <SavedWork roomId={roomId} patches={patches.data ?? []} />
        {list.length > 1 && (
          <p className="mt-4 text-[12px] text-subtle-foreground">
            Earlier:{' '}
            {list
              .slice(0, -1)
              .map((p) => `v${p.version} ${STATUS[p.status].label.toLowerCase()}`)
              .join(', ')}
          </p>
        )}
      </div>
      {plan.status === 'proposed' && (
        <footer className="border-t border-border bg-card/50 px-6 py-3">
          {rejecting ? (
            <div className="space-y-2">
              <Textarea
                data-testid="plan-reject-note"
                autoFocus
                rows={2}
                maxLength={2_000}
                value={note}
                onChange={(e) => setNote(e.target.value)}
                placeholder="What should change? The planner gets this and proposes a new version."
              />
              <div className="flex justify-end gap-2">
                <Button variant="ghost" onClick={() => setRejecting(false)}>
                  Cancel
                </Button>
                <Button data-testid="plan-reject-confirm" variant="destructive" disabled={busy} onClick={() => void decide(false)}>
                  <X />
                  {note.trim() ? 'Reject and ask for changes' : 'Reject'}
                </Button>
              </div>
            </div>
          ) : (
            <div className="flex items-center gap-2">
              <p className="flex-1 text-[12px] text-muted-foreground">Approving lets these agents work on the tasks above, each only on its own files. Every risky step still asks you.</p>
              <Button data-testid="plan-reject" variant="outline" onClick={() => setRejecting(true)}>
                Reject
              </Button>
              <Button data-testid="plan-approve" disabled={busy} onClick={() => void decide(true)} className={cn('bg-success hover:bg-success/90')}>
                <CircleCheck />
                Approve plan
              </Button>
            </div>
          )}
          {error && <p className="mt-1.5 text-[12px] text-destructive">{safeLine(error, 300)}</p>}
        </footer>
      )}
      {plan.status === 'approved' && (
        <footer data-testid="plan-approved-note" className="flex items-center gap-2 border-t border-border bg-success-soft px-6 py-2.5 text-[12px] text-success">
          <span className="flex-1">
            {started
              ? 'Approved. Each task runs in its own worktree on its own files; your checkout is not touched. Stop in the chat stops every task.'
              : 'Approved, but its tasks have not started yet.'}
          </span>
          {!started && (
            <Button data-testid="plan-run" size="sm" disabled={busy} onClick={() => void run()}>
              <Play />
              Start the tasks
            </Button>
          )}
          {error && <span className="text-destructive">{safeLine(error, 300)}</span>}
        </footer>
      )}
    </div>
  );
}
