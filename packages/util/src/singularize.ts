// Dropping the "s" from these leaves a different, common word: the keyword
// "theses" would highlight every "these". "Gracias" (thanks; "gracia" is grace) is
// for Spanish sermons.
const NOT_REGULAR_PLURALS = new Set([
  'theses',
  'news',
  'goods',
  'means',
  'nones',
  'gracias',
  'ares',
]);

/**
 * A lowercase English word reduced to its singular, so a keyword also matches
 * its plural and possessive forms ("gifts", "Spirit's"). Plurals only, on
 * purpose: full stemming made the keyword "singleness" match every "single".
 * The result is a comparison key, not always a real word ("Moses" -> "mose").
 */
export function singularize(word: string): string {
  const base = word.replace(/['’]s$|['’]$/, '');
  if (NOT_REGULAR_PLURALS.has(base)) return base;
  if (base.length <= 3) return base;
  if (base.length > 4 && base.endsWith('ies')) return `${base.slice(0, -3)}y`;
  if (/(?:ss|x|ch|sh)es$/.test(base)) return base.slice(0, -2);
  // "righteousness", "Jesus", "exegesis", "logos" and "Dios" aren't plurals.
  return /[^suio]s$/.test(base) ? base.slice(0, -1) : base;
}

/**
 * A lowercase keyword's words as a comparison key. Only the last word ignores
 * number, as in "false teachers": "sons of God" isn't "Son of God".
 */
export function keywordKey(words: string[]): string[] {
  return words.map((word, i) =>
    i === words.length - 1 ? singularize(word) : word.replace('’', "'"),
  );
}
