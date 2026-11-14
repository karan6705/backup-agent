import { cva, type VariantProps } from 'class-variance-authority';
import type { ComponentProps } from 'react';
import { cn } from '../../lib/utils';

const badgeVariants = cva('inline-flex items-center gap-1 whitespace-nowrap rounded-sm px-1.5 py-px text-[11px] font-medium [&_svg]:size-3', {
  variants: {
    variant: {
      default: 'bg-primary-soft text-primary',
      secondary: 'bg-muted text-muted-foreground',
      outline: 'border border-border text-muted-foreground',
      warning: 'bg-warning-soft text-warning-foreground',
      success: 'bg-success-soft text-success',
      destructive: 'bg-destructive-soft text-destructive',
    },
  },
  defaultVariants: { variant: 'default' },
});

export function Badge({ className, variant, ...props }: ComponentProps<'span'> & VariantProps<typeof badgeVariants>) {
  return <span data-slot="badge" className={cn(badgeVariants({ variant }), className)} {...props} />;
}
