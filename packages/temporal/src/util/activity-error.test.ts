import { ApplicationFailure } from '@temporalio/activity';
import { DrizzleQueryError } from 'drizzle-orm';
import { describe, expect, it } from 'vitest';

import {
  asError,
  compactActivityError,
  compactActivityErrors,
} from './activity-error';

function pgError(message: string, code: string) {
  return Object.assign(new Error(message), { code, severity: 'ERROR' });
}

function bigInsertError() {
  const params = [
    'upload-id',
    'x'.repeat(3_000_000), // words JSON, embeddings, text
  ];
  return new DrizzleQueryError(
    'insert into "transcript_paragraph" ("id", "words") values (default, $1)',
    params,
    pgError(
      'could not serialize access due to read/write dependencies',
      '40001',
    ),
  );
}

describe('compactActivityError', () => {
  it('drops a failed query’s params and keeps its driver error', () => {
    const err = bigInsertError();
    const out = compactActivityError(err);

    expect(out).toBe(err);
    expect(err.name).toBe('DrizzleQueryError');
    expect(err.params).toEqual([]);
    expect(err.message).toBe(
      'Failed query: insert into "transcript_paragraph" ("id", "words") values (default, $1)',
    );
    expect(err.stack?.length).toBeLessThan(10_000);
    expect(err.stack).toMatch(/^DrizzleQueryError: Failed query: insert/);
    expect(err.cause).toMatchObject({ code: '40001' });
  });

  it('replaces a stack header formatted before compaction', () => {
    const err = bigInsertError();
    // A logger read the stack first, while the name was still "Error".
    expect(err.stack?.length).toBeGreaterThan(3_000_000);
    compactActivityError(err);

    expect(err.stack?.length).toBeLessThan(10_000);
    expect(err.stack).toMatch(
      /^DrizzleQueryError: Failed query: insert[^\n]*\n\s+at /,
    );
  });

  it('truncates a huge message anywhere in the cause chain, keeping both ends', () => {
    const inner = new Error(`start ${'y'.repeat(100_000)} end`);
    const outer = new Error('activity failed', { cause: inner });
    compactActivityError(outer);

    expect(outer.message).toBe('activity failed');
    expect(inner.message.length).toBeLessThan(9_000);
    expect(inner.message).toMatch(
      /^start y+\n… \d+ characters omitted …\ny+ end$/,
    );
  });

  it('keeps an ApplicationFailure’s class and retry flag', () => {
    const err = ApplicationFailure.nonRetryable('z'.repeat(50_000), 'Bad');
    compactActivityError(err);

    expect(err).toBeInstanceOf(ApplicationFailure);
    expect(err.nonRetryable).toBe(true);
    expect(err.type).toBe('Bad');
    expect(err.message.length).toBeLessThan(9_000);
  });

  it('leaves small errors and non-errors alone', () => {
    const err = new Error('small');
    const stack = err.stack;
    expect(compactActivityError(err)).toBe(err);
    expect(err.stack).toBe(stack);
    expect(compactActivityError('nope')).toBe('nope');
  });
});

describe('compactActivityErrors interceptor', () => {
  it('passes results through and compacts thrown errors', async () => {
    const { inbound } = compactActivityErrors();
    await expect(inbound.execute(1, async (n) => n + 1)).resolves.toBe(2);

    const err = bigInsertError();
    await expect(
      inbound.execute(undefined, async () => {
        throw err;
      }),
    ).rejects.toBe(err);
    expect(err.message.length).toBeLessThan(1_000);
  });
});

describe('asError', () => {
  it('wraps other values and trims errors', () => {
    expect(asError('boom').message).toBe('boom');
    const error = new DrizzleQueryError('insert', ['x'.repeat(1_000_000)]);
    expect(asError(error)).toBe(error);
    expect(error.message.length).toBeLessThan(1_000);
  });
});
