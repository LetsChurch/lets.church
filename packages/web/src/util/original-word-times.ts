const lettersOf = (text: string) =>
  text
    .normalize('NFD')
    .toLowerCase()
    .replace(/[^\p{L}]+/gu, '');

const VOWEL = /[aeiouy]/;
/** Recognizers mostly get the consonants right. */
const difference = (a: string, b: string) =>
  a === b
    ? 0
    : VOWEL.test(a) && VOWEL.test(b)
      ? 0.5
      : VOWEL.test(a + b)
        ? 2
        : 1;

/**
 * When each word of an original-language passage starts, in seconds. Only the
 * words as heard have times, and there can be more or fewer of them ("ain
 * halagos" is ἦν ὁ λόγος), so the two spellings are lined up letter by letter,
 * with the fewest changes, and a word starts at the letter its first one is
 * lined up with.
 */
export function originalWordTimes(
  transliterations: readonly string[],
  heard: ReadonlyArray<{ word: string; start: number; end: number }>,
): number[] {
  const said = transliterations.map(lettersOf);
  const a = said.join('');
  const b = heard.flatMap(({ word, start, end }) =>
    [...lettersOf(word)].map((letter, i, { length }) => ({
      letter,
      at: start + ((end - start) * i) / length,
    })),
  );
  const first = heard[0]?.start ?? 0;

  // cost[i][j]: of lining up the letters from i in `a` with those from j in `b`.
  const cost = Array.from({ length: a.length + 1 }, () =>
    new Array<number>(b.length + 1).fill(0),
  );
  const at = (i: number, j: number) => cost[i]?.[j] ?? Number.POSITIVE_INFINITY;
  const swap = (i: number, j: number) =>
    at(i + 1, j + 1) + difference(a[i] ?? '', b[j]?.letter ?? '');
  for (let i = a.length; i >= 0; i--) {
    for (let j = b.length; j >= 0; j--) {
      if (i === a.length && j === b.length) continue;
      (cost[i] as number[])[j] = Math.min(
        i < a.length && j < b.length ? swap(i, j) : Number.POSITIVE_INFINITY,
        at(i + 1, j) + 1,
        at(i, j + 1) + 1,
      );
    }
  }

  // The letter of `b` that each letter of `a` is lined up with.
  const partner: number[] = [];
  for (let i = 0, j = 0; i < a.length;) {
    if (j < b.length && at(i, j) === swap(i, j)) {
      partner.push(j);
      i += 1;
      j += 1;
    } else if (at(i, j) === at(i + 1, j) + 1) {
      partner.push(j);
      i += 1;
    } else {
      j += 1;
    }
  }

  let letter = 0;
  return said.map((word, i) => {
    // Letters past the last one heard go with it.
    const heardAt = Math.min(partner[letter] ?? b.length, b.length - 1);
    const start = b[heardAt]?.at ?? first;
    letter += word.length;
    return i === 0 ? first : start;
  });
}
