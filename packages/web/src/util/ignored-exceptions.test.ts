import { describe, expect, it } from 'vitest';

import { isIgnoredException } from './ignored-exceptions';

const exception = (value: string) => ({
  event: '$exception',
  properties: { $exception_list: [{ value }] },
});

describe('isIgnoredException', () => {
  it.each([
    'NotAllowedError: play() failed because the user did not interact',
    'AbortError: The play() request was interrupted by a call to pause().',
    'Script error.',
    'AbortError: Fetch is aborted',
    'Non-Error promise rejection captured with value: Object Not Found Matching Id:2, MethodName:update, ParamCount:4',
  ])('ignores %s', (value) => {
    expect(isIgnoredException(exception(value))).toBe(true);
  });

  it.each([
    'NotAllowedError: Write permission denied.',
    'AbortError: The operation was aborted.',
    'TypeError: Failed to fetch',
    'Object Not Found',
    'Maximum call stack size exceeded.',
  ])('reports %s', (value) => {
    expect(isIgnoredException(exception(value))).toBe(false);
  });

  it('keeps events that are not exceptions', () => {
    expect(
      isIgnoredException({ ...exception('Script error.'), event: '$pageview' }),
    ).toBe(false);
  });
});
