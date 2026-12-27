import { ApplicationFailure } from '@temporalio/activity';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { DETERMINISTIC_LLM_FALLBACK_FAILURE } from '../../util/llm-completion-guards';
import type { EvalParagraph, ResolvedAnnotation } from './annotate-transcript';
import {
  type CompletedCalls,
  parseOutlineResponse,
  parseReference,
  parseVerseListResponse,
  readCompletedCalls,
  runSplitAnnotation,
  VERSE_LIST_SYSTEM_PROMPT,
  VERSE_WINDOW_SYSTEM_PROMPT,
  writeCompletedCalls,
} from './annotate-transcript-split';

type Request = {
  messages: Array<{ role: string; content: string }>;
  reasoning_effort: string;
  guards: (c: unknown) => { outcome: string; errorMessage: string | null };
};

const mocks = vi.hoisted(() => ({
  createChatCompletionTracked: vi.fn(),
}));

vi.mock('../../util/llm', () => ({
  ANNOTATE_FALLBACK_MODEL: 'anthropic/test-fallback',
  createChatCompletionTracked: mocks.createChatCompletionTracked,
  llmFailureOutcome: (err: Error) =>
    err.message === 'refused' ? 'guard_content_filter' : 'create_failed',
}));

const METADATA = { channelName: 'Test', title: null, description: null };

const paragraphs = (...texts: string[]): EvalParagraph[] =>
  texts.map((text, order) => ({
    id: `p${order}`,
    order,
    text,
    words: text
      .split(/\s+/)
      .filter(Boolean)
      .map((word) => ({ word, start: 0, end: 0 })),
  }));

const located = (annotations: ResolvedAnnotation[]) =>
  annotations.map((a) => [a.paragraphId, a.rawSpan, a.metadata]);

const completion = (content: string) => ({
  choices: [{ finish_reason: 'stop', message: { content } }],
  usage: { prompt_tokens: 100, completion_tokens: 10 },
  service_tier: 'flex',
});

const targetOf = (request: Request) =>
  /<target>\n([\s\S]*)\n<\/target>/.exec(
    request.messages[1]?.content ?? '',
  )?.[1] ?? null;

beforeEach(() => {
  mocks.createChatCompletionTracked.mockReset();
});

describe('parseReference', () => {
  it.each([
    ['John', { book: 'John' }],
    ['Rom 8', { book: 'Rom', chapter: 8 }],
    ['1Sam 17-18', { book: '1Sam', chapter: 17, endChapter: 18 }],
    ['John 3:16', { book: 'John', chapter: 3, verse: 16 }],
    ['Eph 2:8-9', { book: 'Eph', chapter: 2, verse: 8, endVerse: 9 }],
    [
      'Gen 1:26–2:3',
      { book: 'Gen', chapter: 1, verse: 26, endChapter: 2, endVerse: 3 },
    ],
    ['Hosea 11:8', { book: 'Hos', chapter: 11, verse: 8 }],
    ['1 Corinthians 13', { book: '1Cor', chapter: 13 }],
    ['1 John 4:8', { book: '1John', chapter: 4, verse: 8 }],
    ['Song of Solomon 2', { book: 'Song', chapter: 2 }],
    ['Gen 2:4b', { book: 'Gen', chapter: 2, verse: 4 }],
    ['Gen 2:4b-7a', { book: 'Gen', chapter: 2, verse: 4, endVerse: 7 }],
    ['Acts 2:38ff.', { book: 'Acts', chapter: 2, verse: 38 }],
    ['Rom. 8:28', { book: 'Rom', chapter: 8, verse: 28 }],
    ['Acts 2:38 ff', { book: 'Acts', chapter: 2, verse: 38 }],
    ['Rom 8:28 - 30', { book: 'Rom', chapter: 8, verse: 28, endVerse: 30 }],
    [
      'Gen 1:26 – 2:3',
      { book: 'Gen', chapter: 1, verse: 26, endChapter: 2, endVerse: 3 },
    ],
    ['Ps 51:2, 7', { book: 'Ps', chapter: 51, verse: 2 }],
  ])('reads %s', (ref, expected) => {
    expect(parseReference(ref)).toEqual(expected);
  });

  it.each(['', 'Thomas 3', 'Tob 4:15', '8:28', 'John three', 'John 0:4'])(
    'rejects %j',
    (ref) => expect(parseReference(ref)).toBeNull(),
  );
});

describe('parseOutlineResponse', () => {
  const transcript = paragraphs(
    'Welcome, everyone.',
    'So let us talk about grace today.',
    'And that is grace. Now, turning to the law of God, we see',
  );
  const parse = (value: unknown) =>
    parseOutlineResponse(JSON.stringify(value), transcript);
  const titles = (value: unknown) =>
    parse(value).sections.map((s) => [s.paragraphId, s.metadata.title]);

  it('uses the quoted opening to correct a miscounted paragraph', () => {
    expect(
      titles({
        sections: [
          { p: 0, starts: 'So let us talk about', title: 'Grace' },
          { p: '[P2]', starts: 'Now turning to the law', title: '# The Law' },
        ],
      }),
    ).toEqual([
      ['p1', 'Grace'],
      ['p2', 'The Law'],
    ]);
  });

  it('does not follow a stock opening to a distant paragraph', () => {
    const calls = paragraphs(
      "All right, uh, let's go to Marco",
      'one',
      'two',
      'three',
      "All right, let's go to Dave",
    );
    const { sections } = parseOutlineResponse(
      JSON.stringify({
        sections: [
          { p: 0, starts: "All right let's go to Marco", title: 'Marco' },
          { p: 4, starts: "All right, let's go to Dave", title: 'Dave' },
        ],
      }),
      calls,
    );
    expect(sections.map((s) => s.paragraphId)).toEqual(['p0', 'p4']);
  });

  it('trusts the number when the quote is nowhere, if it exists', () => {
    const result = parse({
      sections: [
        { p: 9, starts: 'words nobody said here', title: 'Dropped' },
        { p: 1, starts: 'words nobody said here', title: 'Kept' },
      ],
    });
    expect(result.sections.map((s) => s.metadata.title)).toEqual(['Kept']);
    expect(result.skipped).toBe(1);
  });

  it('keeps one section per paragraph, in transcript order', () => {
    expect(
      titles({
        sections: [
          { p: 2, starts: '', title: 'Second' },
          { p: 1, starts: '', title: 'First' },
          { p: 1, starts: '', title: 'Again' },
          { p: 0, title: '' },
          { p: 0, starts: '', title: '# ' },
          'nonsense',
        ],
      }),
    ).toEqual([
      ['p1', 'First'],
      ['p2', 'Second'],
    ]);
  });

  it('unwraps link syntax and drops citations from keywords', () => {
    expect(
      parse({
        sections: [],
        keywords: [
          'means of grace',
          '[hypostatic union](#keyword)',
          '[Romans 8](#bible?book=Rom&chapter=8)',
          'Hebrews 11',
          'Romans chapter 13',
          'mark of the beast',
          42,
        ],
      }).keywords,
    ).toEqual(['means of grace', 'hypostatic union', 'mark of the beast']);
  });

  it('reads JSON inside a code fence', () => {
    expect(
      parseOutlineResponse(
        '```json\n{"sections":[{"p":1,"starts":"","title":"A"}]}\n```',
        transcript,
      ).sections,
    ).toHaveLength(1);
  });
});

describe('parseVerseListResponse', () => {
  const parse = (texts: string[], refs: unknown[]) =>
    parseVerseListResponse(JSON.stringify({ refs }), paragraphs(...texts));

  it('places words despite punctuation, case and apostrophe style', () => {
    const { annotations } = parse(
      ['Paul says, “Don’t be — conformed” to this world.'],
      [{ p: 0, text: "don't be conformed", ref: 'Rom 12:2' }],
    );
    expect(annotations).toMatchObject([
      { paragraphId: 'p0', startWord: 2, endWord: 6 },
    ]);
  });

  it('ignores single quotation marks around the words', () => {
    const { annotations } = parse(
      ["John says, 'God is love.' Amen"],
      [{ p: 0, text: 'God is love', ref: '1John 4:8' }],
    );
    expect(annotations).toMatchObject([{ startWord: 2, endWord: 5 }]);
  });

  it('expands an elided quotation', () => {
    const { annotations } = parse(
      ['He says for all have sinned and fall short of the glory of God, right'],
      [{ p: 0, text: 'for all have … glory of God', ref: 'Rom 3:23' }],
    );
    expect(annotations[0]?.rawSpan).toBe(
      'for all have sinned and fall short of the glory of God,',
    );
  });

  it('starts an elided quotation at the opening nearest its end', () => {
    const { annotations } = parse(
      [
        'for all have sinned and that means you. Again, for all have sinned and fall short of the glory of God',
      ],
      [{ p: 0, text: 'for all have sinned … glory of God', ref: 'Rom 3:23' }],
    );
    expect(annotations[0]?.rawSpan).toBe(
      'for all have sinned and fall short of the glory of God',
    );
  });

  it('reads the first number of a paragraph range', () => {
    const { annotations } = parse(
      ['one', 'Romans 8:28'],
      [{ p: 'P1-P2', text: 'Romans 8:28', ref: 'Rom 8:28' }],
    );
    expect(annotations[0]?.paragraphId).toBe('p1');
  });

  it('puts repeats on successive occurrences', () => {
    const { annotations } = parse(
      ['Romans 8 is great and I love Romans 8 so much'],
      [
        { p: 0, text: 'Romans 8', ref: 'Rom 8' },
        { p: 0, text: 'Romans 8', ref: 'Rom 8' },
        { p: 0, text: 'Romans 8', ref: 'Rom 8' },
      ],
    );
    expect(annotations.map((a) => a.startWord)).toEqual([0, 7]);
  });

  it("doesn't move a reference listed twice to the next paragraph", () => {
    const { annotations } = parse(
      ['in verse 5 we see', 'now in Romans 8 verse 5 he says'],
      [
        { p: 0, text: 'verse 5', ref: 'Exod 5:5' },
        { p: 0, text: 'verse 5', ref: 'Exod 5:5' },
      ],
    );
    expect(annotations.map((a) => a.paragraphId)).toEqual(['p0']);
  });

  it('looks past a paragraph that only has the opening of a quotation', () => {
    const { annotations } = parse(
      [
        'For God so loved the world, we will come to that',
        'For God so loved the world that whoever believes shall have everlasting life',
      ],
      [
        {
          p: 0,
          text: 'For God so loved the … have everlasting life',
          ref: 'John 3:16',
        },
      ],
    );
    expect(annotations.map((a) => a.paragraphId)).toEqual(['p1']);
  });

  it('accepts an elided quotation whose ends overlap', () => {
    const { annotations } = parse(
      ['He says all things work together for good to them that love God'],
      [
        {
          p: 0,
          text: 'all things work together for … together for good to them',
          ref: 'Rom 8:28',
        },
      ],
    );
    expect(annotations).toMatchObject([{ startWord: 2, endWord: 10 }]);
  });

  it("accepts the transcript's own ellipsis in a quotation", () => {
    const { annotations } = parse(
      ['and he said...God so loved the world'],
      [{ p: 0, text: 'he said...God so loved the world', ref: 'John 3:16' }],
    );
    expect(annotations).toMatchObject([{ startWord: 1, endWord: 7 }]);
  });

  it('keeps a longer reference that starts with an earlier one', () => {
    const { annotations } = parse(
      ['Now Romans 8 says all things work together'],
      [
        { p: 0, text: 'Romans 8', ref: 'Rom 8' },
        {
          p: 0,
          text: 'Romans 8 says all things work together',
          ref: 'Rom 8:28',
        },
      ],
    );
    expect(annotations.map((a) => a.metadata)).toContainEqual(
      expect.objectContaining({ verse: 28 }),
    );
  });

  it('finds quotations in a language without spaces', () => {
    const { annotations } = parse(
      [
        '因为神爱世人，甚至将他的独生子赐给他们。神就是爱。 这是约翰福音三章十六节。',
      ],
      [
        {
          p: 0,
          text: '神爱世人，甚至将他的独生子赐给他们',
          ref: 'John 3:16',
        },
        { p: 0, text: '神就是爱', ref: '1John 4:8' },
      ],
    );
    expect(annotations).toMatchObject([
      { startWord: 0, endWord: 1, metadata: { book: 'John' } },
      { startWord: 0, endWord: 1, metadata: { book: '1John' } },
    ]);
  });

  it('finds a quotation filed under the wrong paragraph', () => {
    const { annotations } = parse(
      ['one', 'two', 'three', 'the wages of sin is death'],
      [{ p: 0, text: 'the wages of sin is death', ref: 'Rom 6:23' }],
    );
    expect(annotations[0]?.paragraphId).toBe('p3');
  });

  it('does not chase a few words across the sermon', () => {
    const { annotations, skippedItems } = parse(
      ['one', 'two', 'three', 'again in verse 5 there'],
      [{ p: 0, text: 'in verse 5', ref: 'Rom 6:5' }],
    );
    expect(annotations).toEqual([]);
    expect(skippedItems).toMatchObject([{ reason: 'not_found' }]);
  });

  it('merges a citation with the quotation beside it', () => {
    const { annotations } = parse(
      ['John 11:35 says Jesus wept and so do we'],
      [
        { p: 0, text: 'Jesus wept', ref: 'John 11:35' },
        { p: 0, text: 'John 11:35', ref: 'John 11:35' },
      ],
    );
    expect(located(annotations)).toEqual([
      [
        'p0',
        'John 11:35 says Jesus wept',
        { book: 'John', chapter: 11, verse: 35 },
      ],
    ]);
  });

  it('reports references it cannot use', () => {
    const { annotations, skippedItems } = parse(
      ['the kingdom is spread out'],
      [
        { p: 0, text: 'the kingdom is spread out', ref: 'Thomas 113' },
        { p: 0, text: 'words never said', ref: 'Rom 1:1' },
        { p: 0 },
      ],
    );
    expect(annotations).toEqual([]);
    expect(skippedItems.map((s) => s.reason)).toEqual([
      'invalid_metadata',
      'not_found',
    ]);
  });
});

describe('runSplitAnnotation', () => {
  // 20 paragraphs: three windows of 8, 8 and 4.
  const transcript = paragraphs(
    ...Array.from({ length: 20 }, (_, i) =>
      i === 9
        ? 'He quoted all have sinned and fall short and moved on'
        : `This is paragraph number ${i} about sign gifts`,
    ),
  );
  const outline = JSON.stringify({
    sections: [{ p: 9, starts: 'He quoted all have', title: 'Sin' }],
    keywords: ['sign gift'],
  });
  const answer = (request: Request) => {
    const system = request.messages[0]?.content;
    if (system === VERSE_WINDOW_SYSTEM_PROMPT) {
      return completion(
        (targetOf(request) ?? '').replace(
          'all have sinned and fall short',
          '[all have sinned and fall short](#bible?book=Rom&chapter=3&verse=23)',
        ),
      );
    }
    return completion(
      system === VERSE_LIST_SYSTEM_PROMPT
        ? '{"refs":[{"p":9,"text":"all have sinned and fall short","ref":"Rom 3:23"}]}'
        : outline,
    );
  };

  it.each([
    ['windows', 4],
    ['whole-sermon', 2],
  ] as const)('combines the calls of %s', async (strategy, calls) => {
    mocks.createChatCompletionTracked.mockImplementation(async (r) =>
      answer(r),
    );
    const { annotations, stats } = await runSplitAnnotation(
      transcript,
      METADATA,
      'openai/gpt-6-luna',
      strategy,
    );

    expect(mocks.createChatCompletionTracked).toHaveBeenCalledTimes(calls);
    expect(stats).toMatchObject({
      outline: 1,
      keyword: 19,
      promptTokens: 100 * calls,
      completionTokens: 10 * calls,
    });
    expect(
      annotations.filter((a) => a.kind === 'OUTLINE').map((a) => a.paragraphId),
    ).toEqual(['p9']);
    expect(annotations).toContainEqual(
      expect.objectContaining({
        kind: 'BIBLE',
        paragraphId: 'p9',
        startWord: 2,
        endWord: 8,
        metadata: expect.objectContaining({
          book: 'Rom',
          chapter: 3,
          verse: 23,
        }),
      }),
    );
  });

  it('gives each window its neighbours as context, not as target', async () => {
    mocks.createChatCompletionTracked.mockImplementation(async (r) =>
      answer(r),
    );
    await runSplitAnnotation(
      transcript,
      METADATA,
      'openai/gpt-6-luna',
      'windows',
    );
    const requests = mocks.createChatCompletionTracked.mock.calls.map(
      ([r]) => r as Request,
    );
    const targets = requests.map(targetOf).filter((t) => t !== null);
    expect(targets.join('\n\n')).toBe(
      transcript.map((p) => p.text).join('\n\n'),
    );
    const middle = requests.find((r) => targetOf(r)?.includes('number 8 '));
    const [context] = (middle?.messages[1]?.content ?? '').split('<target>');
    expect(context).toContain('number 4 ');
    expect(context).toContain('number 7 ');
    expect(context).toContain('number 16 ');
    expect(context).not.toContain('number 3 ');
    expect(context).not.toContain('number 17 ');
  });

  it('rejects an unechoed window and a response that is not JSON', async () => {
    mocks.createChatCompletionTracked.mockImplementation(async (r) =>
      answer(r),
    );
    await runSplitAnnotation(
      transcript,
      METADATA,
      'openai/gpt-6-luna',
      'windows',
    );
    for (const [request] of mocks.createChatCompletionTracked.mock.calls as [
      Request,
    ][]) {
      const isWindow =
        request.messages[0]?.content === VERSE_WINDOW_SYSTEM_PROMPT;
      expect(request.guards(completion('Too short.')).outcome).toBe(
        isWindow ? 'guard_silent_summarization' : 'guard_invalid_response',
      );
      expect(request.guards(answer(request)).errorMessage).toBeNull();
      if (isWindow) {
        const [, context] =
          /<context_before>\n([\s\S]*)\n<\/context_before>/.exec(
            request.messages[1]?.content ?? '',
          ) ?? [];
        if (!context?.startsWith('(')) {
          expect(
            request.guards(completion(`${context}\n\n${targetOf(request)}`))
              .outcome,
          ).toBe('guard_invalid_response');
        }
      }
    }
  });

  it('keeps finished calls when one fails, and only repeats that one', async () => {
    const completed: CompletedCalls = new Map();
    const run = () =>
      runSplitAnnotation(transcript, METADATA, 'openai/gpt-6-luna', 'windows', {
        completed,
      });
    mocks.createChatCompletionTracked.mockImplementation(async (r) => {
      if (targetOf(r)?.includes('number 0 ')) throw new Error('429');
      return answer(r);
    });
    await expect(run()).rejects.toThrow('429');
    expect(completed.size).toBe(3);

    mocks.createChatCompletionTracked.mockClear();
    mocks.createChatCompletionTracked.mockImplementation(async (r) =>
      answer(r),
    );
    await run();
    expect(mocks.createChatCompletionTracked).toHaveBeenCalledTimes(1);
  });

  it('gives up on one hopeless window rather than on the upload', async () => {
    const long = Array.from({ length: 32 }, (_, i) => `Paragraph ${i} here`);
    const fail = (hopeless: string[], err: Error) =>
      mocks.createChatCompletionTracked.mockImplementation(async (r) => {
        if (hopeless.some((text) => targetOf(r)?.includes(text))) {
          throw err;
        }
        return answer(r);
      });
    const run = () =>
      runSplitAnnotation(
        paragraphs(...long),
        METADATA,
        'openai/gpt-6-luna',
        'windows',
      );
    const notEchoed = ApplicationFailure.nonRetryable('not echoed');
    for (const err of [notEchoed, new Error('refused')]) {
      fail(['Paragraph 0 here'], err);
      await expect(run()).resolves.toMatchObject({ lostWindows: 1 });
    }
    fail(['Paragraph 0 here', 'Paragraph 8 here'], notEchoed);
    await expect(run()).rejects.toThrow('not echoed');
  });

  it('fails for good when the outline is refused', async () => {
    mocks.createChatCompletionTracked.mockImplementation(async (r) => {
      if (targetOf(r) === null) throw new Error('refused');
      return answer(r);
    });
    await expect(
      runSplitAnnotation(transcript, METADATA, 'openai/gpt-6-luna', 'windows'),
    ).rejects.toMatchObject({ nonRetryable: true, message: 'refused' });
  });

  it("doesn't pay for a hopeless window again on a retry", async () => {
    const long = Array.from({ length: 40 }, (_, i) => `Paragraph ${i} here`);
    const completed: CompletedCalls = new Map();
    const run = () =>
      runSplitAnnotation(
        paragraphs(...long),
        METADATA,
        'openai/gpt-6-luna',
        'windows',
        { completed },
      );
    mocks.createChatCompletionTracked.mockImplementation(async (r) => {
      const target = targetOf(r);
      if (target?.includes('Paragraph 0 here')) throw new Error('refused');
      if (target?.includes('Paragraph 8 here')) throw new Error('429');
      return answer(r);
    });
    await expect(run()).rejects.toThrow('429');

    mocks.createChatCompletionTracked.mockClear();
    mocks.createChatCompletionTracked.mockImplementation(async (r) =>
      answer(r),
    );
    await expect(run()).resolves.toMatchObject({ lostWindows: 1 });
    expect(mocks.createChatCompletionTracked).toHaveBeenCalledTimes(1);
    expect(
      [...completed.values()].flatMap((call) => call.hopeless ?? []),
    ).toEqual([{ message: 'refused', outcome: 'guard_content_filter' }]);
  });

  it('rejects lists of the wrong shape', async () => {
    mocks.createChatCompletionTracked.mockImplementation(async (r) =>
      answer(r),
    );
    await runSplitAnnotation(
      transcript,
      METADATA,
      'openai/gpt-6-luna',
      'whole-sermon',
    );
    for (const [request] of mocks.createChatCompletionTracked.mock.calls as [
      Request,
    ][]) {
      const outcome = (content: string) =>
        request.guards(completion(content)).outcome;
      expect(
        outcome('{"refs":[{"paragraph":3}],"sections":[{}],"keywords":[]}'),
      ).toBe('guard_invalid_response');
      expect(
        outcome('{"refs":[1],"sections":[],"keywords":[{"text":"a"}]}'),
      ).toBe('guard_invalid_response');
      // An empty list is asked about once more at this length.
      expect(outcome('{"refs":[],"sections":[],"keywords":[]}')).toBe(
        'guard_invalid_response',
      );
      expect(outcome('{"refs":[],"sections":[],"keywords":[]}')).toBe(
        'success',
      );
    }
  });

  it('lets a short transcript have no references or sections', async () => {
    mocks.createChatCompletionTracked.mockImplementation(async (r) =>
      answer(r),
    );
    await runSplitAnnotation(
      transcript.slice(0, 5),
      METADATA,
      'openai/gpt-6-luna',
      'whole-sermon',
    );
    for (const [request] of mocks.createChatCompletionTracked.mock.calls as [
      Request,
    ][]) {
      expect(
        request.guards(completion('{"refs":[],"sections":[],"keywords":[]}'))
          .outcome,
      ).toBe('success');
    }
  });

  it('reports a permanent failure over a temporary one', async () => {
    mocks.createChatCompletionTracked.mockImplementation(async (r) => {
      if (targetOf(r)?.includes('number 0 ')) throw new Error('429');
      if (targetOf(r) === null || targetOf(r)?.includes('number 16 ')) {
        throw ApplicationFailure.nonRetryable(
          'truncated',
          DETERMINISTIC_LLM_FALLBACK_FAILURE,
        );
      }
      return answer(r);
    });
    await expect(
      runSplitAnnotation(transcript, METADATA, 'openai/gpt-6-luna', 'windows'),
    ).rejects.toThrow('truncated');
  });
});

describe('completed-call checkpoints', () => {
  const call = (text: string) => ({
    text,
    promptTokens: 1,
    completionTokens: 1,
    costUsd: null,
  });

  it('round-trips through JSON', () => {
    const completed: CompletedCalls = new Map([['a', call('x')]]);
    expect(
      readCompletedCalls(
        JSON.parse(JSON.stringify(writeCompletedCalls(completed))),
      ),
    ).toEqual(completed);
  });

  it('ignores details it did not write', () => {
    expect(readCompletedCalls(undefined).size).toBe(0);
    expect(readCompletedCalls({ done: 3 }).size).toBe(0);
  });

  it('stays under the payload limit', () => {
    const completed: CompletedCalls = new Map(
      Array.from({ length: 5 }, (_, i) => [
        String(i),
        call('x'.repeat(400_000)),
      ]),
    );
    expect(JSON.stringify(writeCompletedCalls(completed)).length).toBeLessThan(
      1_100_000,
    );
  });
});
