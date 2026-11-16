import type { ApprovalCardWire, DiffFile, TaskReview } from '@agent-rooms/protocol';
import { useQuery } from '@tanstack/react-query';
import { ChevronRight, CircleCheck, CircleX, FileWarning, GitMerge, ShieldAlert, X } from 'lucide-react';
import { useEffect, useState } from 'react';
import { api } from '../api';
import { useSecondsLeft } from '../hooks';
import { cn } from '../lib/utils';
import { safeLine, safeText } from '../text';
import type { CardAnswer } from './ApprovalCard';
import { Badge } from './ui/badge';
import { Button } from './ui/button';
import { Untrusted } from './Untrusted';

const CHANGE: Record<DiffFile['change'], { label: string; variant: 'success' | 'warning' | 'destructive' | 'secondary' }> = {
  added: { label: 'added', variant: 'success' },
  modified: { label: 'changed', variant: 'warning' },
  deleted: { label: 'deleted', variant: 'destructive' },
  other: { label: 'changed', variant: 'secondary' },
};

const OUTCOME: Record<TaskReview['checks'][number]['outcome'], { label: string; variant: 'success' | 'destructive' | 'secondary' }> = {
  passed: { label: 'passed', variant: 'success' },
  failed: { label: 'failed', variant: 'destructive' },
  not_run: { label: 'not run', variant: 'secondary' },
};

/** Lines shown per file before "show all". */
const LINES = 400;

/** One file's unified diff, line by line, as text only (it is the agent's code). */
function DiffBody({ file }: { file: DiffFile }) {
  const [all, setAll] = useState(false);
  if (file.binary) return <p className="px-3 py-2 text-[12px] text-muted-foreground">A binary file. Its contents are not shown.</p>;
  if (!file.patch) return <p className="px-3 py-2 text-[12px] text-muted-foreground">The change is too large to show here. It is on the task's branch.</p>;
  // The header lines (diff --git, index, ---, +++) say nothing the file row does not.
  const lines = file.patch.replace(/\n$/, '').split('\n');
  const start = lines.findIndex((l) => l.startsWith('@@'));
  const body = start < 0 ? lines : lines.slice(start);
  const shown = all ? body : body.slice(0, LINES);
  return (
    <div data-untrusted="agent" title="Written by an agent" className="overflow-x-auto font-mono text-[11.5px] leading-[1.45]">
      {shown.map((l, i) => (
        <div
          key={i}
          className={cn(
            'whitespace-pre px-3',
            l.startsWith('+') && 'bg-success-soft text-success',
            l.startsWith('-') && 'bg-destructive-soft text-destructive',
            l.startsWith('@@') && 'bg-muted text-muted-foreground',
          )}
        >
          {safeText(l, 2_000) || ' '}
        </div>
      ))}
      {!all && body.length > LINES && (
        <button type="button" onClick={() => setAll(true)} className="px-3 py-1.5 text-[12px] font-medium text-primary hover:underline">
          Show all {body.length.toLocaleString()} lines
        </button>
      )}
      {file.truncated && <p className="px-3 py-1.5 text-[12px] text-muted-foreground">Cut to fit. The full change is on the task's branch.</p>}
    </div>
  );
}

/** The checks, as the integrator ran them. Their output is the checked code's own (untrusted). */
export function CheckResults({ review }: { review: TaskReview }) {
  if (review.checks.length === 0) return <p className="text-[12px] text-muted-foreground">The plan has no checks for this task.</p>;
  return (
    <ul data-testid="review-checks" className="space-y-1">
      {review.checks.map((c, i) => (
        <li key={i} className="text-[12px]">
          <details className="group">
            <summary className="flex cursor-pointer list-none items-center gap-1.5">
              <ChevronRight className="size-3.5 shrink-0 text-subtle-foreground transition-transform group-open:rotate-90" />
              {c.outcome === 'passed' ? <CircleCheck className="size-3.5 shrink-0 text-success" /> : <CircleX className="size-3.5 shrink-0 text-destructive" />}
              <span className="min-w-0 flex-1 font-mono text-[11px]">
                <Untrusted text={c.label} from="planner" line max={300} />
              </span>
              <Badge variant={OUTCOME[c.outcome].variant}>{OUTCOME[c.outcome].label}</Badge>
              {!c.required && <Badge variant="outline">optional</Badge>}
            </summary>
            {c.output && <Untrusted text={c.output} from="the checked code" variant="code" max={4_000} className="mt-1 max-h-48 overflow-y-auto" />}
          </details>
        </li>
      ))}
    </ul>
  );
}

/** How the project's dependencies were set up for the checks (daemon text). */
export function DepsLine({ review }: { review: TaskReview }) {
  const d = review.deps;
  if (!d || d.status === 'none') return null;
  const text =
    d.status === 'skipped'
      ? `Dependencies were not installed: ${d.note ?? ''}`
      : d.status === 'failed'
        ? `Installing the dependencies failed: ${d.note ?? ''}`
        : `Dependencies: ${d.note ?? d.status}.${d.scripts === 'off' ? ' Some packages have install scripts; the checks passed without them.' : d.scripts === 'declined' ? ' You chose not to run install scripts.' : ''}`;
  return (
    <p data-testid="review-deps" className={cn('text-[12px]', d.status === 'skipped' || d.status === 'failed' ? 'text-warning-foreground' : 'text-muted-foreground')}>
      {safeLine(text, 1_200)}
    </p>
  );
}

/** What needs a second look: flags, changes outside the task's files, check files it changed, vendor files left out. */
export function ReviewWarnings({ review }: { review: TaskReview }) {
  const rows: Array<{ key: string; tone: 'warning' | 'destructive'; text: string }> = [
    ...review.flags.map((f, i) => ({ key: `f${i}`, tone: 'warning' as const, text: `${f.path}: ${f.reason}` })),
    ...review.out_of_lease.map((p, i) => ({ key: `o${i}`, tone: 'destructive' as const, text: `${p}: outside the files this task may change` })),
    ...review.protected.map((p, i) => ({ key: `p${i}`, tone: 'warning' as const, text: `${p.path}: ${p.reason}` })),
    ...review.vendor_state.map((p, i) => ({ key: `v${i}`, tone: 'warning' as const, text: `${p}: the agent CLI's own file, left out of the merge` })),
  ];
  if (rows.length === 0) return <p className="text-[12px] text-muted-foreground">No flags. Every change is inside the task's planned files.</p>;
  return (
    <ul data-testid="review-warnings" className="space-y-1">
      {rows.map((r) => (
        <li key={r.key} className={cn('flex items-start gap-1.5 rounded-md px-2 py-1 text-[12px]', r.tone === 'destructive' ? 'bg-destructive-soft text-destructive' : 'bg-warning-soft text-warning-foreground')}>
          <FileWarning className="mt-0.5 size-3.5 shrink-0" />
          {/* Paths come from the agent's work: shown as text only. */}
          <span className="min-w-0 [overflow-wrap:anywhere]">{safeLine(r.text, 600)}</span>
        </li>
      ))}
    </ul>
  );
}

/**
 * The merge review, full window: checks, flags, changes outside the task's
 * files, and every changed file's diff. Allow is enabled only once all of it
 * has loaded and it is the exact merge the card is for.
 */
export function MergeReview({ card, onAnswer, onClose }: { card: ApprovalCardWire; onAnswer: (a: CardAnswer) => Promise<void>; onClose: () => void }) {
  const taskId = card.subject?.taskId ?? '';
  const q = useQuery({ queryKey: ['merge-review', card.roomId, taskId, card.subject?.commit], queryFn: () => api.mergeReview(card.roomId, taskId), enabled: Boolean(taskId) });
  const seconds = useSecondsLeft(card.expiresAt);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => e.key === 'Escape' && onClose();
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [onClose]);
  const data = q.data;
  const matches = data !== undefined && data.review.merge_commit === card.subject?.commit && !data.stale;
  const ready = matches && data.review.ok && seconds > 0;
  const answer = async (granted: boolean) => {
    setBusy(true);
    setError(undefined);
    try {
      await onAnswer({ granted });
      onClose();
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setBusy(false);
    }
  };
  const review = data?.review;
  const flagged = new Set([...(review?.flags.map((f) => f.path) ?? []), ...(review?.protected.map((p) => p.path) ?? [])]);
  const outside = new Set(review?.out_of_lease ?? []);
  return (
    <div role="dialog" aria-modal="true" aria-label="Review the merge" data-testid="merge-review" className="fixed inset-0 z-50 flex items-stretch justify-center bg-black/40 p-6">
      <div className="flex min-h-0 w-full max-w-5xl flex-col overflow-hidden rounded-lg border border-border bg-card shadow-card">
        <header className="flex items-center gap-2 border-b border-border px-4 py-3">
          <GitMerge className="size-4 shrink-0 text-primary" />
          <h2 className="min-w-0 flex-1 truncate text-[14px] font-semibold">
            <Untrusted text={card.action} line max={300} />
          </h2>
          <Badge variant={seconds === 0 ? 'secondary' : seconds < 60 ? 'destructive' : 'warning'} className="tabular-nums">
            {seconds > 0 ? `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, '0')} left` : 'expired'}
          </Badge>
          <Button variant="ghost" size="sm" aria-label="Close" onClick={onClose}>
            <X />
          </Button>
        </header>
        <div className="min-h-0 flex-1 overflow-y-auto px-4 py-3">
          {q.isLoading && <p className="text-[13px] text-muted-foreground">Loading the review…</p>}
          {q.error && <p className="text-[13px] text-destructive">{safeLine((q.error as Error).message, 300)}</p>}
          {data && !matches && (
            <p data-testid="review-stale" className="mb-3 flex items-start gap-1.5 rounded-md bg-warning-soft px-2 py-1.5 text-[12px] text-warning-foreground">
              <ShieldAlert className="mt-0.5 size-3.5 shrink-0" />
              This card is for an earlier review: the integration branch moved since. Deny it; the task is checked again.
            </p>
          )}
          {review && (
            <div className="space-y-4">
              <p className="text-[12px] text-muted-foreground">{safeLine(card.reason, 400)}</p>
              <section>
                <h3 className="mb-1.5 text-[11px] font-semibold uppercase tracking-wider text-muted-foreground">Checks (run with no network, on the merged code)</h3>
                <CheckResults review={review} />
                <DepsLine review={review} />
              </section>
              <section>
                <h3 className="mb-1.5 text-[11px] font-semibold uppercase tracking-wider text-muted-foreground">Look at these</h3>
                <ReviewWarnings review={review} />
              </section>
              <section>
                <h3 className="mb-1.5 text-[11px] font-semibold uppercase tracking-wider text-muted-foreground">
                  {data.diff.length} {data.diff.length === 1 ? 'file' : 'files'} changed
                </h3>
                {data.diffTruncated && <p className="mb-2 text-[12px] text-muted-foreground">Some diffs are cut to fit. The full change is on the task's branch.</p>}
                <ul data-testid="review-files" className="space-y-3">
                  {data.diff.map((f) => (
                    <li key={f.path} data-testid="review-file" className={cn('overflow-hidden rounded-md border', outside.has(f.path) ? 'border-destructive/50' : flagged.has(f.path) ? 'border-warning-border' : 'border-border')}>
                      <div className="flex items-center gap-2 border-b border-border bg-muted/60 px-3 py-1.5">
                        <span className="min-w-0 flex-1 truncate font-mono text-[12px]" title={safeLine(f.path, 400)}>
                          {safeLine(f.path, 400)}
                        </span>
                        {outside.has(f.path) && <Badge variant="destructive">outside its files</Badge>}
                        {flagged.has(f.path) && <Badge variant="warning">flagged</Badge>}
                        <Badge variant={CHANGE[f.change].variant}>{CHANGE[f.change].label}</Badge>
                      </div>
                      <DiffBody file={f} />
                    </li>
                  ))}
                </ul>
              </section>
            </div>
          )}
          {error && <p className="mt-2 text-[12px] text-destructive">{safeLine(error, 300)}</p>}
        </div>
        <footer className="flex items-center gap-2 border-t border-border px-4 py-2.5">
          <p className="flex-1 text-[12px] text-muted-foreground">
            {ready ? "Allowing merges into the room's integration branch only. Your own branches and checkout do not change." : 'Allow turns on once the whole review has loaded.'}
          </p>
          <Button data-testid="review-deny" variant="outline" disabled={busy || seconds === 0} onClick={() => void answer(false)}>
            Deny
          </Button>
          <Button data-testid="review-allow" variant="success" disabled={busy || !ready} onClick={() => void answer(true)}>
            Allow the merge
          </Button>
        </footer>
      </div>
    </div>
  );
}
