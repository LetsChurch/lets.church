import { useId } from 'react';

import {
  API_SCOPE_CATEGORIES,
  type ApiScope,
  type ApiScopeCategory,
} from '@/api/scopes';
import { Checkbox, CheckboxGroup, InputWrapper } from '@/components/ui';

type Props = {
  value: ReadonlyArray<ApiScope>;
  onChange: (value: ApiScope[]) => void;
  error?: string;
};

/**
 * Pick an API key's scopes: tick a whole category, or drill into it and pick
 * some of its scopes. A category's checkbox shows a dash when only part of
 * it is granted. Built on Base UI's CheckboxGroup `parent` checkbox, so
 * keyboard use and the mixed state are announced correctly.
 */
export function ApiKeyScopePicker({ value, onChange, error }: Props) {
  const selected = new Set<ApiScope>(value);

  const setCategory = (category: ApiScopeCategory, next: string[]) => {
    const inCategory = new Set<string>(
      category.scopes.map((entry) => entry.scope),
    );
    const kept = value.filter((scope) => !inCategory.has(scope));
    onChange([
      ...kept,
      ...category.scopes
        .map((entry) => entry.scope)
        .filter((scope) => next.includes(scope)),
    ]);
  };

  return (
    <InputWrapper
      label="Permissions"
      description="What this key may do. It can never do more than you can in a channel."
      error={error}
      required
    >
      <div className="flex flex-col gap-3 pt-1">
        {API_SCOPE_CATEGORIES.map((category) => (
          <ScopeCategory
            key={category.id}
            category={category}
            selected={selected}
            onChange={(next) => setCategory(category, next)}
          />
        ))}
      </div>
    </InputWrapper>
  );
}

function ScopeCategory({
  category,
  selected,
  onChange,
}: {
  category: ApiScopeCategory;
  selected: ReadonlySet<ApiScope>;
  onChange: (next: string[]) => void;
}) {
  const labelId = useId();
  const all: string[] = category.scopes.map((entry) => entry.scope);
  const value = all.filter((scope) => selected.has(scope as ApiScope));

  // A one-scope category needs no drill-in: the category is the scope.
  if (all.length === 1) {
    const [only] = category.scopes;
    return (
      <Checkbox
        label={category.label}
        description={only.label}
        checked={value.length === 1}
        onChange={(checked) => onChange(checked ? all : [])}
      />
    );
  }

  return (
    <CheckboxGroup
      aria-labelledby={labelId}
      value={value}
      onValueChange={onChange}
      allValues={all}
    >
      <div id={labelId}>
        <Checkbox parent label={category.label} />
      </div>
      <div className="ml-6 flex flex-col gap-2">
        {category.scopes.map((entry) => (
          <Checkbox
            key={entry.scope}
            value={entry.scope}
            label={entry.label}
            description={<code>{entry.scope}</code>}
          />
        ))}
      </div>
    </CheckboxGroup>
  );
}
