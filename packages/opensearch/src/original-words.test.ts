import { lettersOf } from '@letschurch/util/original-words';
import { describe, expect, it, vi } from 'vitest';

vi.hoisted(() => {
  process.env.OPENSEARCH_URL ??= 'http://127.0.0.1:9200';
});

import {
  buildMediaFacetBody,
  buildMediaHybridBody,
  buildMediaLexicalRequest,
  buildMediaSnippetBody,
  buildOriginalMatchRequest,
  mergeParagraphSnippets,
  runMediaHybridSearch,
  topMatchStartSeconds,
} from './media-search';
import {
  indexOriginalPhrase,
  type OriginalPart,
  originalParagraphQuery,
  originalSnippet,
  showOriginals,
} from './original-words';

const word = (
  original: string,
  lemma: string,
  transliteration: string,
  strongs: string,
) => ({ word: original, lemma, transliteration, strongs, meaning: '' });
const phrase = indexOriginalPhrase('hallagos sarks', {
  language: 'el',
  text: 'λόγος σὰρξ',
  words: [
    word('λόγος', 'λόγος', 'logos', 'G3056'),
    word('σὰρξ', 'σάρξ', 'sarx', 'G4561'),
  ],
});
const parts = [{ text: 'It says <b>, "' }, phrase, { text: '," he said.' }];
const toHtml = (text: string) => text.replaceAll('<', '&lt;');

describe('originalParagraphQuery', () => {
  it('is null for a search that can’t be for an original word', () => {
    for (const query of ['', 'the', '1689', 'en ho', 'love', 'time of war']) {
      expect(originalParagraphQuery(query)).toBeNull();
    }
  });

  it('counts for little beside English text unless it’s certain', () => {
    const boostOf = (query: string) =>
      (originalParagraphQuery(query) as { bool: { boost: number } }).bool.boost;
    expect(boostOf('logos')).toBeLessThan(0.1);
    // A sermon in Greek has it in its text.
    expect(boostOf('λόγος')).toBe(1);
    expect(boostOf('John G3056')).toBeGreaterThan(1);
    expect(boostOf('G12 agape conference')).toBeLessThan(0.1);
  });

  it('shows the phrase with the most words of the search', () => {
    const phrase = (text: string, strongs: string) => ({
      text: `ὁ ${text}`,
      heard: 'ha something',
      keys: [
        ['ὁ', 'ο', 'G3588'],
        [lettersOf(text), strongs],
      ],
    });
    const parts = [
      { text: 'John writes ' },
      phrase('θεός', 'G2316'),
      { text: ` of the Father first, ${'and then he goes on '.repeat(8)}` },
      phrase('λόγος', 'G3056'),
    ];
    const mark = (text: string) => text;
    for (const query of ['ὁ λόγος', 'G3588 G3056']) {
      expect(originalSnippet(parts, query, mark)).toContain(
        '<mark>ὁ</mark> <mark>λόγος</mark>',
      );
    }
    expect(originalSnippet(parts, 'ὁ', mark)).toContain('<mark>ὁ</mark> θεός');
  });

  it('doesn’t count English stop words as matches', () => {
    const { bool } = originalParagraphQuery('men of faith in logos of war') as {
      bool: { should: unknown[] };
    };
    expect(bool.should).toHaveLength(4);
  });

  it('can be asked of the whole library, within a scope', () => {
    const request = buildOriginalMatchRequest({
      lexicalText: 'kyrios',
      channelIds: ['channel'],
      paragraphSpeakers: ['James White'],
    });
    expect(JSON.stringify(request?.query.bool.filter.at(-1))).toContain(
      'James White',
    );
    expect(JSON.stringify(request)).toContain('paragraphs.originals');
    expect(JSON.stringify(request)).toContain('"channelId":["channel"]');
    expect(buildOriginalMatchRequest({ lexicalText: 'love' })).toBeNull();
  });

  it('is in the facets however low it scores', () => {
    const body = JSON.stringify(
      buildMediaFacetBody({ lexicalText: 'logos' }, 4),
    );
    const boost = Number(/"boost":(4[\d.]*)/.exec(body)?.[1]);
    expect(body).toContain('"min_score":4');
    expect(boost).toBeGreaterThan(4);
  });

  it('is in the results, the snippets, the facets and the counts', () => {
    const args = { lexicalText: 'logos' };
    for (const body of [
      buildMediaHybridBody(args),
      buildMediaSnippetBody(args, ['id']),
      buildMediaFacetBody(args),
      buildMediaLexicalRequest(args),
    ]) {
      expect(JSON.stringify(body)).toContain('paragraphs.originals');
    }
  });
});

describe('snippets', () => {
  it('marks the word searched for, in its own letters', () => {
    expect(originalSnippet(parts, 'logos', toHtml)).toBe(
      'It says &lt;b>, "<mark>λόγος</mark> σὰρξ," he said.',
    );
    expect(originalSnippet(parts, 'σαρξ', null)).toBe(
      'It says <b>, "λόγος σὰρξ," he said.',
    );
    expect(originalSnippet(parts, 'grace', toHtml)).toBeNull();
  });

  it('cuts long English between words', () => {
    const long = [
      { text: `${'before '.repeat(30)}` },
      phrase,
      { text: `${' after'.repeat(30)}` },
    ];
    const shown = originalSnippet(long, 'logos', null) ?? '';
    expect(shown).toMatch(/^before .*before λόγος σὰρξ after .*after$/);
    expect(shown.length).toBeLessThan(150);
  });

  it('keeps a short start whole', () => {
    const two = [
      { text: 'Everyone knows the word for God is ' },
      { ...phrase, keys: [['theos']] },
      { text: ' and then he goes on to talk about the ' },
      phrase,
    ];
    expect(originalSnippet(two, 'logos', null)).toMatch(/^(Everyone )?knows /);
  });

  it('cuts long Chinese without a space to cut at', () => {
    const long = [
      { text: `${'前'.repeat(200)} ` },
      phrase,
      { text: ` ${'後'.repeat(200)}` },
    ];
    const shown = originalSnippet(long, 'logos', null) ?? '';
    expect(shown).toMatch(/^前{59,} λόγος σὰρξ 後{59,}$/);
    expect(shown.length).toBeLessThan(150);
  });

  it('shows the original in other snippets when its place is clear', () => {
    expect(
      showOriginals('<mark>says</mark> hallagos sarks,', parts, toHtml),
    ).toBe('<mark>says</mark> λόγος σὰρξ,');
    const twice = [...parts, { text: ' hallagos sarks' }];
    expect(showOriginals('hallagos sarks', twice, toHtml)).toBe(
      'hallagos sarks',
    );
    // Nothing is between words in Chinese.
    const chinese = [
      { text: '神的' },
      { ...phrase, heard: '罗格斯' },
      { text: '就是道' },
    ];
    expect(showOriginals('神的罗格斯就是道', chinese, null)).toBe(
      '神的λόγος σὰρξ就是道',
    );
  });

  const time = indexOriginalPhrase('to timay', {
    language: 'el',
    text: 'τὸ τιμή',
    words: [
      word('τὸ', 'ὁ', 'to', 'G3588'),
      word('τιμή', 'τιμή', 'time', 'G5092'),
    ],
  });
  const matched = (parts: OriginalPart[], english: string, start = 5) => ({
    _source: { start, end: start + 1, text: 'x', originalParts: parts },
    highlight: { 'paragraphs.text': [english] },
  });
  const textOf = (parts: OriginalPart[], english: string, query: string) =>
    mergeParagraphSnippets(
      {
        _id: 'upload',
        _score: 1,
        inner_hits: {
          para_bm25: { hits: { hits: [matched(parts, english)] } },
        },
      },
      toHtml,
      25,
      query,
    )[0]?.text;

  it('keeps the English that matched beside an unrelated word', () => {
    const parts = [{ text: 'Spend your time well, how to pray. ' }, time];
    expect(
      textOf(parts, '<mark>Spend</mark> your <mark>time</mark>', 'spend time'),
    ).toBe('<mark>Spend</mark> your <mark>time</mark>');
    expect(textOf(parts, 'how to <mark>pray</mark>', 'how to pray')).toBe(
      'how to <mark>pray</mark>',
    );
    expect(originalSnippet(parts, 'how to pray', toHtml)).toBeNull();
  });

  it('keeps the passage that matched by meaning', () => {
    const parts = [
      { text: 'We spend our time well, and pray. ' },
      phrase,
      { text: ' and the logos.' },
    ];
    const text = 'We spend our time well, and pray. hallagos sarks and more';
    const hit = {
      _id: 'upload',
      _score: 1,
      inner_hits: {
        para_knn: {
          hits: {
            hits: [
              { _source: { start: 1, end: 2, text, originalParts: parts } },
            ],
          },
        },
      },
    };
    expect(
      mergeParagraphSnippets(hit, toHtml, 25, 'spend time logos')[0]?.text,
    ).toBe('We spend our time well, and pray. λόγος σὰρξ and more');
  });

  it('keeps the English of a translation', () => {
    const parts = [{ text: 'Han säger ' }, phrase];
    const english = 'the <mark>logos</mark> of John';
    const hit = {
      _id: 'upload',
      _score: 1,
      inner_hits: {
        para_bm25: {
          hits: {
            hits: [
              {
                _source: { start: 1, end: 2, text: 'x', originalParts: parts },
                highlight: { 'paragraphs.textEn': [english] },
              },
            ],
          },
        },
      },
    };
    expect(mergeParagraphSnippets(hit, toHtml, 25, 'logos')[0]?.text).toBe(
      english,
    );
  });

  it('escapes once what the index has escaped', () => {
    const escape = (text: string) =>
      text
        .replaceAll('&', '&amp;')
        .replaceAll('<', '&lt;')
        .replaceAll('>', '&gt;');
    const text = '&gt;&gt; Good &lt;script&gt; & <i>morning</i>';
    const shown =
      '&gt;&gt; Good &lt;script&gt; &amp; &lt;i&gt;morning&lt;/i&gt;';
    const source = { start: 1, end: 2, text };
    const group = (hit: object) => ({ hits: { hits: [hit] } });
    const snippet = (inner_hits: object) =>
      mergeParagraphSnippets(
        { _id: 'upload', _score: 1, inner_hits } as never,
        escape,
        25,
        'logos',
      )[0]?.text;
    expect(snippet({ para_knn: group({ _source: source }) })).toBe(shown);
    const highlight = { 'paragraphs.text': [escape(text)] };
    expect(snippet({ para_bm25: group({ _source: source, highlight }) })).toBe(
      shown,
    );
    const originalParts = [{ text }, phrase];
    expect(
      snippet({
        para_original: group({ _source: { ...source, originalParts } }),
      }),
    ).toContain(shown);
  });

  it('leads with a Strong’s number’s word, not a lone letter', () => {
    const at = (start: number, text: string) => ({
      hits: { hits: [{ _source: { start, end: start + 1, text } }] },
    });
    const hit = {
      _id: 'upload',
      _score: 1,
      inner_hits: {
        para_bm25: at(900, 'H. B. Charles'),
        para_original: at(100, 'chesed'),
      },
    };
    expect(topMatchStartSeconds(hit, 'H2617')).toBe(100);
    expect(mergeParagraphSnippets(hit, null, 25, 'H2617')[0]?.start).toBe(
      100_000,
    );
    expect(topMatchStartSeconds(hit, 'charles')).toBe(900);
  });

  it('replaces whole words only', () => {
    const parts = [
      { text: 'he said ' },
      { text: 'ὁ', heard: 'ho', keys: [] },
      { text: ' and ' },
      { text: 'עַם', heard: 'am', keys: [] },
    ];
    const escape = (text: string) => text.replaceAll('&', '&amp;');
    expect(showOriginals('whom &amp; hope', parts, escape)).toBe(
      'whom &amp; hope',
    );
    expect(showOriginals('whom ho, &amp; am.', parts, escape)).toBe(
      'whom ὁ, &amp; עַם.',
    );
  });

  it('finds what was heard with an apostrophe', () => {
    const shema = [
      { text: 'He said ' },
      { text: 'שְׁמַע', heard: "sh'ma", keys: [] },
    ];
    const escape = (text: string) => text.replaceAll("'", '&#39;');
    expect(
      showOriginals('He <mark>said</mark> sh&#x27;ma', shema, escape),
    ).toBe('He <mark>said</mark> שְׁמַע');
  });

  it('shows the original for a search that names it', () => {
    const parts = [{ text: 'John says ' }, phrase];
    for (const query of ['John logos', 'logos', 'John says λόγος']) {
      expect(textOf(parts, '<mark>John</mark> says', query)).toContain(
        '<mark>λόγος</mark>',
      );
    }
  });

  it('keeps the best of each kind when there are too many', () => {
    const at = (start: number) => ({
      _source: { start, end: start + 1, text: `at ${start}` },
    });
    const hit = {
      _id: 'upload',
      _score: 1,
      inner_hits: {
        para_bm25: { hits: { hits: [at(500)] } },
        para_original: { hits: { hits: [at(10), at(20), at(30)] } },
        para_knn: { hits: { hits: [at(900), at(950)] } },
      },
    };
    expect(
      mergeParagraphSnippets(hit, null, 4).map((s) => s.start / 1000),
    ).toEqual([500, 10, 20, 900]);
    expect(mergeParagraphSnippets(hit, null)).toHaveLength(6);
  });

  it('leads with it when no English matched', () => {
    const source = { start: 5, end: 6, text: 'x', originalParts: parts };
    const hit = {
      _id: 'upload',
      _score: 1,
      inner_hits: { para_original: { hits: { hits: [{ _source: source }] } } },
    };
    expect(mergeParagraphSnippets(hit, toHtml, 25, 'logos')).toMatchObject([
      { start: 5000, text: expect.stringContaining('<mark>λόγος</mark>') },
    ]);
  });

  it('keeps its place when the results are ordered by meaning', async () => {
    const ids = Array.from({ length: 40 }, (_, i) => `upload-${i}`);
    const hits = (list: string[]) => ({
      hits: {
        total: { value: list.length, relation: 'eq' },
        hits: list.map((_id, i) => ({ _id, _score: 2 - i / 100 })),
      },
    });
    // The first of stage 1 is the last by meaning.
    const byMeaning = hits([...ids].reverse());
    const first = async (lexicalText: string) => {
      const msearch = vi.fn(async (body: unknown[]) => ({
        responses: [byMeaning, byMeaning, hits(['upload-0'])].slice(
          0,
          body.length / 2,
        ),
      }));
      const { hits: found } = await runMediaHybridSearch(
        { lexicalText, queryVector: [1], size: 8 },
        { search: async () => hits(ids), msearch } as never,
      );
      return found[0]?._id;
    };
    expect(await first('kyrios')).toBe('upload-0');
    expect(await first('love')).not.toBe('upload-0');
  });
});
