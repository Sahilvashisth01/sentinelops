import * as React from 'react';
import { cva, type VariantProps } from 'class-variance-authority';
import { cn } from '@/utils/cn';

const badgeVariants = cva('inline-flex items-center gap-1 rounded-md border px-1.5 py-0.5 text-[11px] font-medium leading-none', {
  variants: {
    variant: {
      default: 'border-transparent bg-secondary text-secondary-foreground',
      outline: 'text-muted-foreground',
      up: 'border-status-up/25 bg-status-up/10 text-status-up',
      degraded: 'border-status-degraded/25 bg-status-degraded/10 text-status-degraded',
      down: 'border-status-down/25 bg-status-down/10 text-status-down',
      paused: 'border-status-paused/25 bg-status-paused/10 text-status-paused',
      pending: 'border-status-pending/25 bg-status-pending/10 text-status-pending',
      primary: 'border-primary/25 bg-primary/10 text-primary',
    },
  },
  defaultVariants: { variant: 'default' },
});

export interface BadgeProps extends React.HTMLAttributes<HTMLSpanElement>, VariantProps<typeof badgeVariants> {}

export function Badge({ className, variant, ...props }: BadgeProps) {
  return <span className={cn(badgeVariants({ variant }), className)} {...props} />;
}
