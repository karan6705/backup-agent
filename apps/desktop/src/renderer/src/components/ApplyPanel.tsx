import type { ApplyWire } from '@agent-rooms/protocol';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { GitBranch, GitBranchPlus, Undo2 } from 'lucide-react';
import { useEffect, useState } from 'react';
import { api, onStream } from '../api';
import { cn } from '../lib/utils';
import { safeLine } from '../text';
import { Badge } from './ui/badge';
import { Button } from './ui/button';
import { Input } from './ui/input';

const short = (sha?: string) => (sha ?? '').slice(0, 8);
const MODE: Record<ApplyWire['mode'], string> = { new: 'new branch', fast_forward: 'fast-forward', merge: 'merge commit' };

/**
 * Apply to my branch: bring the room's integration branch into one of the
 * owner's branches, or a new one. The daemon checks it first (clean folder,
 * no conflict) and asks with its own card; Undo works while nothing was
 * added on top. Nothing is pushed.
 */
export function ApplyPanel({ roomId }: { roomId: string }) {
  const client = useQueryClient();
  const state = useQuery({ queryKey: ['apply-state', roomId], queryFn: () => api.applyState(roomId) });
  const [target, setTarget] = useState<'existing' | 'new'>('new');
  const [branch, setBranch] = useState('');
  const [name, setName] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();
  const [sent, setSent] = useState<string>();
  useEffect(
    () =>
      onStream((m) => {
        if (m.stream === 'event' && m.event.room_id === roomId && (m.event.type === 'repo' || m.event.type === 'task')) void client.invalidateQueries({ queryKey: ['apply-state', roomId] });
      }),
    [client, roomId],
  );
  const s = state.data;
  if (!s?.integration) return null;
  const branches = s.branches;
  const chosen = target === 'new' ? name.trim() : branch || branches.find((b) => b.current)?.name || '';
  const request = async () => {
    setBusy(true);
    setError(undefined);
    setSent(undefined);
    try {
      await api.applyRequest(roomId, chosen, target === 'new');
      setSent(`Asked. Check the card in Waiting for you to apply to ${chosen}.`);
      await client.invalidateQueries({ queryKey: ['apply-state', roomId] });
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setBusy(false);
    }
  };
  const undo = async (applyId: string) => {
    setError(undefined);
    setSent(undefined);
    try {
      await api.applyUndo(roomId, applyId);
      setSent('Asked. Check the card in Waiting for you to undo.');
    } catch (err) {
      setError((err as Error).message);
    }
  };
  const nothing = s.integration.commits === 0;
  return (
    <section data-testid="apply-panel" className="mt-6 max-w-3xl rounded-lg border border-border p-4 text-[13px]">
      <h4 className="mb-1 flex items-center gap-1.5 text-[11px] font-semibold uppercase tracking-wider text-muted-foreground">
        <GitBranch className="size-3.5" />
        Apply to my branch
      </h4>
      <p className="mb-3 text-[12px] text-muted-foreground">
        {nothing
          ? "Nothing is merged into the room's integration branch yet. Merged tasks show up here."
          : `The room's work: ${s.mergedTasks} merged ${s.mergedTasks === 1 ? 'task' : 'tasks'}, ${s.integration.commits} ${s.integration.commits === 1 ? 'commit' : 'commits'} on ${safeLine(s.integration.branch, 200)} (${short(s.integration.commit)}). Agent Rooms never pushes; push yourself when you are ready.`}
      </p>
      <p data-testid="apply-checkout" className={cn('mb-3 rounded-md px-2 py-1 text-[12px]', s.checkout.clean ? 'bg-muted text-muted-foreground' : 'bg-warning-soft text-warning-foreground')}>
        {s.checkout.clean ? `Your folder is on ${safeLine(s.checkout.branch ?? 'a detached commit', 200)} and has no uncommitted changes.` : safeLine(s.checkout.problem ?? 'Your folder has uncommitted changes.', 600)}
      </p>
      {!nothing && (
        <div className="space-y-2">
          <div className="flex flex-wrap items-center gap-3 text-[12px]">
            <label className="flex items-center gap-1.5">
              <input type="radio" name={`apply-${roomId}`} checked={target === 'new'} onChange={() => setTarget('new')} />A new branch
            </label>
            <label className="flex items-center gap-1.5">
              <input type="radio" name={`apply-${roomId}`} checked={target === 'existing'} onChange={() => setTarget('existing')} />
              One of my branches
            </label>
          </div>
          <div className="flex items-center gap-2">
            {target === 'new' ? (
              <Input data-testid="apply-new-name" value={name} onChange={(e) => setName(e.target.value)} placeholder="agent-work" maxLength={200} autoComplete="off" spellCheck={false} className="h-8 font-mono" />
            ) : (
              <select
                data-testid="apply-branch"
                value={chosen}
                onChange={(e) => setBranch(e.target.value)}
                className="h-8 min-w-0 flex-1 rounded-md border border-input bg-background px-2 font-mono text-[12px]"
              >
                {branches.map((b) => (
                  <option key={b.name} value={b.name}>
                    {safeLine(b.name, 200)}
                    {b.current ? ' (checked out here)' : b.checkedOutAt ? ' (checked out elsewhere)' : ''}
                  </option>
                ))}
              </select>
            )}
            <Button data-testid="apply-request" size="sm" disabled={busy || !chosen} onClick={() => void request()}>
              <GitBranchPlus />
              Apply to my branch
            </Button>
          </div>
          <p className="text-[12px] text-subtle-foreground">
            Checked first: your folder must be clean, and the branch must take the work without a conflict. A fast-forward when possible, otherwise a normal merge commit. Nothing is forced and your history is not rewritten.
          </p>
        </div>
      )}
      {sent && <p className="mt-2 text-[12px] text-success">{sent}</p>}
      {error && (
        <p data-testid="apply-error" className="mt-2 text-[12px] text-destructive">
          {safeLine(error, 600)}
        </p>
      )}
      {s.applies.length > 0 && (
        <ul data-testid="apply-history" className="mt-3 space-y-1.5 border-t border-border pt-3">
          {[...s.applies].reverse().map((a) => (
            <li key={a.applyId} data-testid="apply-row" className="text-[12px]">
              <div className="flex items-center gap-2">
                <span className="min-w-0 flex-1 truncate">
                  <span className="font-mono">{safeLine(a.branch, 200)}</span> · {MODE[a.mode]} · {a.before ? `${short(a.before)} → ` : ''}
                  {short(a.after)}
                  {a.at ? ` · ${new Date(a.at).toLocaleString([], { dateStyle: 'medium', timeStyle: 'short' })}` : ''}
                </span>
                {a.undone ? (
                  <Badge variant="secondary">undone</Badge>
                ) : (
                  <Button data-testid="apply-undo" size="sm" variant="outline" className="h-6 px-2 text-[12px]" disabled={!a.canUndo} onClick={() => void undo(a.applyId)}>
                    <Undo2 />
                    Undo
                  </Button>
                )}
              </div>
              {!a.undone && !a.canUndo && a.undoProblem && <p className="text-subtle-foreground">{safeLine(a.undoProblem, 400)}</p>}
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}
