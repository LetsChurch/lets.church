import { describe, expect, test } from 'vitest';

import {
  coverage,
  normalizeWords,
  rescueClips,
  reword,
  RewordError,
  type RewordAnnotation,
  type RewordParagraph,
  spliceClips,
  type Word,
  wordsText,
} from './reword';

/** Words said one after another, `pace` seconds each. */
const say = (text: string, from = 0, pace = 0.5): Word[] =>
  text.split(' ').map((word, i) => ({
    word,
    start: from + i * pace,
    end: from + i * pace + pace * 0.8,
  }));

const paragraph = (
  id: string,
  text: string,
  from = 0,
  speaker = 'SPEAKER_00',
): RewordParagraph & { id: string } => {
  const words = say(text, from);
  return {
    id,
    start: from,
    end: words.at(-1)?.end ?? from,
    speaker,
    speakerEmbedding: [1, 0],
    words,
  };
};

const on = (
  paragraphId: string,
  startWord: number | null = null,
  endWord: number | null = null,
): RewordAnnotation => ({
  id: `${paragraphId}:${startWord}`,
  paragraphId,
  startWord,
  endWord,
});

/** What each kept annotation covers now. */
const covered = ({ paragraphs, annotations }: ReturnType<typeof reword>) =>
  annotations.map((a) => {
    const words = paragraphs.find((p) => p.id === a.paragraphId)?.words ?? [];
    return a.startWord === null || a.endWord === null
      ? wordsText(words)
      : wordsText(words.slice(a.startWord, a.endWord));
  });

describe('normalizeWords', () => {
  test('reads the ways two models write a reference as the same', () => {
    const forms = [
      ['2', 'Timothy', '3:16'],
      ['Second', 'Timothy', 'three', 'sixteen.'],
      ['2nd', 'Timothy', '3', '.16'],
    ].map(normalizeWords);
    expect(forms).toEqual([
      ['2', 'timothy', '3', '16'],
      ['2', 'timothy', '3', '16'],
      ['2', 'timothy', '3', '16'],
    ]);
    expect(normalizeWords(['thirty', 'three'])).toEqual(
      normalizeWords(['thirty-three']),
    );
  });

  test('keeps letters of every alphabet', () => {
    expect(normalizeWords(['¿Qué?', 'Λόγος,'])).toEqual(['qué', 'λόγος']);
  });
});

describe('reword', () => {
  test('keeps paragraphs and puts annotations on the same speech', () => {
    const paragraphs = [
      paragraph('a', 'uh Paul wrote to Timothy about 2 Timothy 3 :16 today.'),
      paragraph('b', 'And he said the same to Titus.', 6),
    ];
    const result = reword(
      paragraphs,
      [on('a'), on('a', 6, 10), on('b', 6, 7)],
      [
        ...say(
          'Paul wrote to Timothy about Second Timothy three sixteen today.',
          0.5,
        ),
        ...say('He said the same to Titus.', 6.5),
      ],
    );
    expect(result.paragraphs.map((p) => [p.id, wordsText(p.words)])).toEqual([
      ['a', 'Paul wrote to Timothy about Second Timothy three sixteen today.'],
      ['b', 'He said the same to Titus.'],
    ]);
    expect(covered(result).slice(1)).toEqual([
      'Second Timothy three sixteen',
      'Titus.',
    ]);
    expect(result.lost).toEqual([]);
  });

  test('the same words again change nothing', () => {
    const paragraphs = [
      paragraph('a', 'In the beginning was the Word.'),
      paragraph('b', 'And the Word was with God.', 5),
    ];
    const annotations = [on('a', 5, 6), on('b', 5, 6)];
    const result = reword(
      paragraphs,
      annotations,
      paragraphs.flatMap((p) => p.words),
    );
    expect(result.paragraphs.map((p) => p.words)).toEqual(
      paragraphs.map((p) => p.words),
    );
    expect(result.annotations).toEqual(annotations);
  });

  test('says which annotation has no place, and what it covered', () => {
    const result = reword(
      [
        paragraph(
          'a',
          'We sang and then turned to Habakkuk and he read it out.',
        ),
      ],
      [on('a', 6, 7), on('a', 1, 2)],
      say('We sang and then turned to him and he read it out.'),
    );
    expect(result.lost).toEqual([
      expect.objectContaining({ words: ['Habakkuk'], start: 3 }),
    ]);
    expect(covered(result)).toEqual(['sang']);
  });

  test('a respelled name is the same name', () => {
    const result = reword(
      [paragraph('a', 'He wrote this to the church in Colasse from prison.')],
      [on('a', 7, 8)],
      say('He wrote this to the church in Colossae from prison.'),
    );
    expect(covered(result)).toEqual(['Colossae']);
  });

  test('a passage the old transcript missed does not stretch a highlight', () => {
    const result = reword(
      [paragraph('a', 'For God so loved the world that he gave his Son.')],
      [on('a', 1, 11)],
      say(
        'For God so loved the world one two three four five six seven eight that he gave his Son.',
        0,
        0.25,
      ),
    );
    expect(covered(result)[0]).toBe('God so loved the world');
  });

  test('drops a paragraph with no speech, and moves its heading on', () => {
    const result = reword(
      [
        paragraph('a', 'Let us pray together before we begin this morning.'),
        paragraph('ghost', 'Subtitles by the community.', 6),
        paragraph('b', 'Turn with me to the book of Romans.', 9),
      ],
      [on('ghost')],
      [
        ...say('Let us pray together before we begin this morning.'),
        ...say('Turn with me to the book of Romans.', 9),
      ],
    );
    expect(result.paragraphs.map((p) => p.id)).toEqual(['a', 'b']);
    expect(result.annotations.map((a) => a.paragraphId)).toEqual(['b']);
    expect(result.stats.removedParagraphs).toBe(1);
  });

  test('a heading is lost when the next paragraph has its own', () => {
    const result = reword(
      [
        paragraph('a', 'Let us pray together before we begin this morning.'),
        paragraph('ghost', 'Subtitles by the community.', 6),
        paragraph('b', 'Turn with me to the book of Romans.', 9),
      ],
      [on('a'), on('ghost'), on('b')],
      [
        ...say('Let us pray together before we begin this morning.'),
        ...say('Turn with me to the book of Romans.', 9),
      ],
    );
    expect(result.annotations.map((a) => a.id)).toEqual(['a:null', 'b:null']);
    expect(result.lost.map((l) => l.words.join(' '))).toEqual([
      'Subtitles by the community.',
    ]);
  });

  test('fills a hole between paragraphs with new ones', () => {
    const hole =
      'Here is a whole minute that nobody had written down before now.';
    const before = [
      paragraph('a', 'The first point is grace and only grace.'),
      paragraph('b', 'The second point is faith and only faith.', 40),
    ];
    const words = [
      ...(before[0]?.words ?? []),
      ...say(hole, 15, 1),
      ...(before[1]?.words ?? []),
    ];
    const result = reword(before, [on('b', 4, 5)], words);
    expect(result.paragraphs.map((p) => [p.id, wordsText(p.words)])).toEqual([
      ['a', 'The first point is grace and only grace.'],
      [null, hole],
      ['b', 'The second point is faith and only faith.'],
    ]);
    // There's only one speaker.
    expect(result.paragraphs[1]?.speaker).toBe('SPEAKER_00');
    expect(covered(result)).toEqual(['faith']);

    const [first, second] = before;
    if (!first || !second) throw new Error('unreachable');
    const unsure = reword(
      [first, { ...second, speaker: 'SPEAKER_01' }],
      [],
      words,
    );
    expect(unsure.paragraphs[1]?.speaker).toBeNull();
    const ending = reword(before, [], [...words, ...say(hole, 60, 1)]);
    expect(ending.paragraphs.at(-1)).toMatchObject({
      id: null,
      speaker: 'SPEAKER_00',
    });
    // Another speaker may have been skipped, whoever is on both sides.
    const debate = reword(
      [...before, paragraph('c', 'And I disagree.', 60, 'SPEAKER_01')],
      [],
      [...words, ...say('And I disagree.', 60)],
    );
    expect(debate.paragraphs[1]).toMatchObject({
      id: null,
      speaker: null,
      speakerEmbedding: null,
    });
  });

  test('skipped speech with the same words in it takes none of them', () => {
    const host = 'Romans chapter nine is where we should begin and so we will.';
    const caller =
      'I have a question about Romans and it is about the chapter you read and where we should begin.';
    const intro = 'You are on the air and we can hear you.';
    const result = reword(
      [paragraph('a', intro), paragraph('b', host, 50, 'SPEAKER_01')],
      [on('b', 0, 3)],
      [...say(intro), ...say(caller, 10), ...say(host, 50)],
    );
    expect(result.paragraphs.map((p) => wordsText(p.words))).toEqual([
      intro,
      caller,
      host,
    ]);
    expect(result.annotations).toEqual([on('b', 0, 3)]);
  });

  test('lines up by text alone where the times are off', () => {
    const late = 'And this sentence was given the wrong time by Whisper.';
    const intro = 'We begin with these ten words said in this order.';
    const result = reword(
      [paragraph('a', intro), paragraph('b', late, 14)],
      [on('b', 2, 3)],
      [...say(intro), ...say(late, 5)],
    );
    expect(covered(result)).toEqual(['sentence']);
    expect(result.stats.matched).toBe(1);
  });

  describe('a hole inside a paragraph', () => {
    const start = 'The first point is grace and only grace.';
    const end = 'The second point is faith and only faith.';
    const whole = {
      ...paragraph('a', start),
      end: 44,
      words: [...say(start), ...say(end, 40)],
    };
    const hole = 'Here is a whole minute that nobody had written down.';
    const heard = [...say(start), ...say(hole, 15, 1), ...say(end, 40)];
    const texts = (result: ReturnType<typeof reword>) =>
      result.paragraphs.map((p) => wordsText(p.words));

    test('cuts it in two around the new speech', () => {
      const result = reword(
        [whole],
        [on('a'), on('a', 4, 5), on('a', 12, 13)],
        heard,
      );
      expect(texts(result)).toEqual([start, hole, end]);
      const [first, added, rest] = result.paragraphs;
      expect([first?.id, added?.id]).toEqual(['a', null]);
      expect(result.parts).toEqual([{ id: rest?.id, of: 'a' }]);
      expect(rest).toMatchObject({ speaker: 'SPEAKER_00', start: 40 });
      expect(
        result.annotations.map((a) => [a.paragraphId, a.startWord, a.endWord]),
      ).toEqual([
        ['a', null, null],
        ['a', 4, 5],
        [rest?.id, 4, 5],
      ]);
      expect(result.stats).toMatchObject({
        lost: 0,
        addedParagraphs: 2,
        removedParagraphs: 0,
      });
    });

    test('cuts it when all that followed the hole was invented', () => {
      const invented = {
        ...whole,
        words: [...say(start), ...say('Thank you.', 40)],
      };
      const result = reword(
        [invented],
        [],
        [...say(start), ...say(hole, 15, 1)],
      );
      expect(texts(result)).toEqual([start, hole]);
    });

    test('leaves it whole when nothing was said there', () => {
      const result = reword([whole], [on('a', 12, 13)], whole.words);
      expect(result.paragraphs).toEqual([
        { ...whole, end: expect.any(Number) },
      ]);
      expect(result.parts).toEqual([]);
      expect(result.annotations).toEqual([on('a', 12, 13)]);
    });

    test('a word heard differently beside a silence keeps its annotation', () => {
      const before = 'Please turn with me in your bibles today to';
      const after = 'chapter one and we will read together the first verses.';
      const result = reword(
        [
          {
            ...paragraph('a', before),
            words: [...say(before), ...say(`Colasse ${after}`, 20)],
          },
        ],
        [on('a', 9, 10)],
        [...say(`${before} Colossae`), ...say(after, 20.5)],
      );
      expect(result.lost).toEqual([]);
      expect(covered(result)).toEqual(['Colossae']);
      expect(result.parts).toEqual([]);
    });

    test('leaves it whole when an annotation spans the hole', () => {
      const result = reword([whole], [on('a', 5, 10)], heard);
      expect(texts(result)).toEqual([`${start} ${hole} ${end}`]);
    });

    test('the end keeps the id when the start is gone', () => {
      const intro = paragraph(
        '0',
        'Let us pray together before we begin now.',
        -30,
      );
      const result = reword(
        [intro, whole],
        [on('a', 12, 13)],
        [...intro.words, ...say(end, 40)],
      );
      expect(result.paragraphs.map((p) => p.id)).toEqual(['0', 'a']);
      expect(result.annotations).toMatchObject([
        { paragraphId: 'a', startWord: 4, endWord: 5 },
      ]);
      expect(result.stats.removedParagraphs).toBe(0);
    });
  });

  test('fills the hole when the words beside it are heard differently', () => {
    const paragraphs = [
      paragraph('a', 'Our heavenly Fathr', 0),
      paragraph('b', 'hallowed be your name', 60),
    ];
    const missed = 'This is what he did not write down at all. '.repeat(4);
    const { paragraphs: out } = reword(
      paragraphs,
      [],
      [
        ...say('Our heavenly Father', 0),
        ...say(missed.trim(), 10),
        ...say('Hallowed be your name', 60),
      ],
    );
    expect(out.map((p) => [p.id, p.words.length])).toEqual([
      ['a', 3],
      [null, 40],
      ['b', 4],
    ]);
  });

  test('never loses a new word, whatever the old transcript skipped', () => {
    let seed = 7;
    const random = () => {
      seed = (seed * 48271) % 2147483647;
      return seed / 2147483647;
    };
    const vocabulary = 'the lord is my shepherd i shall not want amen'.split(
      ' ',
    );
    for (let round = 0; round < 200; round++) {
      const text = Array.from(
        { length: 400 },
        () => vocabulary[Math.floor(random() * vocabulary.length)],
      ).join(' ');
      const words = say(text, 0);
      const old: ReturnType<typeof say>[] = [];
      let i = 0;
      while (i < words.length) {
        const n = 5 + Math.floor(random() * 40);
        old.push(words.slice(i, i + n));
        // Skipped speech, sometimes, right after a paragraph.
        i += n + (random() < 0.4 ? Math.floor(random() * 40) : 0);
      }
      const { paragraphs } = reword(
        old.map((w, index) => ({
          ...paragraph(`p${index}`, 'x', 0),
          words: w,
        })),
        [],
        words,
      );
      expect(paragraphs.flatMap((p) => p.words)).toEqual(words);
    }
  });

  test('fills every hole in one stretch of differences', () => {
    const paragraphs = [
      paragraph('a', 'Our heavenly Fathr', 0),
      paragraph('b', 'Aymen', 60),
      paragraph('c', 'Graice and peece', 130),
    ];
    const missed = 'This is what he did not write down. '.repeat(4).trim();
    const heard = [
      ...say('Our heavenly Father', 0),
      ...say(missed, 10),
      ...say('Amen', 60),
      ...say(missed, 70),
      // The end, also heard differently: nothing is said in the silence after.
      ...say('Grace and peace', 130),
    ];
    // One more word in common, or too little matches.
    const { paragraphs: out } = reword(
      [paragraph('0', 'Let us pray together now', -20), ...paragraphs],
      [],
      [...say('Let us pray together now', -20), ...heard],
    );
    expect(out.map((p) => [p.id, p.words.length])).toEqual([
      ['0', 5],
      ['a', 3],
      [null, 32],
      ['b', 1],
      [null, 32],
      ['c', 3],
    ]);
  });

  test('refuses transcripts of different speech', () => {
    expect(() =>
      reword(
        [paragraph('a', 'In the beginning was the Word and the Word was God.')],
        [],
        say('nunc dimittis servum tuum domine secundum verbum tuum in pace'),
      ),
    ).toThrow(RewordError);
    expect(() => reword([paragraph('a', 'Amen.')], [], [])).toThrow(
      RewordError,
    );
  });

  test('refuses to grow a paragraph past what search can index', () => {
    const start = 'We begin with these ten words said in this order.';
    expect(() =>
      reword(
        [paragraph('a', `${start} ${start}`)],
        [],
        [
          ...say(start),
          ...say(Array(900).fill('evermore').join(' '), 5, 0.001),
          ...say(start, 6),
        ],
      ),
    ).toThrow(/would grow/);
  });
});

test.each([
  ['Romans 8 .28', 'Romans eight, twenty-eight', true],
  ['Romans 8 .28', 'Romans eight verse twenty eight', true],
  ['1 Samuel 2 .12 -17.', 'First Samuel 2:12-17', true],
  ['Psalm 119:105', 'Psalm one hundred and nineteen, one hundred five', true],
  ['Psalm 50:3', 'Psalm fifty verse three', true],
  ['Psalm 119 .105', 'Psalm one nineteen one oh five', true],
  ['Psalm 103', 'Psalm one oh three', true],
  ['Psalm 139', 'Psalm one thirty nine', true],
  ['Psalm 110', 'Psalm one ten', true],
  ['Psalm 100', 'Psalm one hundred', true],
  ['Psalm 100', 'Psalm one', false],
  ['Psalm 100:3', 'Psalm one hundred, verse three', true],
  ['the 14th chapter of John', 'the fourteenth chapter of John', true],
  ['the 20th chapter of John', 'the twentieth chapter of John', true],
  ['Romans 8 .28', 'Romans 8:20', false],
  ['1 Corinthians 13:4', '2 Corinthians 13:4', false],
  ['Psalm 15', 'Psalm fifty', false],
  ['Psalm 8', 'Psalm 28', false],
  ['Romans 8:20', 'Romans 8:28', false],
  ['Matthew 23 .15', 'forty seven, see Matthew twenty three fifteen', true],
  ['Romans', 'Romans', true],
  ['John 1010', 'John 10:10', true],
  ['Matthew 2819.', 'Matthew twenty-eight nineteen', true],
  ['John 3 .16', 'Luke three sixteen', false],
  ['1 Timothy 3 .16', '1 Peter 3:16', false],
  ['Colasse 3 .16', 'Colossians 3:16', true],
  ['Psalms 23', 'Psalm twenty-three', true],
])('a reference to %j heard as %j: kept %j', (old, heard, kept) => {
  const intro = 'Please turn with me in your own bibles this morning to';
  const outro = 'which we will read together as we begin our time.';
  const said = (text: string) => [
    ...say(intro),
    ...say(text, 10),
    ...say(outro, 14),
  ];
  const end = 11 + old.split(' ').length;
  const { lost } = reword(
    [{ ...paragraph('a', intro), words: said(old) }],
    [{ ...on('a', 11, end), kind: 'BIBLE' }],
    said(heard),
  );
  expect(lost).toHaveLength(kept ? 0 : 1);
});

describe('listening again', () => {
  const old = paragraph(
    'a',
    'We open in prayer. Then he turned to Philippians chapter two and found the page. He read it out loud. And they all sat down.',
  );
  // The long pass skipped "to Philippians chapter two and found".
  const words = old.words.filter((_, i) => i < 7 || i > 12);
  const lost = [{ words: ['Philippians'], start: 4, end: 4.4 }];

  test('covers whole sentences around the missing words', () => {
    const [clip, ...rest] = rescueClips(words, lost);
    expect(rest).toEqual([]);
    expect(wordsText(words.slice(clip?.from, clip?.to))).toBe(
      'Then he turned the page.',
    );
  });

  test('joins clips that overlap, and reaches both ends', () => {
    const clips = rescueClips(words, [
      { words: ['x'], start: 2.1, end: 2.4 },
      { words: ['y'], start: 3.1, end: 3.4 },
    ]);
    expect(clips).toHaveLength(1);
    const [opening] = rescueClips(say('Amen.', 60), [
      { words: ['x'], start: 1, end: 2 },
    ]);
    expect(opening).toMatchObject({ from: 0, to: 1, start: 0 });
    const [closing] = rescueClips(words, [
      { words: ['x'], start: 100, end: 101 },
    ]);
    expect(closing).toMatchObject({ to: words.length, end: 104 });
  });

  test('a phrase heard in the clip saves its annotation', () => {
    const annotations = [on('a', 8, 11)];
    const first = reword([old], annotations, words);
    expect(first.lost).toHaveLength(1);
    const clips = rescueClips(words, first.lost);
    const heard = [old.words.slice(4, 15)];
    const spliced = spliceClips(words, clips, heard, first.lost);
    const second = reword([old], annotations, spliced);
    expect(second.lost).toEqual([]);
    expect(covered(second)).toEqual(['Philippians chapter two']);
    expect(wordsText(second.paragraphs[0]?.words ?? [])).toBe(
      wordsText(old.words),
    );
  });

  test('a clip that heard nothing new leaves the words alone', () => {
    const clips = rescueClips(words, lost);
    const heard = [say('Then he turned a page.', 2)];
    expect(spliceClips(words, clips, heard, lost)).toEqual(words);
  });

  test("a clip leaves out what it caught of its neighbours' words", () => {
    const [clip] = rescueClips(words, lost);
    if (!clip) throw new Error('unreachable');
    const before = words[clip.from - 1] as Word;
    const after = words[clip.to] as Word;
    const heard = [[before, ...old.words.slice(4, 15), after]];
    const spliced = spliceClips(words, [clip], heard, lost);
    expect(wordsText(spliced)).toBe(wordsText(old.words));
  });

  test('a clip that skips a sentence the long pass heard is not used', () => {
    const sentence =
      'Grace came first and the law came four hundred years after it.';
    const long = say(`He turned. ${sentence} They sat down.`);
    const missing = [{ words: ['Philippians'], start: 0, end: 9 }];
    const clips = [{ from: 0, to: long.length, start: 0, end: 9 }];
    const splice = (text: string) =>
      wordsText(spliceClips(long, clips, [say(text)], missing));
    expect(splice('He turned to Philippians. They sat down.')).toBe(
      wordsText(long),
    );
    const whole = `He turned to Philippians. ${sentence} They sat down.`;
    expect(splice(whole)).toBe(whole);
  });
});

test('coverage counts words in order', () => {
  expect(coverage(['Romans', '8:28'], ['Romans', 'eight', '28'])).toBe(1);
  expect(coverage(['a', 'b'], ['b', 'a'])).toBe(0.5);
  expect(coverage(['...'], ['a'])).toBe(0);
});
