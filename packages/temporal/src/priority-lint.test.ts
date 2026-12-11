// The lint rules in scripts/oxlint/temporal-priority.mjs, run through oxlint
// with the repo's config, on small fixtures.
import { execFile } from 'node:child_process';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

import { afterAll, beforeAll, describe, expect, it } from 'vitest';

const run = promisify(execFile);
const CONFIG = fileURLToPath(
  new URL('../../../.oxlintrc.json', import.meta.url),
);
const OXLINT = fileURLToPath(
  new URL('../node_modules/.bin/oxlint', import.meta.url),
);

let dir: string;
beforeAll(async () => {
  dir = await mkdtemp(join(tmpdir(), 'priority-lint-'));
});
afterAll(async () => {
  await rm(dir, { recursive: true, force: true });
});

const PRELUDE = `
import { executeChild, startChild } from '@temporalio/workflow';
declare const client: { workflow: { start: (...a: unknown[]) => unknown; signalWithStart: (...a: unknown[]) => unknown } };
declare function startBackground(name: string, options: object): unknown;
declare function inheritPriority(): { priorityKey: 1 };
declare const wf: () => Promise<void>;
declare const options: object;
declare const PRIORITY_USER: 1;
declare const PRIORITY_REPROCESS: 5;
declare const flag: boolean;
`;

/** Rule codes oxlint reports for `body`, in order. */
async function lint(body: string): Promise<string[]> {
  const file = join(dir, `${Math.random().toString(36).slice(2)}.ts`);
  await writeFile(
    file,
    `${PRELUDE}\nexport async function f() {\n${body}\n}\n`,
  );
  const { stdout } = await run(OXLINT, [
    '-c',
    CONFIG,
    '-f',
    'json',
    file,
  ]).catch((err: { stdout: string }) => err);
  const { diagnostics } = JSON.parse(stdout) as {
    diagnostics: Array<{ code: string }>;
  };
  return diagnostics
    .map((d) => d.code)
    .filter((code) => code.startsWith('temporal('));
}

describe('temporal/require-priority', () => {
  it.each([
    ['startChild', `await startChild(wf, { taskQueue: 'q' });`],
    ['executeChild', `await executeChild(wf, { taskQueue: 'q' });`],
    [
      'client.workflow.start',
      `await client.workflow.start(wf, { taskQueue: 'q' });`,
    ],
    [
      'client.workflow.signalWithStart',
      `await client.workflow.signalWithStart(wf, { taskQueue: 'q' });`,
    ],
    ['startBackground', `await startBackground('w', { taskQueue: 'q' });`],
    ['no options', `await executeChild(wf);`],
    ['options from a variable', `await startChild(wf, options);`],
    ['priority only in a spread', `await startChild(wf, { ...options });`],
  ])('reports a start without priority: %s', async (_, body) => {
    expect(await lint(body)).toEqual(['temporal(require-priority)']);
  });

  it.each([
    ['a constant', `{ priorityKey: PRIORITY_USER }`],
    ['inheritPriority()', `inheritPriority()`],
    [
      'a conditional of both',
      `flag ? inheritPriority() : { priorityKey: PRIORITY_REPROCESS }`,
    ],
  ])('accepts %s', async (_, priority) => {
    expect(
      await lint(
        `await startChild(wf, { taskQueue: 'q', priority: ${priority} });`,
      ),
    ).toEqual([]);
  });
});

describe('temporal/priority-constant', () => {
  it('reports a literal priorityKey', async () => {
    expect(
      await lint(
        `await startChild(wf, { taskQueue: 'q', priority: { priorityKey: 1 } });`,
      ),
    ).toEqual(['temporal(priority-constant)']);
  });

  it('reports a priority from anything but a constant or helper', async () => {
    expect(
      await lint(
        `await startChild(wf, { taskQueue: 'q', priority: options as never });`,
      ),
    ).toEqual(['temporal(priority-constant)']);
  });

  it('reports a priority constant defined outside queues.ts', async () => {
    expect(
      await lint(`const PRIORITY_URGENT = 0; void PRIORITY_URGENT;`),
    ).toEqual(['temporal(priority-constant)']);
  });
});
