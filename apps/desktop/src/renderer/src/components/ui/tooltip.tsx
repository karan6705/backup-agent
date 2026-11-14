import * as T from '@radix-ui/react-tooltip';
import type { ReactNode } from 'react';

export const TooltipProvider = T.Provider;

/** A short hint on hover or focus. Content is our own text, never an agent's. */
export function Tooltip({ content, children, side = 'top' }: { content: ReactNode; children: ReactNode; side?: 'top' | 'bottom' | 'left' | 'right' }) {
  return (
    <T.Provider delayDuration={300}>
      <T.Root>
      <T.Trigger asChild>{children}</T.Trigger>
      <T.Portal>
        <T.Content side={side} sideOffset={6} className="z-50 max-w-72 rounded-md bg-popover px-2 py-1 text-xs text-popover-foreground shadow-card">
          {content}
        </T.Content>
      </T.Portal>
      </T.Root>
    </T.Provider>
  );
}
