import { Switch as BaseSwitch } from '@base-ui/react/switch';
import type { ComponentPropsWithoutRef } from 'react';

import { cn } from '@/util/cn';

type SwitchProps = Omit<
  ComponentPropsWithoutRef<typeof BaseSwitch.Root>,
  'className'
> & { className?: string };

/** An on/off setting that applies at once. Give it an `aria-label`. */
export function Switch({ className, ...props }: SwitchProps) {
  return (
    <BaseSwitch.Root
      {...props}
      className={cn(
        'inline-flex h-5 w-9 shrink-0 cursor-pointer items-center rounded-full bg-gray-300 p-0.5 transition-colors outline-none focus-visible:ring-2 focus-visible:ring-brand/45 focus-visible:ring-offset-2 focus-visible:ring-offset-page data-checked:bg-brand data-disabled:cursor-not-allowed data-disabled:opacity-50 motion-reduce:transition-none dark:bg-zinc-700',
        className,
      )}
    >
      <BaseSwitch.Thumb className="size-4 rounded-full bg-white shadow-sm transition-transform data-checked:translate-x-4 motion-reduce:transition-none" />
    </BaseSwitch.Root>
  );
}
