import { Toggle } from '@base-ui/react/toggle';
import { ToggleGroup } from '@base-ui/react/toggle-group';

/** Pick one of a few options, shown side by side. */
export function SegmentedToggle<T extends string>({
  label,
  value,
  options,
  onChange,
}: {
  label: string;
  value: T;
  options: ReadonlyArray<{ value: T; label: string }>;
  onChange: (value: T) => void;
}) {
  return (
    <ToggleGroup
      aria-label={label}
      value={[value]}
      onValueChange={([next]) => {
        // Pressing the chosen option would clear it; keep it chosen.
        if (next) onChange(next as T);
      }}
      className="flex items-center gap-0.5 rounded-lg bg-zinc-200 p-0.5 dark:bg-zinc-800"
    >
      {options.map((option) => (
        <Toggle
          key={option.value}
          value={option.value}
          className="text-secondary hover:text-primary data-[pressed]:text-primary rounded-md px-3 py-1 text-sm font-medium transition-colors focus-visible:outline-2 focus-visible:outline-blue-500 data-[pressed]:bg-white dark:data-[pressed]:bg-zinc-950"
        >
          {option.label}
        </Toggle>
      ))}
    </ToggleGroup>
  );
}
