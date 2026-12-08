import { describe, expect, it } from 'vitest';

import { countryCodeFromName } from './country-code';

describe('countryCodeFromName', () => {
  it('maps English country names', () => {
    expect(countryCodeFromName('India')).toBe('IN');
    expect(countryCodeFromName('United States')).toBe('US');
    expect(countryCodeFromName('Germany')).toBe('DE');
  });

  it('ignores case and extra whitespace', () => {
    expect(countryCodeFromName('  united   states ')).toBe('US');
  });

  it('ignores accents, punctuation, and "&"/"Saint" spellings', () => {
    expect(countryCodeFromName('Bosnia and Herzegovina')).toBe('BA');
    expect(countryCodeFromName('Bosnia & Herzegovina')).toBe('BA');
    expect(countryCodeFromName('Saint Lucia')).toBe('LC');
    expect(countryCodeFromName('St Lucia')).toBe('LC');
    expect(countryCodeFromName("Cote d'Ivoire")).toBe('CI');
    expect(countryCodeFromName('Côte d’Ivoire')).toBe('CI');
    expect(countryCodeFromName('Turkiye')).toBe('TR');
  });

  it('ignores "the"', () => {
    expect(countryCodeFromName('The Netherlands')).toBe('NL');
    expect(countryCodeFromName('The Bahamas')).toBe('BS');
    expect(countryCodeFromName('Saint Vincent and the Grenadines')).toBe('VC');
  });

  it('maps special-use regions to the country Cloudflare reports', () => {
    expect(countryCodeFromName('Canary Islands')).toBe('ES');
    expect(countryCodeFromName('Ascension Island')).toBe('SH');
  });

  it('accepts either side of a parenthesized name', () => {
    expect(countryCodeFromName('Myanmar')).toBe('MM');
    expect(countryCodeFromName('Burma')).toBe('MM');
    expect(countryCodeFromName('Myanmar (Burma)')).toBe('MM');
  });

  it('accepts common aliases', () => {
    expect(countryCodeFromName('USA')).toBe('US');
    expect(countryCodeFromName('U.S.A.')).toBe('US');
    expect(countryCodeFromName('US')).toBe('US');
    expect(countryCodeFromName('United States of America')).toBe('US');
    expect(countryCodeFromName('UK')).toBe('GB');
    expect(countryCodeFromName('Turkey')).toBe('TR');
    expect(countryCodeFromName('Czech Republic')).toBe('CZ');
    expect(countryCodeFromName('Czechia')).toBe('CZ');
    expect(countryCodeFromName('Democratic Republic of the Congo')).toBe('CD');
    expect(countryCodeFromName('Republic of the Congo')).toBe('CG');
  });

  it('does not treat ambiguous two-letter values as country codes', () => {
    // Indiana, California, Georgia typed into the country field.
    expect(countryCodeFromName('IN')).toBeNull();
    expect(countryCodeFromName('CA')).toBeNull();
    expect(countryCodeFromName('GA')).toBeNull();
  });

  it('returns null for blank or unknown values', () => {
    expect(countryCodeFromName(null)).toBeNull();
    expect(countryCodeFromName('')).toBeNull();
    expect(countryCodeFromName('   ')).toBeNull();
    expect(countryCodeFromName('Atlantis')).toBeNull();
    expect(countryCodeFromName('Unknown Region')).toBeNull();
    expect(countryCodeFromName('European Union')).toBeNull();
  });
});
