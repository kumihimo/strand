import type { ComponentProps, ReactNode } from 'react';
import type { LucideIcon } from 'lucide-react';
import { Button } from './ui/button.tsx';
import { Tooltip, TooltipContent, TooltipTrigger } from './ui/tooltip.tsx';

type Side = ComponentProps<typeof TooltipContent>['side'];

/** The tooltip of a control. It shows on hover and on keyboard focus, which a `title` does not. */
export function Hint({ text, side, children }: { text: string; side?: Side; children: ReactNode }) {
  return (
    <Tooltip>
      <TooltipTrigger asChild>{children}</TooltipTrigger>
      <TooltipContent side={side}>{text}</TooltipContent>
    </Tooltip>
  );
}

type P = Omit<ComponentProps<typeof Button>, 'children' | 'size' | 'title' | 'aria-label'> & {
  icon: LucideIcon;
  /** The accessible name, and the tooltip unless `hint` says more. */
  label: string;
  hint?: string;
  side?: Side;
};

/** The one way to make a button with only an icon: it cannot be made without a name and a tooltip. */
export function IconButton({ icon: Icon, label, hint = label, side, variant = 'ghost', ...props }: P) {
  return (
    <Hint text={hint} side={side}>
      <Button type="button" variant={variant} size="icon-xs" aria-label={label} {...props}>
        <Icon aria-hidden="true" />
      </Button>
    </Hint>
  );
}
