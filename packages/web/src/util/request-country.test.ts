import { describe, expect, it } from 'vitest';

import { getRequestCountry } from './request-country';

describe('getRequestCountry', () => {
  it('returns the Cloudflare country code', () => {
    expect(getRequestCountry(new Headers({ 'CF-IPCountry': 'IN' }))).toBe('IN');
  });

  it('normalizes case and whitespace', () => {
    expect(getRequestCountry(new Headers({ 'CF-IPCountry': ' gb ' }))).toBe(
      'GB',
    );
  });

  it('returns null without the header', () => {
    expect(getRequestCountry(new Headers())).toBeNull();
  });

  it('ignores unknown and Tor codes', () => {
    expect(getRequestCountry(new Headers({ 'CF-IPCountry': 'XX' }))).toBeNull();
    expect(getRequestCountry(new Headers({ 'CF-IPCountry': 'T1' }))).toBeNull();
  });

  it('ignores values that are not two letters', () => {
    expect(
      getRequestCountry(new Headers({ 'CF-IPCountry': 'USA' })),
    ).toBeNull();
    expect(getRequestCountry(new Headers({ 'CF-IPCountry': '1' }))).toBeNull();
  });
});
