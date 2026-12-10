import { describe, expect, it } from 'vitest';

import spec from '../../openapi/api.json';
import { buildApiLlmsTxt, type LlmsTxtDocument } from './llms-txt';

// Rendered from the committed snapshot, which CI keeps equal to what the
// server builds, so this covers every operation the API serves.
const document = spec as unknown as LlmsTxtDocument;
const text = buildApiLlmsTxt(document, 'https://lets.church');

const operations = Object.entries(spec.paths).flatMap(([path, item]) =>
  Object.entries(
    item as Record<string, { security?: Array<{ bearer?: Array<string> }> }>,
  ).map(([method, operation]) => ({
    heading: `### ${method.toUpperCase()} ${path}`,
    scope: operation.security?.[0]?.bearer?.[0],
  })),
);

function section(heading: string) {
  const start = text.indexOf(`${heading}\n`);
  const end = text.indexOf('\n### ', start + heading.length);
  return text.slice(start, end === -1 ? undefined : end);
}

describe('buildApiLlmsTxt', () => {
  it('lists every operation with its scope', () => {
    expect(operations.length).toBeGreaterThan(0);
    for (const { heading, scope } of operations) {
      expect(text).toContain(`${heading}\n`);
      expect(scope).toBeDefined();
      expect(section(heading)).toContain(`Scope: \`${scope}\``);
    }
  });

  it('defines every schema it refers to', () => {
    const referenced = new Set(
      [
        ...text.matchAll(
          /`(\w+)` \(see Schemas\)|(?:\(|array of )([A-Z]\w+)[,)]/g,
        ),
      ]
        .map((match) => match[1] ?? match[2])
        .filter((name): name is string => name !== undefined),
    );
    expect(referenced.size).toBeGreaterThan(0);
    for (const name of referenced) {
      expect(text).toContain(`\n### ${name}\n`);
    }
  });

  it('renders types and bounds readably', () => {
    expect(text).not.toMatch(/undefined|\[object |,null|9007199254740991/);
    expect(section('### POST /channels/{channelId}/uploads')).toContain(
      '- `title` (string, required, 1–255 characters)',
    );
    expect(section('### Upload')).toContain(
      '- `title` (string or null, required)',
    );
    expect(text).toContain(
      '- `candidates` (array of object, required, 1–100 items)',
    );
  });

  it('uses the given origin for every URL', () => {
    const local = buildApiLlmsTxt(document, 'https://example.localhost/');
    expect(local).toContain('Base URL: https://example.localhost/api/v1\n');
    expect(local).not.toContain('https://lets.church');
  });
});
