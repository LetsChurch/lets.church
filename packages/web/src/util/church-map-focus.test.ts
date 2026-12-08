import { describe, expect, it } from 'vitest';

import { focusBounds, pickDefaultFocusPoints } from './church-map-focus';

const church = (
  countryCode: string | null,
  longitude: number | null = 1,
  latitude: number | null = 2,
) => ({ addresses: [{ countryCode, longitude, latitude }] });

describe('pickDefaultFocusPoints', () => {
  it("focuses on the visitor's country when it has churches", () => {
    const churches = [church('US', -98, 39), church('IN', 76.9, 8.5)];
    expect(pickDefaultFocusPoints(churches, 'IN')).toEqual([[76.9, 8.5]]);
  });

  it('falls back to the United States when the country has no churches', () => {
    const churches = [church('US', -98, 39), church('IN', 76.9, 8.5)];
    expect(pickDefaultFocusPoints(churches, 'FR')).toEqual([[-98, 39]]);
  });

  it('falls back to the United States when the country is unknown', () => {
    const churches = [church('US', -98, 39), church('IN', 76.9, 8.5)];
    expect(pickDefaultFocusPoints(churches, null)).toEqual([[-98, 39]]);
  });

  it('returns no points when neither country has churches', () => {
    expect(pickDefaultFocusPoints([church('IN')], 'FR')).toEqual([]);
  });

  it('matches country codes case-insensitively', () => {
    expect(pickDefaultFocusPoints([church('in', 3, 4)], 'IN')).toEqual([
      [3, 4],
    ]);
    expect(pickDefaultFocusPoints([church('IN', 3, 4)], 'in')).toEqual([
      [3, 4],
    ]);
  });

  it('skips churches without coordinates or a country', () => {
    const churches = [
      church('IN', null, null),
      church(null, 5, 6),
      { addresses: [] },
      church('IN', 7, 8),
    ];
    expect(pickDefaultFocusPoints(churches, 'IN')).toEqual([[7, 8]]);
  });

  it('only considers the first (plotted) address', () => {
    const churches = [
      {
        addresses: [
          { countryCode: 'US', longitude: -98, latitude: 39 },
          { countryCode: 'IN', longitude: 76.9, latitude: 8.5 },
        ],
      },
    ];
    expect(pickDefaultFocusPoints(churches, 'IN')).toEqual([[-98, 39]]);
  });
});

describe('focusBounds', () => {
  it('returns null for no points', () => {
    expect(focusBounds([])).toBeNull();
  });

  it('boxes points that do not cross the 180° meridian', () => {
    expect(
      focusBounds([
        [-122, 47],
        [-80, 25],
      ]),
    ).toEqual([
      [-122, 25],
      [-80, 47],
    ]);
  });

  it('crosses the 180° meridian when that is the shorter way', () => {
    // Auckland and the Chatham Islands.
    expect(
      focusBounds([
        [174.7, -36.8],
        [-176.5, -43.9],
      ]),
    ).toEqual([
      [174.7, -43.9],
      [183.5, -36.8],
    ]);
  });

  it('keeps a wide box that spans less than 180°', () => {
    // Hawaii to Germany: wide, but not across the meridian.
    expect(
      focusBounds([
        [-157.8, 21.3],
        [-69, 45],
        [10, 50],
      ]),
    ).toEqual([
      [-157.8, 21.3],
      [10, 50],
    ]);
  });
});
