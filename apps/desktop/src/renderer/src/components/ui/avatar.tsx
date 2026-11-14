import { cn } from '../../lib/utils';
import { safeLine } from '../../text';

const KNOWN = new Set(['claude', 'codex', 'agy', 'grok', 'gemini', 'opencode']);

/** The agent's color: its vendor's hue, or a neutral one. */
export function agentColor(name: string, vendor?: string): string {
  const v = vendor && KNOWN.has(vendor) ? vendor : KNOWN.has(name) ? name : 'other';
  return `var(--agent-${v})`;
}

/** A round initial in the agent's color. */
export function AgentAvatar({ name, vendor, size = 'md', className }: { name: string; vendor?: string; size?: 'sm' | 'md'; className?: string }) {
  const initial = safeLine(name, 8).charAt(0).toUpperCase() || '?';
  return (
    <span
      aria-hidden="true"
      style={{ backgroundColor: agentColor(name, vendor) }}
      className={cn('inline-flex shrink-0 select-none items-center justify-center rounded-full font-semibold text-white', size === 'sm' ? 'size-5 text-[10px]' : 'size-7 text-xs', className)}
    >
      {initial}
    </span>
  );
}

export function OwnerAvatar({ className }: { className?: string }) {
  return (
    <span aria-hidden="true" className={cn('inline-flex size-7 shrink-0 select-none items-center justify-center rounded-full bg-foreground text-xs font-semibold text-background', className)}>
      Y
    </span>
  );
}
