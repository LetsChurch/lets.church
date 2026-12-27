import { describe, expect, test } from 'vitest';

import {
  markOriginals,
  originalAnnotations,
  parseOriginals,
  resolveOriginal,
} from './original-language';

const said = (heard: string, text: string) =>
  resolveOriginal({ heard, said: text });
const words = (text: string) =>
  text.split(' ').map((word, i) => ({ word, start: i, end: i + 1 }));
const marked = (text: string, ...pairs: Array<[string, string]>) => {
  const { words: list, used } = markOriginals(
    words(text),
    pairs.map(([heard, original]) => ({ heard, said: original })),
  );
  return {
    used: used.size,
    found: originalAnnotations(list).map((a) => [a.rawSpan, a.metadata.text]),
  };
};

test('reads the list, and nothing from "none"', () => {
  expect(
    parseOriginals('\n- "ein" -> ἦν.\nArche → ἀρχή\nbroken line\na -> b -> c'),
  ).toEqual([
    { heard: 'ein', said: 'ἦν' },
    { heard: 'Arche', said: 'ἀρχή' },
  ]);
  expect(parseOriginals('none')).toEqual([]);
});

describe('resolveOriginal', () => {
  // What Transcribe 2 heard in real recordings.
  test.each([
    ['hafayastu ionos ionas tutu', 'ὁ θεὸς τοῦ αἰῶνος τούτου', 'el'],
    ['Decai Authentis', 'δικαιωθέντες', 'el'],
    ['Berashit', 'בְּרֵאשִׁית', 'he'],
    [
      'Shema Yisrael, Yahweh Eloheinu, Yahweh Akkad',
      'שְׁמַע יִשְׂרָאֵל יְהוָה אֱלֹהֵינוּ יְהוָה אֶחָד',
      'he',
    ],
    ['Talithakumi', 'טְלִיתָא קוּמִי', 'arc'],
  ])('%s', (heard, text, language) => {
    expect(said(heard, text)).toMatchObject({ language, text });
  });

  test('has what an index of the words needs', () => {
    expect(said('Theopneustos', 'θεόπνευστος')?.words).toEqual([
      {
        word: 'θεόπνευστος',
        transliteration: 'theopneustos',
        strongs: 'G2315',
        lemma: 'θεόπνευστος',
        meaning: expect.stringMatching(/God/),
      },
    ]);
    expect(said('Eloheinu', 'אֱלֹהֵינוּ')?.words).toMatchObject([
      { strongs: 'H430', lemma: 'אֱלֹהִים', meaning: 'God + our' },
    ]);
  });

  test('knows the prepositions with an ending', () => {
    expect(said('lo', 'לוֹ')?.words).toEqual([
      {
        word: 'לוֹ',
        transliteration: 'lo',
        strongs: null,
        lemma: 'ל',
        meaning: 'to + him',
      },
    ]);
    expect(said('lekh lekha', 'לֶךְ־לְךָ')?.words).toMatchObject([
      { strongs: 'H1980' },
      { word: 'לְךָ', meaning: 'to + you' },
    ]);
    expect(said('ani ledodi vedodi li', 'אֲנִי לְדוֹדִי וְדוֹדִי לִי')?.text).toBe(
      'אֲנִי לְדוֹדִי וְדוֹדִי לִי',
    );
  });

  test('takes Rabbi for the title', () => {
    expect(said('Rabbi', 'רַבִּי')?.words).toMatchObject([
      { strongs: 'G4461', meaning: 'my teacher' },
    ]);
  });

  test('has one dictionary form where the word list gives two', () => {
    expect(said('ani', 'אֲנִי')?.words[0]?.lemma).toBe('אֲנִי');
    expect(said('Bet Lechem', 'בֵּית־לֶחֶם')?.words.at(-1)?.lemma).not.toMatch(/,/);
  });

  test('takes a word both languages have as Hebrew', () => {
    expect(said('bara', 'בָּרָא')).toMatchObject({
      language: 'he',
      words: [{ strongs: 'H1254' }],
    });
  });

  test('finds dictionary forms the Bible only has inflected', () => {
    expect(said('tikto', 'τίκτω')?.words[0]?.strongs).toBe('G5088');
  });

  test('spells those the way they are said', () => {
    expect(said('Immanuel', 'עִמָּנוּאֵל')?.words[0]?.transliteration).toBe(
      'imanuel',
    );
  });

  test.each([
    // The object marker, not its twin "with".
    ['et', 'אֵת', 'H853', '(marks the object)'],
    // Not "Baal-hanan", nor with the prefixes of the forms in the text.
    ['Baal', 'בַּעַל', 'H1167', 'master'],
    ['almah', 'עַלְמָה', 'H5959', 'maiden'],
    ['ginomai', 'γίνομαι', 'G1096', 'to be'],
    // Without points it could be Aramaic for a field.
    ['bara', 'ברא', 'H1254', 'to create'],
    // A word of its own, not what "me", "village" and "sing" are forms of.
    ['ego', 'ἐγώ', 'G1473', 'I'],
    ['Chavah', 'חַוָּה', 'H2332', 'Eve'],
    ['shir', 'שִׁיר', 'H7892', 'song'],
    ['gadol', 'גָּדוֹל', 'H1419', 'large'],
    ['yatsar', 'יָצַר', 'H3335', 'formed'],
    // The Name, as it's read aloud, and a soft bet said as "b".
    ['ruach Adonai', 'רוּחַ יְהוָה', 'H7307', 'spirit'],
    ['ruach Adonai', 'רוּחַ יהוה', 'H7307', 'spirit'],
    ['nabi', 'נָבִיא', 'H5030', 'prophet'],
    ['tohu va bohu', 'תֹהוּ וָבֹהוּ', 'H8414', 'formless'],
  ])('explains %s', (heard, text, strongs, meaning) => {
    const found = said(heard, text);
    expect(found?.language).not.toBe('arc');
    expect(found?.words[0]).toMatchObject({
      strongs,
      meaning: expect.stringContaining(meaning),
    });
  });

  // Dictionary forms the word list has no pronunciation for.
  test.each([
    ['barakh', 'בָּרַךְ'],
    ['almah', 'עַלְמָה'],
    ['tavekh', 'תָּוֶךְ'],
  ])('spells %s as it sounds', (heard, text) => {
    expect(said(heard, text)?.words[0]?.transliteration).toBe(heard);
  });

  test.each([
    [
      'ein, NRK, ein halagos, kai halagos ain prastantheon',
      'ἦν ἐν ἀρχῇ ὁ λόγος, καὶ ὁ λόγος ἦν πρὸς τὸν θεόν',
      'ἦν ἐν ἀρχῇ ἦν ὁ λόγος καὶ ὁ λόγος ἦν πρὸς τὸν θεόν',
    ],
    [
      'I me, ein, anarchy ein halagas, kai halagas ein prasantheon',
      'εἰμί, ἦν ἐν ἀρχῇ ὁ λόγος, καὶ ὁ λόγος ἦν πρὸς τὸν θεόν',
      'εἰμί ἦν ἐν ἀρχῇ ἦν ὁ λόγος καὶ ὁ λόγος ἦν πρὸς τὸν θεόν',
    ],
  ])('puts back a word the model skipped: %s', (heard, text, whole) => {
    expect(said(heard, text)?.text).toBe(whole);
  });

  test.each([
    ['a stammer', 'ho ho logos', 'ὁ λόγος'],
    [
      'a phrase it can’t put back whole',
      'kai ho logos sarx egeneto kai ho logos',
      'καὶ ὁ λόγος σὰρξ ἐγένετο',
    ],
    [
      'one whose first word may be another',
      'ho theos agape estin ho theos',
      'ὁ θεὸς ἀγάπη ἐστίν',
    ],
    [
      'a phrase started again',
      'en arche en arche en ho logos',
      'ἐν ἀρχῇ ἦν ὁ λόγος',
    ],
    [
      'a phrase started again whose words are clear',
      'ho logos sarx ho logos sarx egeneto',
      'ὁ λόγος σὰρξ ἐγένετο',
    ],
    [
      'a phrase where it is two words',
      'ein arkay ein halagos kai halagos ein pros tantheon',
      'ἐν ἀρχῇ ἦν ὁ λόγος καὶ ὁ λόγος πρὸς τὸν θεόν',
    ],
    ['a word that may be another', 'en arche en ho logos', 'ἐν ἀρχῇ ὁ λόγος'],
    [
      'a word it has no other of',
      'prototokos pases katis katisaos',
      'πρωτότοκος πάσης κτίσεως',
    ],
    [
      'a phrase with every word',
      'kai halagos ain prastantheon, kai theas ain halagos',
      'καὶ ὁ λόγος ἦν πρὸς τὸν θεόν καὶ θεὸς ἦν ὁ λόγος',
    ],
  ])('adds nothing to %s', (_, heard, text) => {
    expect(said(heard, text)?.text).toBe(text);
  });

  test('gives a word by itself its own accent', () => {
    expect(said('Arche', 'ἀρχὴ')?.text).toBe('ἀρχή');
    expect(said('kai theos', 'καὶ θεὸς')?.text).toBe('καὶ θεός');
  });

  test('points unpointed Hebrew by how it sounds', () => {
    expect(said('Adoni', 'אדני')?.text).toBe('אֲדֹנִי');
    expect(said('Adonai', 'אדני')?.text).toBe('אֲדֹנָי');
  });

  test.each([
    ["isn't in the Bible", 'blabla', 'μπλαμπλα'],
    ['sounds different', 'prototokos', 'μονογενής'],
    // Frost and Gath are.
    ['only shares its consonants', 'Kippur', 'כִּפּוּר'],
    ['only shares some of them', 'Gethsemane', 'גַּת שְׁמָנֵי'],
    ['has two alphabets', 'arche', 'ἀρχή רֵאשִׁית'],
    ['has none', 'arche', 'arche'],
  ])('refuses what %s', (_, heard, text) => {
    expect(said(heard, text)).toBeNull();
  });
});

describe('markOriginals', () => {
  test('marks the words that were heard, whatever their punctuation', () => {
    expect(
      marked('it says Kai theos, ain’t halagos, and the Word was God', [
        'Kai theos ain’t halagos',
        'καὶ θεὸς ἦν ὁ λόγος',
      ]).found,
    ).toEqual([['Kai theos, ain’t halagos,', 'καὶ θεὸς ἦν ὁ λόγος']]);
  });

  test('gives each place its own reading, in order', () => {
    expect(
      marked(
        'auto is what auto says',
        ['auto', 'αὐτῷ'],
        ['auto', 'αὐτό'],
      ).found.map(([, text]) => text),
    ).toEqual(['αὐτῷ', 'αὐτό']);
  });

  test('marks every place of a word the model lists once', () => {
    expect(
      marked('Prototokos here and prototokos there', [
        'Prototokos',
        'πρωτότοκος',
      ]).found,
    ).toHaveLength(2);
    // Short ones can be another word, and some are also English.
    expect(marked('ein here and ein there', ['ein', 'ἦν']).found).toHaveLength(
      1,
    );
    expect(
      marked('Logos means word but the Logos is Christ', ['Logos', 'λόγος'])
        .found,
    ).toHaveLength(1);
    expect(
      marked('Abraham is a Hebrew name. God told Abraham to go', [
        'Abraham',
        'אַבְרָהָם',
      ]).found,
    ).toHaveLength(1);
    expect(
      marked('Eucharist means thanks. We take the Eucharist', [
        'Eucharist',
        'εὐχαριστία',
      ]).found,
    ).toHaveLength(1);
  });

  test("leaves a common word alone when it can't tell which one was meant", () => {
    const men: [string, string] = ['men', 'μέν'];
    expect(marked('These men had the particle men there', men).found).toEqual(
      [],
    );
    expect(marked('The particle men is there', men).found).toHaveLength(1);
    // In English Bibles only as part of a name, "Ben-hesed".
    expect(
      marked('The Hebrew word is hesed. And hesed means steadfast love.', [
        'hesed',
        'חֶסֶד',
      ]).found,
    ).not.toEqual([]);
  });

  test('takes the place that is about the word, not the name or the English', () => {
    const logos: [string, string] = ['logos', 'λόγος'];
    expect(
      markOriginals(
        words(
          'We worship the Logos. The Greek word here is logos meaning word.',
        ),
        [{ heard: logos[0], said: logos[1] }],
      ).words.findIndex((w) => w.original),
    ).toBe(9);
    // Only that sentence's other words are beside it.
    expect(
      marked('The word is koinonia, or logos. Logos Bible Software', logos)
        .found,
    ).toHaveLength(1);
  });

  test('repeats nothing in a language whose words it has no list of', () => {
    const list = markOriginals(
      words('Johannes var där och Johannes sade'),
      [{ heard: 'Johannes', said: 'Ἰωάννης' }],
      'sv',
    ).words;
    expect(originalAnnotations(list)).toEqual([]);
  });

  test('repeats a doubtful word only beside another mark', () => {
    expect(
      marked(
        'Bereshit bara Elohim means that Elohim made it. Bereshit bara Elohim.',
        ['Bereshit', 'בְּרֵאשִׁית'],
        ['bara', 'בָּרָא'],
        ['Elohim', 'אֱלֹהִים'],
      ).found.map(([heard]) => heard),
    ).toEqual(['Bereshit', 'bara', 'Elohim', 'Bereshit', 'bara', 'Elohim.']);
  });

  test("doesn't join the words of two paragraphs", () => {
    const list = words('he said Kai theos').map((w, i) => ({
      ...w,
      at: i < 3 ? 0 : 1,
    }));
    const { used } = markOriginals(list, [
      { heard: 'Kai theos', said: 'καὶ θεός' },
    ]);
    expect(used.size).toBe(0);
  });

  test('has no sentence end inside, where its paragraph could be cut', () => {
    const { words: list } = markOriginals(words('Say Shema Yisrael. Yahweh.'), [
      {
        heard: 'Shema Yisrael Yahweh',
        said: 'שְׁמַע יִשְׂרָאֵל יְהוָה',
      },
    ]);
    expect(list.map((w) => w.word).join(' ')).toBe(
      'Say Shema Yisrael, Yahweh.',
    );
    expect(list[1]?.original?.length).toBe(3);
  });
});
