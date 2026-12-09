import { Toggle } from '@base-ui/react/toggle';
import { ToggleGroup } from '@base-ui/react/toggle-group';

import { cn } from '@/util/cn';

export type TranscriptLanguageOption = {
  // ISO 639-1 code.
  value: string;
  // Short visible label, e.g. "SV".
  label: string;
  // Full accessible name, e.g. "Swedish (original)".
  name: string;
};

/**
 * Switches the transcript between the language it was preached in and its
 * machine translations. Renders nothing when there's only one language.
 */
export function TranscriptLanguageToggle({
  options,
  value,
  onValueChange,
  className,
}: {
  options: ReadonlyArray<TranscriptLanguageOption>;
  value: string;
  onValueChange: (value: string) => void;
  className?: string;
}) {
  if (options.length < 2) return null;
  return (
    <ToggleGroup
      aria-label="Transcript language"
      value={[value]}
      onValueChange={(next) => {
        // A toggle group lets the pressed item be unpressed; keep one chosen.
        const chosen = next[0];
        if (chosen) onValueChange(chosen);
      }}
      className={cn(
        'flex items-center gap-0.5 rounded-lg bg-zinc-200 p-0.5 dark:bg-zinc-800',
        className,
      )}
    >
      {options.map((option) => (
        <Toggle
          key={option.value}
          value={option.value}
          aria-label={option.name}
          title={option.name}
          className={cn(
            'text-secondary rounded-md px-2 py-0.5 text-xs font-semibold uppercase transition-colors',
            'hover:text-primary focus-visible:outline-2 focus-visible:outline-blue-500',
            'data-[pressed]:text-primary data-[pressed]:bg-white dark:data-[pressed]:bg-zinc-950',
          )}
        >
          {option.label}
        </Toggle>
      ))}
    </ToggleGroup>
  );
}
