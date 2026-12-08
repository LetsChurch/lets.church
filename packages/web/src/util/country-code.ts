/**
 * Fold a country name to a lookup key so that ICU's display names and the
 * ways people type them meet: no accents, case, punctuation or "&"/"Saint"
 * variants ("St. Lucia" = "Saint Lucia", "Côte d’Ivoire" = "Cote dIvoire").
 */
function normalize(name: string): string {
  return name
    .normalize('NFD')
    .replace(/\p{M}/gu, '')
    .toLowerCase()
    .replace(/['’.]/g, '')
    .replace(/&/g, ' and ')
    .replace(/\bsaint\b/g, 'st')
    .replace(/[^a-z0-9()]+/g, ' ')
    .replace(/\bthe\b/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

// Common ways people write a country that are not its English display name
// (normalized like the input before lookup). Bare two-letter codes are
// deliberately not accepted in general ("IN", "CA", "GA" are as often a US
// state as a country); only the unambiguous ones are listed here.
const ALIASES: Record<string, string> = {
  us: 'US',
  usa: 'US',
  'united states of america': 'US',
  america: 'US',
  uk: 'GB',
  'great britain': 'GB',
  england: 'GB',
  scotland: 'GB',
  wales: 'GB',
  'northern ireland': 'GB',
  turkey: 'TR',
  'czech republic': 'CZ',
  'ivory coast': 'CI',
  'cabo verde': 'CV',
  swaziland: 'SZ',
  'east timor': 'TL',
  macedonia: 'MK',
  'hong kong': 'HK',
  macau: 'MO',
  macao: 'MO',
  vatican: 'VA',
  'holy see': 'VA',
  palestine: 'PS',
  'russian federation': 'RU',
  'viet nam': 'VN',
  holland: 'NL',
  britain: 'GB',
  uae: 'AE',
  'republic of korea': 'KR',
  'democratic republic of the congo': 'CD',
  'republic of the congo': 'CG',
};

// Region codes ICU names that are not countries.
const NOT_COUNTRIES = new Set(['EU', 'EZ', 'QO', 'UN', 'XA', 'XB', 'ZZ']);

// Special-use codes Cloudflare never reports, mapped to the country it
// reports for them instead.
const SPECIAL_USE: Record<string, string> = {
  IC: 'ES', // Canary Islands
  EA: 'ES', // Ceuta & Melilla
  AC: 'SH', // Ascension Island
  TA: 'SH', // Tristan da Cunha
  DG: 'IO', // Diego Garcia
  CP: 'FR', // Clipperton Island
};

let codesByName: Map<string, string> | undefined;

function getCodesByName(): Map<string, string> {
  if (codesByName) return codesByName;

  const displayNames = new Intl.DisplayNames(['en'], {
    type: 'region',
    fallback: 'none',
  });
  const letters = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ';
  const map = new Map<string, string>();

  for (const first of letters) {
    for (const second of letters) {
      const code = first + second;
      if (NOT_COUNTRIES.has(code)) continue;
      const name = displayNames.of(code);
      if (!name || name === code) continue;
      // Withdrawn codes resolve to their successor (DD → DE, UK → GB), so a
      // name like "Germany" never maps to a code nobody uses any more.
      const canonical =
        SPECIAL_USE[code] ??
        Intl.getCanonicalLocales(`und-${code}`)[0]?.split('-')[1] ??
        code;
      const key = normalize(name);
      // "Myanmar (Burma)" is also written "Myanmar" or "Burma".
      const paren = /^(.*?)\s*\((.*)\)$/.exec(key);
      for (const variant of paren ? [key, paren[1], paren[2]] : [key]) {
        if (variant && !map.has(variant)) map.set(variant, canonical);
      }
    }
  }

  for (const [alias, code] of Object.entries(ALIASES)) {
    map.set(normalize(alias), code);
  }

  codesByName = map;
  return map;
}

/**
 * The ISO 3166-1 alpha-2 code for a free-text country as people type it into
 * an address ("India", "United States", "USA", "St. Lucia"), or null when it
 * is not recognized.
 */
export function countryCodeFromName(
  name: string | null | undefined,
): string | null {
  if (!name) return null;
  const key = normalize(name);
  if (!key) return null;
  return getCodesByName().get(key) ?? null;
}
