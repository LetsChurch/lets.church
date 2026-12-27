import {
  COMMON_ENGLISH,
  lemmasOf,
  lettersOf,
  type OriginalLanguage,
  type OriginalPassage,
  romanize,
  searchTerms,
  soundsOf,
  spellingsOf,
  strongsOf,
  usualSpellings,
} from '@letschurch/util/original-words';

// Finds Greek, Hebrew and Aramaic in a transcript by what people type for it:
// its own letters, an English spelling, the dictionary form ("logos" for λόγου),
// the meaning, the Strong's number, or the language's name. The transcript's
// text only has the words as they were heard ("halagos").

const NAMES: Record<OriginalLanguage, string> = {
  el: 'greek',
  he: 'hebrew',
  arc: 'aramaic',
};

type Searchable = {
  language: OriginalLanguage;
  letters: string[];
  spellings: string[];
  sounds: string[];
  meanings: string[];
  strongs: Set<string | null>;
};

/** What a passage can be found by. */
export function searchable({ language, words }: OriginalPassage): Searchable {
  const spellings = words.flatMap(spellingsOf);
  return {
    language,
    letters: words.flatMap((w) => [w.word, ...lemmasOf(w)].map(lettersOf)),
    spellings,
    sounds: spellings.map((spelling) => soundsOf(spelling, language)),
    meanings: words.flatMap(
      (w) => w.meaning.toLowerCase().match(/\p{L}+/gu) ?? [],
    ),
    strongs: new Set(words.map((w) => strongsOf(w.strongs ?? ''))),
  };
}

/** The start of a word is enough, as in the rest of the transcript. */
const starts = (values: string[], typed: string, shortest: number) =>
  typed.length >= shortest && values.some((value) => value.startsWith(typed));

/** Whether the passage has a word that `term` is a way to type. */
export function isTypedAs(passage: Searchable, term: string): boolean {
  const strongs = strongsOf(term);
  if (strongs) return passage.strongs.has(strongs);
  const letters = lettersOf(term);
  if (/[\p{Script=Greek}\p{Script=Hebrew}]/u.test(letters)) {
    return (
      passage.letters.includes(letters) || starts(passage.letters, letters, 2)
    );
  }
  if (COMMON_ENGLISH.has(letters) || /\p{N}/u.test(term)) return false;
  // Short English words sound like the start of too many: "saw", "key", "too".
  const sounds = soundsOf(term, passage.language);
  return (
    passage.spellings.includes(letters) ||
    (sounds.length >= 3 && passage.sounds.includes(sounds)) ||
    (letters.length >= 4 && starts(passage.sounds, sounds, 3)) ||
    starts(passage.meanings, letters, 3) ||
    starts([NAMES[passage.language]], letters, 4)
  );
}

/** Whether its spelling and meaning are both clear, and not the same word. */
const isExample = ({ spelling, meaning }: SearchExample) =>
  /^[a-z]{4,}$/.test(spelling) &&
  meaning !== '' &&
  // Names: "Israel" for Ἰσραήλ.
  meaning[0] !== spelling[0];

export type SearchExample = {
  language: OriginalLanguage;
  letters: string;
  spelling: string;
  meaning: string;
  strongs: string;
};

/**
 * The word said most, in the ways to type it, each of which finds it. Null when
 * no word is a clear example.
 */
export function searchExample(
  passages: OriginalPassage[],
): SearchExample | null {
  const found = new Map<string, { example: SearchExample; count: number }>();
  for (const { language, words } of passages) {
    for (const word of words) {
      const strongs = strongsOf(word.strongs ?? '');
      if (!strongs) continue;
      const seen = found.get(strongs);
      if (seen) {
        seen.count += 1;
        continue;
      }
      const example = {
        language,
        letters: word.lemma,
        // The passage's own spelling ("talitha") is the usual one, but it's of
        // the word as said: "logou" for λόγου.
        spelling: lettersOf(
          usualSpellings(word)[0] ??
            (lettersOf(word.word) === lettersOf(word.lemma)
              ? word.transliteration
              : romanize(word.lemma)),
        ),
        // The noun of "of word" and "little girl".
        meaning:
          (word.meaning.toLowerCase().match(/\p{L}{3,}/gu) ?? []).findLast(
            (english) => !COMMON_ENGLISH.has(english),
          ) ?? '',
        strongs,
      };
      const passage = searchable({ language, text: word.word, words: [word] });
      const finds = (typed: string) =>
        searchTerms(typed).every((term) => isTypedAs(passage, term));
      if (
        isExample(example) &&
        [example.letters, example.spelling, example.meaning].every(finds)
      ) {
        found.set(strongs, { example, count: 1 });
      }
    }
  }
  const [best] = [...found.values()].toSorted((a, b) => b.count - a.count);
  return best?.example ?? null;
}
