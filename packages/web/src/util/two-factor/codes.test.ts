import { describe, expect, it } from 'vitest';

import {
  generateRecoveryCode,
  generateRecoveryCodes,
  hashRecoveryCode,
  normalizeRecoveryCode,
  parseTotpCode,
  RECOVERY_CODE_COUNT,
} from './codes';

describe('recovery codes', () => {
  it('generates codes shaped xxxxx-xxxxx from the Crockford alphabet', () => {
    for (let i = 0; i < 200; i++) {
      expect(generateRecoveryCode()).toMatch(
        /^[0-9a-hjkmnp-tv-z]{5}-[0-9a-hjkmnp-tv-z]{5}$/,
      );
    }
  });

  it('generates a full set of distinct codes', () => {
    const codes = generateRecoveryCodes();
    expect(codes).toHaveLength(RECOVERY_CODE_COUNT);
    expect(new Set(codes).size).toBe(RECOVERY_CODE_COUNT);
  });

  it('round-trips a generated code through normalization', () => {
    const code = generateRecoveryCode();
    expect(normalizeRecoveryCode(code)).toBe(code.replace('-', ''));
  });

  it('accepts case, spacing and lookalike differences', () => {
    expect(normalizeRecoveryCode(' AB1CD - EF0GH ')).toBe('ab1cdef0gh');
    expect(normalizeRecoveryCode('abIcd-efOgh')).toBe('ab1cdef0gh');
    expect(normalizeRecoveryCode('ablcd efogh')).toBe('ab1cdef0gh');
  });

  it('rejects wrong lengths and symbols outside the alphabet', () => {
    expect(normalizeRecoveryCode('abcd-efgh')).toBeNull();
    expect(normalizeRecoveryCode('abcde-fghjkm')).toBeNull();
    expect(normalizeRecoveryCode('abcde-fghj!')).toBeNull();
    expect(normalizeRecoveryCode('abcde-fghju')).toBeNull();
  });

  it('hashes the normalized form deterministically', () => {
    expect(hashRecoveryCode('ab1cdef0gh')).toBe(hashRecoveryCode('ab1cdef0gh'));
    expect(hashRecoveryCode('ab1cdef0gh')).not.toBe(
      hashRecoveryCode('ab1cdef0gj'),
    );
    expect(hashRecoveryCode('ab1cdef0gh')).toMatch(/^[0-9a-f]{64}$/);
  });
});

describe('parseTotpCode', () => {
  it('accepts six digits with optional spaces', () => {
    expect(parseTotpCode('123456')).toBe('123456');
    expect(parseTotpCode(' 123 456 ')).toBe('123456');
  });

  it('rejects anything else', () => {
    expect(parseTotpCode('12345')).toBeNull();
    expect(parseTotpCode('1234567')).toBeNull();
    expect(parseTotpCode('12a456')).toBeNull();
    expect(parseTotpCode('abcde-fghjk')).toBeNull();
  });
});
