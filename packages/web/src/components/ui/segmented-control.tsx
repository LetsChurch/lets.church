import { Toggle } from '@base-ui/react/toggle';
import { ToggleGroup } from '@base-ui/react/toggle-group';

import { cn } from '@/util/cn';

// Segmented single-select control (replaces Mantine's SegmentedControl) built on
// Base UI's ToggleGroup so it stays keyboard-accessible. Single-select: clicking
// the active option is a no-op (never deselects to empty).
export function SegmentedControl({
  value,
  onChange,
  data,
  disabled,
  label,
}: {
  value: string;
  onChange: (value: string) => void;
  data: ReadonlyArray<{ value: string; label: string }>;
  disabled?: boolean;
  /** Names the group for screen readers. */
  label?: string;
}) {
  return (
    <ToggleGroup
      value={[value]}
      onValueChange={(next) => {
        const v = next[0];
        if (typeof v === 'string') onChange(v);
      }}
      disabled={disabled}
      aria-label={label}
      className="border-fancy-pants inline-flex w-fit items-center gap-0.5 rounded-lg bg-gray-950/5 p-0.5 dark:bg-white/5"
    >
      {data.map((item) => (
        <Toggle
          key={item.value}
          value={item.value}
          className={cn(
            'rounded-md px-3 py-1 font-medium text-secondary text-xs transition-colors hover:text-primary',
            'data-[pressed]:bg-white data-[pressed]:text-primary data-[pressed]:shadow-sm dark:data-[pressed]:bg-zinc-700',
            'disabled:cursor-not-allowed disabled:opacity-60',
          )}
        >
          {item.label}
        </Toggle>
      ))}
    </ToggleGroup>
  );
}
