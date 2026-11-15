import type { PlanWire } from '@agent-rooms/protocol';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { CircleCheck, ClipboardList, FileCode2, Sparkles, TriangleAlert, X } from 'lucide-react';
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

function TaskCard({ task, titles, vendors, problem }: { task: Task; titles: Map<string, string>; vendors: Record<string, string>; problem?: string }) {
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
      {problem && (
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
        if (m.stream === 'event' && m.event.room_id === roomId && m.event.type === 'plan') void client.invalidateQueries({ queryKey: ['plans', roomId] });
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
                  <TaskCard task={t} titles={titles} vendors={vendors} {...(notReady.has(t.owner_agent) ? { problem: notReady.get(t.owner_agent)! } : {})} />
                </ItemBoundary>
              ))}
            </div>
          ))}
        </div>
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
        <footer data-testid="plan-approved-note" className="border-t border-border bg-success-soft px-6 py-2.5 text-[12px] text-success">
          Approved. The agents start on these tasks when task dispatch arrives in the next update.
        </footer>
      )}
    </div>
  );
}
