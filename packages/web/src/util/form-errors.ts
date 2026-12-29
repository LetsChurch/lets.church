import type { z } from 'zod';

/**
 * Check a form's values against the schema its API procedure uses, for a form
 * whose own value types differ from the schema's input (nulls, optional
 * fields), so the schema can't be passed to the form as is. Returns the first
 * message for each top-level field, in the shape a TanStack Form validator
 * returns, or undefined when the values are valid.
 */
export function formErrors<Values>(
  schema: z.ZodType,
  values: unknown,
): { fields: Partial<Record<keyof Values & string, string>> } | undefined {
  const result = schema.safeParse(values);
  if (result.success) return undefined;
  const fields: Partial<Record<string, string>> = {};
  for (const { path, message } of result.error.issues) {
    fields[String(path[0])] ??= message;
  }
  return { fields: fields as Partial<Record<keyof Values & string, string>> };
}
