import { cn } from '../../lib/utils';

export type Status = 'idle' | 'working' | 'waiting' | 'problem' | 'off';

const COLOR: Record<Status, string> = {
  idle: 'bg-subtle-foreground/60',
  working: 'bg-primary animate-pulse-dot',
  waiting: 'bg-warning',
  problem: 'bg-destructive',
  off: 'border border-subtle-foreground/70 bg-transparent',
};

export function StatusDot({ status, className }: { status: Status; className?: string }) {
  return <span data-status={status} aria-hidden="true" className={cn('inline-block size-2 shrink-0 rounded-full', COLOR[status], className)} />;
}
