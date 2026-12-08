export const FALLBACK_FOCUS_COUNTRY = 'US';

type FocusableChurch = {
  addresses: Array<{
    latitude: number | null;
    longitude: number | null;
    countryCode: string | null;
  }>;
};

/**
 * Where the church map opens when the URL names no location: the churches in
 * the visitor's country, or, when it has none (or the country is unknown), the
 * churches in the United States. Returns `[lng, lat]` points to fit the map
 * to; an empty list means neither country has a church on the map.
 *
 * Only the first address counts, because it is the one the map plots.
 */
export function pickDefaultFocusPoints(
  churches: ReadonlyArray<FocusableChurch>,
  visitorCountry: string | null,
): Array<[number, number]> {
  const pointsIn = (country: string) =>
    churches.flatMap((church): Array<[number, number]> => {
      const address = church.addresses[0];
      if (
        address?.countryCode?.toUpperCase() !== country ||
        address.latitude == null ||
        address.longitude == null
      ) {
        return [];
      }
      return [[address.longitude, address.latitude]];
    });

  if (visitorCountry) {
    const visitorPoints = pointsIn(visitorCountry.toUpperCase());
    if (visitorPoints.length > 0) return visitorPoints;
  }

  return pointsIn(FALLBACK_FOCUS_COUNTRY);
}

/**
 * The `[[west, south], [east, north]]` box around `points`, crossing the 180°
 * meridian when that is the shorter way round. Without this, a country with
 * churches on both sides of it (New Zealand's Chatham Islands, Fiji, eastern
 * Russia) would fit to a box spanning nearly the whole world. The east edge
 * may then exceed 180, which the map accepts.
 */
export function focusBounds(
  points: ReadonlyArray<[number, number]>,
): [[number, number], [number, number]] | null {
  if (points.length === 0) return null;

  const lngs = points.map(([lng]) => lng);
  const lats = points.map(([, lat]) => lat);
  const span = Math.max(...lngs) - Math.min(...lngs);
  const shifted =
    span > 180 ? lngs.map((lng) => (lng < 0 ? lng + 360 : lng)) : lngs;
  const wrappedSpan = Math.max(...shifted) - Math.min(...shifted);
  const useLngs = wrappedSpan < span ? shifted : lngs;

  return [
    [Math.min(...useLngs), Math.min(...lats)],
    [Math.max(...useLngs), Math.max(...lats)],
  ];
}
