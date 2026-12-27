// Export the words of the Greek New Testament and the Hebrew and Aramaic Old
// Testament, which lets.church checks the original-language words in its
// transcripts against (packages/temporal/src/util/original-language.ts). One
// row for each spelling, and for each dictionary form (which has no
// transliteration unless the text has it too): `language \t word \t transliteration \t Strong's \t
// lemma \t meaning`, most frequent spellings first, gzipped, to stdout.
//
// Run: `just lb-export-original-words` (regenerates the committed
// packages/temporal/src/util/scripture/data/original-words.tsv.gz). From
// STEPBible's TAGNT and TAHOT, CC BY 4.0: see seed/stepbible/ATTRIBUTION.md.

import { readFileSync } from 'node:fs';
import { gunzipSync, gzipSync } from 'node:zlib';

const SEED = new URL('../../seed/stepbible/', import.meta.url);
const GREEK = ['tagnt-mat-jhn', 'tagnt-act-rev'];
const HEBREW = [
  'tahot-gen-deu',
  'tahot-jos-est',
  'tahot-job-sng',
  'tahot-isa-mal',
];

type Row = {
  language: 'el' | 'he' | 'arc';
  word: string;
  translit: string;
  strong: string;
  lemma: string;
  gloss: string;
};

type Counts = Map<string, { row: Row; count: number }>;
const counts: Counts = new Map();
const dictionary: Counts = new Map();
function count(to: Counts, row: Row): void {
  if (!row.word || !row.gloss) return;
  const key = Object.values(row).join('\t');
  const entry = to.get(key);
  if (entry) entry.count += 1;
  else to.set(key, { row, count: 1 });
}
/** Count a word of the text, and its dictionary form with its own meaning. */
function add(row: Row, meaning: string): void {
  count(counts, row);
  // Not the names of two words, nor what has no number.
  if (!row.strong || row.lemma.includes(' ')) return;
  count(dictionary, { ...row, word: row.lemma, translit: '', gloss: meaning });
}

function* lines(name: string): Generator<string[]> {
  const text = gunzipSync(
    readFileSync(new URL(`${name}.txt.gz`, SEED)),
  ).toString('utf8');
  for (const line of text.split('\n')) {
    if (/^[1-3A-Z][A-Za-z]{2}\.\d+\.\d+\S*#\d+/.test(line)) {
      yield line.split('\t');
    }
  }
}

/**
 * `G0025` and `H0430G` as Strong numbered them: `G25`, `H430`. Empty for the
 * prefixes and endings that STEPBible numbers from H9001 and Strong doesn't.
 */
const strongs = (tag: string) =>
  /^H9\d{3}/.test(tag)
    ? ''
    : tag.replace(/^([GH])0*(\d+).*$/, (_, letter, number) => letter + number);

/**
 * What a form means where it stands: `[There] was` and `of Him,` to `was` and
 * `of him`. Better than the dictionary's, which has "to be" for both ἦν and
 * ἐγένετο.
 */
const inContext = (text: string, isName: boolean) => {
  const plain = text
    .replace(/<([^>]*)>/g, '$1')
    .replace(/\[[^\]]*\]/g, '')
    .replace(/[^\p{L}\p{M}’' -]+/gu, '')
    .replace(/\s+/g, ' ')
    .trim()
    // `it became` with `became`.
    .replace(/^(?:he|she|it|there|they) (?=.)/i, '');
  // Capitals open sentences and honor God. Only names and "I" need them.
  return isName ? plain : plain.toLowerCase().replace(/\bi\b/g, 'I');
};

// `Ἐν (En)`, `In`, `G1722=PREP`, `ἐν=in/on/among`.
const meanings = new Map<string, Map<string, number>>();
const formKey = (row: Pick<Row, 'word' | 'strong'>) =>
  `${row.word.toLowerCase()}\t${row.strong}`;
for (const [, word = '', context = '', tag = '', entry = ''] of GREEK.flatMap(
  (f) => [...lines(f)],
)) {
  const match = /^(.+?)\s*\((.+)\)$/.exec(word.trim());
  const [lemma = '', gloss = ''] = entry.split('=');
  if (!match?.[1] || !match[2]) continue;
  const row = {
    language: 'el' as const,
    strong: strongs(tag),
    lemma: lemma.split(',')[0]?.trim() ?? '',
    gloss: gloss.trim(),
  };
  const form = {
    ...row,
    // `δι᾽`, elided before a vowel.
    word: match[1].replace(/[᾽ʼ']/g, '’').replace(/[^\p{L}\p{M}’]+/gu, ''),
    translit: match[2]
      .replace(/[^\p{L}\p{M} ]+/gu, '')
      // Theirs for ῃ, whose iota is silent.
      .replace(
        /ēa/g,
        match[1].normalize('NFD').includes('\u0345') ? 'ē' : 'ēa',
      ),
  };
  add(form, form.gloss);
  const said = inContext(
    context,
    /^\p{Lu}/u.test(form.lemma) || /^(?:God|Christ|Lord)/.test(form.gloss),
  );
  if (said) {
    const of = meanings.get(formKey(form)) ?? new Map<string, number>();
    meanings.set(formKey(form), of.set(said, (of.get(said) ?? 0) + 1));
  }
}

// Everything but the letters, vowels and dots: no accents or verse marks.
const pointed = (text: string) =>
  text.normalize('NFD').replace(/[^\u05B0-\u05BC\u05C1\u05C2\u05C7א-ת]/g, '');
/** `'e.lo.Hei./nu` to `eloheinu`. */
const spoken = (text: string) =>
  text
    .replace(/[^\p{L}]+/gu, '')
    .toLowerCase()
    .replaceAll('oo', 'o');
/**
 * `H9003=ב=in/{H7225G=רֵאשִׁית=: beginning»first:1_…}` to `in + beginning`: each
 * part of the word in turn. The verse's end and the like come after a backslash.
 */
const meaning = (parts: string) =>
  (parts.split('\\')[0] ?? '')
    .split('/')
    .map((part) =>
      (part.split('=')[2] ?? '')
        .replace(/[»}].*$/, '')
        // Their notes and signs: `serve[someone]`, `[master of](DESCRIPTOR)`,
        // `to drag|chew`, and ¿ for the ה that asks a question.
        .replace(/\((?!KJV|NIV)[A-Z]{3,}[A-Z ]*\)?/g, '')
        .replace(/^\[([^\]]*)\]$/, (whole, text: string) =>
          text === 'Obj.' ? whole : text,
        )
        .replace(/(?<=\w)\[[^\]]*\]?/g, '')
        .replace(/\|/g, ', ')
        .replace(/^¿$/, '(question)')
        .replace(/^[:-]\s*/, '')
        // אֵת, which has no English.
        .replace('[Obj.]', '(marks the object)')
        .replace(/^&$/, 'and')
        .replace(/[_;]+/g, ' ')
        .trim(),
    )
    .filter(Boolean)
    .join(' + ');

for (const [
  ,
  word = '',
  translit = '',
  ,
  tags = '',
  grammar = '',
  ...rest
] of HEBREW.flatMap((f) => [...lines(f)])) {
  const root = /\{(H\d+)[^}]*\}/.exec(tags)?.[1];
  const parts = rest.find((column) => /\{?H\d+\w*=/.test(column)) ?? '';
  const entry = /\{H\d+\w*=([^=}]+)=/.exec(parts);
  if (!root || !entry?.[1]) continue;
  const row = {
    // `HNcmpa` and `ANcmsd`.
    language: grammar.startsWith('A') ? ('arc' as const) : ('he' as const),
    strong: strongs(root),
    // `אֲנִי, אָנֹכִי` and `[כִּי] אם` have a second form or word to choose. And
    // לוֹ ("to him") has only an ending for a root: it's a form of ל.
    lemma:
      (entry[1].replace(/\[[^\]]*\]/g, '').split(',')[0] ?? '')
        .split(' ')
        .map(pointed)
        .filter(Boolean)
        .join(' ') ||
      pointed(
        parts
          .slice(0, parts.indexOf('{'))
          .match(/(?<==)[^=]+(?==[^=]*$)/)?.[0] ?? '',
      ),
  };
  const form = {
    ...row,
    // The verse's end and the paragraph marks come after a backslash.
    word: pointed(word.split('\\')[0] ?? ''),
    translit: spoken(translit),
    gloss: meaning(parts),
  };
  add(form, meaning(/\{[^}]*\}/.exec(parts)?.[0] ?? ''));
}

/** Its most frequent meanings: `came to pass, was, became`. */
const usual = (form: string) => {
  const all = [...(meanings.get(form) ?? [])].sort((a, b) => b[1] - a[1]);
  const least = (all[0]?.[1] ?? 0) * 0.4;
  return all
    .filter(([, count]) => count >= least)
    .slice(0, 3)
    .map(([text]) => text)
    .join(', ');
};

type Ranked = { row: Row; count: number };
const byCount = (a: Ranked, b: Ranked) => b.count - a.count;
const keyOf = (row: Row) =>
  `${row.language}\t${row.word.toLowerCase()}\t${row.strong}`;
/** One for each word, with its most frequent reading, counting them all. */
const merge = (list: Iterable<Ranked>) => {
  const merged = new Map<string, Ranked>();
  for (const { row, count } of [...list].sort(byCount)) {
    const entry = merged.get(keyOf(row));
    if (entry) entry.count += count;
    else merged.set(keyOf(row), { row, count });
  }
  return merged;
};
const words = merge(counts.values());
for (const { row } of words.values()) {
  if (row.language === 'el') row.gloss = usual(formKey(row)) || row.gloss;
}
// Dictionary forms are as frequent as all their forms together, since a word
// that's named by itself is mostly in that form. But where the text has the
// very form as a word of its own, that word comes first: ἐγώ is "I", not what
// "me" is a form of, and חַוָּה is Eve, not a village.
const spelling = (row: Row) =>
  `${row.language}\t${row.word.toLowerCase().normalize('NFD').replaceAll('\u0300', '\u0301')}`;
const own = new Map<string, Ranked[]>();
for (const entry of words.values()) {
  const at = spelling(entry.row);
  if (at !== spelling({ ...entry.row, word: entry.row.lemma })) continue;
  own.set(at, [...(own.get(at) ?? []), entry]);
}
const unused: Ranked[] = [];
for (const { row, count } of merge(dictionary.values()).values()) {
  const same = own.get(spelling(row)) ?? [];
  const inText = same.filter((entry) => entry.row.strong === row.strong);
  if (inText.length === 0) unused.push({ row, count });
  for (const entry of inText) {
    // Its own meaning, without what the word has in most of its places.
    if (row.language !== 'el' && count >= entry.count) {
      entry.row.gloss = row.gloss;
    }
    entry.count = Math.max(entry.count, count);
  }
  // Greek words have another accent by themselves: θεός, and θεὸς in a phrase.
  if (inText.length > 0 && !words.has(keyOf(row))) {
    words.set(keyOf(row), { row, count });
  }
}
for (const { row, count } of unused) {
  if (words.has(keyOf(row))) continue;
  const least = Math.min(
    ...(own.get(spelling(row)) ?? []).map((entry) => entry.count),
  );
  words.set(keyOf(row), { row, count: Math.min(count, least - 0.5) });
}
const out = [...words.values()]
  .sort(byCount)
  .map(({ row }) =>
    [
      row.language,
      row.word,
      row.translit,
      row.strong,
      row.lemma,
      row.gloss,
    ].join('\t'),
  );
console.error(`Exported ${out.length} words`);
// Exit only once stdout has flushed, as export-verse-text.ts does.
process.stdout.write(gzipSync(`${out.join('\n')}\n`, { level: 9 }), () =>
  process.exit(0),
);
