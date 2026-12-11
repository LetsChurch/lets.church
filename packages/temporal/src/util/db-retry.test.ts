import { DrizzleQueryError } from 'drizzle-orm';
import { describe, expect, it, vi } from 'vitest';

import { isSerializationFailure, retrySerializable } from './db-retry';

function serializationFailure() {
  return new DrizzleQueryError(
    'insert into "transcript_paragraph" ...',
    [],
    Object.assign(new Error('could not serialize access'), { code: '40001' }),
  );
}

describe('isSerializationFailure', () => {
  it('finds the code on a wrapped driver error or the error itself', () => {
    expect(isSerializationFailure(serializationFailure())).toBe(true);
    expect(
      isSerializationFailure(Object.assign(new Error('x'), { code: '40001' })),
    ).toBe(true);
  });

  it('is false for other errors', () => {
    expect(
      isSerializationFailure(Object.assign(new Error('x'), { code: '23505' })),
    ).toBe(false);
    expect(isSerializationFailure(new Error('x'))).toBe(false);
    expect(isSerializationFailure(undefined)).toBe(false);
  });
});

describe('retrySerializable', () => {
  it('runs the transaction again after a serialization failure', async () => {
    const run = vi
      .fn<() => Promise<string>>()
      .mockRejectedValueOnce(serializationFailure())
      .mockRejectedValueOnce(serializationFailure())
      .mockResolvedValueOnce('ok');

    await expect(retrySerializable(run)).resolves.toBe('ok');
    expect(run).toHaveBeenCalledTimes(3);
  });

  it('does not retry other errors', async () => {
    const err = Object.assign(new Error('duplicate key'), { code: '23505' });
    const run = vi.fn<() => Promise<string>>().mockRejectedValue(err);

    await expect(retrySerializable(run)).rejects.toBe(err);
    expect(run).toHaveBeenCalledTimes(1);
  });

  it('gives up after its retries', async () => {
    const run = vi
      .fn<() => Promise<string>>()
      .mockRejectedValue(serializationFailure());

    await expect(retrySerializable(run)).rejects.toBeInstanceOf(
      DrizzleQueryError,
    );
    expect(run).toHaveBeenCalledTimes(6);
  });
});
