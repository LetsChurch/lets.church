/**
 * /about/api/llms.txt: the API guide as Markdown for AI assistants and coding
 * agents (https://llmstxt.org). Unlike the HTML page, it spells out every
 * operation's parameters, body and response, rendered from the OpenAPI
 * document the server builds, so it can't drift from what the API accepts.
 */
import {
  API_ERROR_EXAMPLE,
  API_ERRORS,
  API_LIMITS,
  createUploadExample,
  uploadPartsExample,
} from '@/api/guide';
import { API_SCOPE_CATEGORIES } from '@/api/scopes';

type Schema = {
  $ref?: string;
  type?: string | ReadonlyArray<string>;
  format?: string;
  description?: string;
  enum?: ReadonlyArray<unknown>;
  anyOf?: ReadonlyArray<Schema>;
  oneOf?: ReadonlyArray<Schema>;
  items?: Schema;
  properties?: Record<string, Schema>;
  required?: ReadonlyArray<string>;
  minLength?: number;
  maxLength?: number;
  minimum?: number;
  maximum?: number;
  exclusiveMinimum?: number;
  minItems?: number;
  maxItems?: number;
  pattern?: string;
};

type Parameter = {
  in: string;
  name: string;
  required?: boolean;
  description?: string;
  schema?: Schema;
};

type Operation = {
  summary?: string;
  description?: string;
  tags?: ReadonlyArray<string>;
  security?: ReadonlyArray<Record<string, ReadonlyArray<string>>>;
  parameters?: ReadonlyArray<Parameter>;
  requestBody?: { content?: Record<string, { schema?: Schema }> };
  responses?: Record<string, { content?: Record<string, { schema?: Schema }> }>;
};

export type LlmsTxtDocument = {
  tags?: ReadonlyArray<{ name: string }>;
  paths?: Record<string, Record<string, unknown> | undefined>;
  components?: { schemas?: Record<string, Schema> };
};

const METHODS = ['get', 'post', 'put', 'patch', 'delete'] as const;

// Regexes only help a reader when they are short; the date-time and UUID
// patterns are pages long and `format` already says what they check.
const MAX_PATTERN_LENGTH = 40;

function refName(ref: string) {
  return ref.slice(ref.lastIndexOf('/') + 1);
}

function isErrorSchema(name: string) {
  return name.startsWith('error.');
}

class Renderer {
  /** Named object schemas the reference mentioned, to list under Schemas. */
  readonly mentioned = new Set<string>();

  constructor(private readonly schemas: Record<string, Schema>) {}

  private target(schema: Schema): Schema {
    return schema.$ref ? (this.schemas[refName(schema.$ref)] ?? {}) : schema;
  }

  /** A one-line type: `string`, `"PUBLIC" | "UNLISTED"`, `array of Series`. */
  type(schema: Schema): string {
    if (schema.$ref) {
      const name = refName(schema.$ref);
      const target = this.schemas[name];
      if (target?.enum) return this.type(target);
      this.mentioned.add(name);
      return name;
    }
    const variants = schema.anyOf ?? schema.oneOf;
    if (variants) {
      const nonNull = variants.filter((variant) => variant.type !== 'null');
      const label = nonNull.map((variant) => this.type(variant)).join(' or ');
      return nonNull.length < variants.length ? `${label} or null` : label;
    }
    if (schema.enum) {
      return schema.enum.map((value) => JSON.stringify(value)).join(' | ');
    }
    if (Array.isArray(schema.type)) {
      const types = schema.type as ReadonlyArray<string>;
      const nonNull = types.filter((type) => type !== 'null');
      const label = nonNull
        .map((type) => this.type({ ...schema, type }))
        .join(' or ');
      return nonNull.length < types.length ? `${label} or null` : label;
    }
    if (schema.type === 'array') {
      return `array of ${schema.items ? this.type(schema.items) : 'any'}`;
    }
    if (schema.type === 'string' && schema.format) {
      return `string (${schema.format})`;
    }
    return (schema.type as string | undefined) ?? 'any';
  }

  private constraints(schema: Schema): Array<string> {
    const variants = schema.anyOf ?? schema.oneOf;
    if (variants) {
      return variants.flatMap((variant) =>
        variant.$ref ? [] : this.constraints(variant),
      );
    }
    const out: Array<string> = [];
    if (schema.minLength !== undefined && schema.maxLength !== undefined) {
      out.push(`${schema.minLength}–${schema.maxLength} characters`);
    } else if (schema.maxLength !== undefined) {
      out.push(`at most ${schema.maxLength} characters`);
    } else if (schema.minLength !== undefined) {
      out.push(`at least ${schema.minLength} characters`);
    }
    if (schema.exclusiveMinimum !== undefined) {
      out.push(`more than ${schema.exclusiveMinimum}`);
    }
    // Zod marks every integer with the safe-integer range; that says nothing.
    if (
      schema.minimum !== undefined &&
      schema.minimum !== Number.MIN_SAFE_INTEGER
    ) {
      out.push(`at least ${schema.minimum}`);
    }
    if (
      schema.maximum !== undefined &&
      schema.maximum !== Number.MAX_SAFE_INTEGER
    ) {
      out.push(`at most ${schema.maximum}`);
    }
    const items = (count: number) =>
      `${count} ${count === 1 ? 'item' : 'items'}`;
    if (schema.minItems !== undefined && schema.maxItems !== undefined) {
      out.push(`${schema.minItems}–${items(schema.maxItems)}`);
    } else if (schema.maxItems !== undefined) {
      out.push(`at most ${items(schema.maxItems)}`);
    } else if (schema.minItems !== undefined) {
      out.push(`at least ${items(schema.minItems)}`);
    }
    if (
      schema.pattern &&
      !schema.format &&
      schema.pattern.length <= MAX_PATTERN_LENGTH
    ) {
      out.push(`matches \`${schema.pattern}\``);
    }
    return out;
  }

  private description(schema: Schema): string | undefined {
    if (schema.description) return schema.description;
    const variants = schema.anyOf ?? schema.oneOf;
    return variants?.find((variant) => variant.description)?.description;
  }

  /** The inline object whose fields belong under this one, if any. */
  private nested(schema: Schema): Schema | undefined {
    if (schema.type === 'object' && schema.properties && !schema.$ref) {
      return schema;
    }
    if (schema.type === 'array' && schema.items) {
      return this.nested(schema.items);
    }
    const variants = schema.anyOf ?? schema.oneOf;
    return variants
      ?.map((variant) => this.nested(variant))
      .find((found) => found !== undefined);
  }

  /** One bullet per property, nesting inline objects. */
  fields(schema: Schema, depth = 0): Array<string> {
    const object = this.target(schema);
    const required = new Set(object.required ?? []);
    const indent = '  '.repeat(depth);
    return Object.entries(object.properties ?? {}).flatMap(([name, prop]) => {
      const details = [
        this.type(prop),
        required.has(name) ? 'required' : 'optional',
        ...this.constraints(prop),
      ].join(', ');
      const description = this.description(prop);
      const line = `${indent}- \`${name}\` (${details})${description ? `: ${description}` : ''}`;
      const nested = this.nested(prop);
      return nested ? [line, ...this.fields(nested, depth + 1)] : [line];
    });
  }

  /** How a request or response body is described: a name or its fields. */
  body(schema: Schema): Array<string> {
    if (schema.$ref) {
      return [`\`${this.type(schema)}\` (see Schemas).`];
    }
    return this.fields(schema);
  }
}

function jsonSchema(content?: Record<string, { schema?: Schema }>) {
  return content?.['application/json']?.schema;
}

function operationSection(
  renderer: Renderer,
  method: string,
  path: string,
  operation: Operation,
): Array<string> {
  const lines = [`### ${method.toUpperCase()} ${path}`, ''];
  if (operation.summary) lines.push(`${operation.summary}.`, '');
  if (operation.description) lines.push(operation.description, '');
  const scope = operation.security?.[0]?.bearer?.[0];
  if (scope) lines.push(`Scope: \`${scope}\``, '');

  for (const location of ['path', 'query'] as const) {
    const params = (operation.parameters ?? []).filter(
      (param) => param.in === location,
    );
    if (params.length === 0) continue;
    lines.push(location === 'path' ? 'Path parameters:' : 'Query parameters:');
    for (const param of params) {
      const type = param.schema ? renderer.type(param.schema) : 'string';
      const required = param.required ? 'required' : 'optional';
      lines.push(
        `- \`${param.name}\` (${type}, ${required})${param.description ? `: ${param.description}` : ''}`,
      );
    }
    lines.push('');
  }

  const request = jsonSchema(operation.requestBody?.content);
  if (request) {
    lines.push('JSON body:', ...renderer.body(request), '');
  }
  const response = jsonSchema(operation.responses?.['200']?.content);
  if (response) {
    lines.push('Returns:', ...renderer.body(response), '');
  }
  return lines;
}

export function buildApiLlmsTxt(
  document: LlmsTxtDocument,
  origin: string,
): string {
  const apiUrl = `${origin.replace(/\/+$/, '')}/api/v1`;
  const schemas = document.components?.schemas ?? {};
  const renderer = new Renderer(schemas);

  const scopeLines = API_SCOPE_CATEGORIES.flatMap((category) =>
    category.scopes.map((entry) => `- \`${entry.scope}\`: ${entry.label}`),
  );

  const tagOrder = (document.tags ?? []).map((tag) => tag.name);
  const byTag = new Map<string, Array<string>>(
    tagOrder.map((tag) => [tag, []]),
  );
  for (const [path, item] of Object.entries(document.paths ?? {})) {
    for (const method of METHODS) {
      const operation = item?.[method] as Operation | undefined;
      if (!operation) continue;
      const tag = operation.tags?.[0] ?? 'Other';
      const list = byTag.get(tag) ?? [];
      list.push(...operationSection(renderer, method, path, operation));
      byTag.set(tag, list);
    }
  }
  const reference = [...byTag]
    .filter(([, lines]) => lines.length > 0)
    .flatMap(([tag, lines]) => [`## ${tag}`, '', ...lines]);

  // Every named object schema the reference used, plus the ones those use.
  const schemaLines: Array<string> = [];
  const listed = new Set<string>();
  for (let pending = [...renderer.mentioned]; pending.length > 0;) {
    const name = pending.shift() as string;
    if (listed.has(name) || isErrorSchema(name) || !schemas[name]) continue;
    listed.add(name);
    const schema = schemas[name];
    schemaLines.push(`### ${name}`, '');
    if (schema.description) schemaLines.push(schema.description, '');
    schemaLines.push(...renderer.fields(schema), '');
    pending = [
      ...pending,
      ...[...renderer.mentioned].filter((next) => !listed.has(next)),
    ];
  }

  return [
    "# Let's Church API",
    '',
    "> Upload sermons to a Let's Church channel and manage their details, series, speakers and thumbnails. JSON over HTTPS, authenticated with a Bearer API key.",
    '',
    `- Base URL: ${apiUrl}`,
    `- OpenAPI 3.1 document: ${apiUrl}/openapi.json`,
    `- Human-readable guide: ${origin.replace(/\/+$/, '')}/about/api`,
    '',
    '## Authentication',
    '',
    "A user creates an API key in Let's Church under Account → Security → API keys, choosing its scopes, optionally limiting it to some of their channels, and an expiry. Keys start with `lc_` and are shown once. Send one on every request:",
    '',
    '```',
    'Authorization: Bearer lc_…',
    '```',
    '',
    "A key acts as its owner and can never do more than the owner can in the dashboard. `GET /me` returns the owner's username and the channels they can upload to, with their ids; most operations take a channel id in the path. Ids are UUIDs, and the short forms in lets.church URLs are accepted too.",
    '',
    '## Scopes',
    '',
    'Every operation needs one scope. A key without it gets 403 naming the missing scope.',
    '',
    ...scopeLines,
    '',
    '## Uploading a file',
    '',
    'Files go straight to storage in parts:',
    '',
    '1. `POST /channels/{channelId}/uploads` with the title and other details plus `mimeType` and `sizeBytes`. The response has the new `upload` and a `multipart` object with `partSize` and one presigned URL per part in `partUrls`.',
    "2. Split the file into `partSize` pieces (the last may be smaller). `PUT` each piece to its URL, with no Authorization header, and keep each response's `ETag` header. The URLs work for 12 hours.",
    '3. `POST /channels/{channelId}/uploads/{uploadId}/complete` with `multipart: { id, key }` and `partETags` in part order (quoted or not). Transcoding and then transcription start.',
    '4. Poll `GET /channels/{channelId}/uploads/{uploadId}` for `status`. Once `transcriptReady` is true, speaker labels can be set. Paragraphs can land a few minutes after `status` becomes `ready`, and media with no audio track never gets a transcript.',
    '',
    'A custom thumbnail uses the same steps through `…/thumbnail` and `…/thumbnail/complete`, and must be completed before the file upload is: after that the upload no longer accepts one. `…/abort` deletes an upload whose file was never completed. An upload whose file never arrives is deleted automatically after two days.',
    '',
    'Before importing a library from another platform, `POST /channels/{channelId}/uploads/find-duplicates` checks up to 100 candidates against the channel and returns only the ones that probably exist already.',
    '',
    '```sh',
    createUploadExample(apiUrl),
    '```',
    '',
    '```js',
    uploadPartsExample(apiUrl),
    '```',
    '',
    '## Retrying safely',
    '',
    'Operations that create something accept an optional `idempotencyKey` (a UUID). Generate one per thing created and resend it unchanged on every retry: a retry returns the original result (a retried upload comes back with fresh part URLs) instead of a duplicate. 409 means the first request with that key is still running; wait and retry. 422 means the key was already used with a different body; use a new key. Keys are remembered for 24 hours. Edits and `complete` are safe to retry as they are. A retried `abort` succeeds while the delete is still running and returns 404 once the upload is gone; treat that 404 as done.',
    '',
    '## Errors',
    '',
    'Errors are JSON with `code`, `message` and, for validation errors, `issues`:',
    '',
    '```json',
    API_ERROR_EXAMPLE,
    '```',
    '',
    ...API_ERRORS.map((error) => `- ${error.status}: ${error.when}`),
    '',
    '## Limits',
    '',
    ...API_LIMITS.map((limit) => `- ${limit}`),
    '',
    ...reference,
    '## Schemas',
    '',
    ...schemaLines,
  ]
    .join('\n')
    .replace(/\n{3,}/g, '\n\n')
    .trimEnd()
    .concat('\n');
}
