import { TRPCError } from '@trpc/server';
import {
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from 'vitest';

import { long as longGuide } from '@/study-guide/long-guide.fixture';

import { getStudyGuideOutput } from './tools';

const osSearch = vi.fn();
vi.mock('@letschurch/opensearch', () => ({
  MEDIA_INDEX: 'lc_media_v1',
  MEDIA_SEARCH_MAX_CANDIDATES: 60,
  MEDIA_SEARCH_MAX_PAGE_SIZE: 60,
  osSearch: (...args: unknown[]) => osSearch(...args),
}));

// ./tools only needs these limits; the real module connects to the database.
vi.mock('@/trpc/procedures/search', () => ({
  SEARCH_FILTER_MAX_ITEMS: 20,
  SEARCH_QUERY_MAX_LENGTH: 500,
}));

let handlers: typeof import('./handlers');

beforeAll(async () => {
  vi.stubEnv('WEB_URL', 'https://lets.church');
  handlers = await import('./handlers');
});

const MEDIA_ID = '111111114Ay6byyrXg5r6J';

type Caller = Parameters<typeof handlers.getSermon>[0];
// Only the procedures each test touches are stubbed.
const fakeCaller = (impl: Record<string, Record<string, unknown>>) =>
  impl as unknown as Caller;

describe('get_sermon', () => {
  it('merges media details with the index rollups and links timestamps', async () => {
    osSearch.mockResolvedValueOnce({
      hits: {
        hits: [
          {
            _source: {
              speakers: ['Andrew Case'],
              bibleRefs: ['Matt.10.8', '1Tim.5.18'],
            },
          },
        ],
      },
    });
    const caller = fakeCaller({
      media: {
        getMediaById: vi.fn(async () => ({
          id: MEDIA_ID,
          title: 'The Dorean Principle in Five Minutes',
          publishedAt: new Date('2026-09-02T23:33:47.491Z'),
          lengthSeconds: 328.26,
          channel: { slug: 'selling-jesus', name: 'Selling Jesus' },
          transcribingFinishedAt: new Date(),
          hasTranscript: true,
          isLive: false,
          viewCount: 12,
          description: 'desc',
          summary: 'sum',
          license: 'CC-BY-4.0',
          outline: [
            {
              title: 'Intro',
              description: null,
              startSeconds: 61.9,
              endSeconds: 120,
            },
          ],
          series: { id: 'seriesId', title: 'A Series' },
        })),
      },
    });

    const sermon = await handlers.getSermon(caller, { id: MEDIA_ID });

    expect(sermon).toMatchObject({
      url: `https://lets.church/media/${MEDIA_ID}`,
      channel: { url: 'https://lets.church/channel/selling-jesus' },
      publishedAt: '2026-09-02T23:33:47.491Z',
      speakers: ['Andrew Case'],
      hasTranscript: true,
      scriptureRefs: [
        { ref: 'Matt.10.8', label: 'Matthew 10:8' },
        { ref: '1Tim.5.18', label: '1 Timothy 5:18' },
      ],
      series: { url: 'https://lets.church/series/seriesId' },
    });
    expect(sermon.outline[0]?.url).toBe(
      `https://lets.church/media/${MEDIA_ID}#t=61`,
    );
  });

  it('still answers when the index lookup fails', async () => {
    osSearch.mockRejectedValueOnce(new Error('opensearch down'));
    const caller = fakeCaller({
      media: {
        getMediaById: vi.fn(async () => ({
          id: MEDIA_ID,
          title: 't',
          publishedAt: null,
          lengthSeconds: null,
          channel: { slug: 's', name: 'S' },
          transcribingFinishedAt: null,
          hasTranscript: false,
          isLive: false,
          viewCount: 0,
          description: null,
          summary: null,
          license: null,
          outline: [],
          series: null,
        })),
      },
    });
    const sermon = await handlers.getSermon(caller, { id: MEDIA_ID });
    expect(sermon.speakers).toEqual([]);
    expect(sermon.scriptureRefs).toEqual([]);
  });

  it('reports unknown and unviewable media as a tool error', async () => {
    osSearch.mockResolvedValueOnce({ hits: { hits: [] } });
    const caller = fakeCaller({
      media: { getMediaById: vi.fn(async () => null) },
    });
    await expect(
      handlers.getSermon(caller, { id: MEDIA_ID }),
    ).rejects.toBeInstanceOf(handlers.ToolError);
    await expect(
      handlers.getSermon(caller, { id: 'not an id!' }),
    ).rejects.toBeInstanceOf(handlers.ToolError);
  });
});

describe('get_transcript', () => {
  const paragraphs = Array.from({ length: 10 }, (_, order) => ({
    order,
    start: order * 10,
    end: order * 10 + 10,
    speaker: 'SPEAKER_00',
    speakerName: 'Andrew Case',
    text: `paragraph ${order}`,
    words: [],
    annotations:
      order === 3
        ? [
            {
              kind: 'OUTLINE',
              startWord: null,
              endWord: null,
              metadata: { title: 'Point one' },
            },
            {
              kind: 'BIBLE',
              startWord: 1,
              endWord: 2,
              metadata: { book: 'Matt', chapter: 10, verse: 8 },
            },
            // Stored before single-chapter books were pinned to chapter 1.
            {
              kind: 'BIBLE',
              startWord: 0,
              endWord: 1,
              metadata: { book: 'Jude', verse: 3 },
            },
          ]
        : [],
  }));
  const caller = fakeCaller({
    media: {
      // Deliberately out of order: the handler sorts by paragraph number.
      getTranscriptParagraphs: vi.fn(async () => [...paragraphs].reverse()),
    },
  });

  it('pages by paragraph and reports where to continue', async () => {
    const page = await handlers.getTranscript(caller, {
      id: MEDIA_ID,
      fromParagraph: 2,
      maxParagraphs: 3,
    });
    expect(page.paragraphs.map((p) => p.paragraph)).toEqual([2, 3, 4]);
    expect(page.nextParagraph).toBe(5);
    expect(page.totalParagraphs).toBe(10);
    expect(page.scriptureRefs).toEqual([
      { ref: 'Matt.10.8', label: 'Matthew 10:8', paragraph: 3 },
      { ref: 'Jude.1.3', label: 'Jude 3', paragraph: 3 },
    ]);
    // The outline covers the whole sermon, not just the window.
    expect(page.outline).toEqual([
      {
        title: 'Point one',
        paragraph: 3,
        startSec: 30,
        url: `https://lets.church/media/${MEDIA_ID}#t=30`,
      },
    ]);
  });

  it('starts at the paragraph playing at fromSec and ends cleanly', async () => {
    const page = await handlers.getTranscript(caller, {
      id: MEDIA_ID,
      fromSec: 85,
      maxParagraphs: 40,
    });
    expect(page.paragraphs.map((p) => p.paragraph)).toEqual([8, 9]);
    expect(page.nextParagraph).toBeNull();
  });

  it('rejects ambiguous windows', async () => {
    await expect(
      handlers.getTranscript(caller, {
        id: MEDIA_ID,
        fromSec: 1,
        fromParagraph: 1,
        maxParagraphs: 40,
      }),
    ).rejects.toThrow('not both');
  });
});

describe('study guides', () => {
  const pdfPath = `/media/${MEDIA_ID}/study-guide.pdf`;
  const ready = { status: 'ready', url: pdfPath };

  it('requests a guide and links the PDF once it exists', async () => {
    const request = vi
      .fn()
      .mockResolvedValueOnce({ status: 'pending' })
      .mockResolvedValueOnce(ready);
    const caller = fakeCaller({ studyGuide: { request } });

    await expect(
      handlers.requestStudyGuide(caller, { id: MEDIA_ID }),
    ).resolves.toEqual({ id: MEDIA_ID, status: 'pending', pdfUrl: null });
    await expect(
      handlers.requestStudyGuide(caller, { id: MEDIA_ID }),
    ).resolves.toEqual({
      id: MEDIA_ID,
      status: 'ready',
      pdfUrl: `https://lets.church${pdfPath}`,
    });
  });

  it('tells the agent why a sermon can’t have a guide', async () => {
    const refuse = (code: 'FORBIDDEN' | 'NOT_FOUND', message?: string) =>
      handlers.requestStudyGuide(
        fakeCaller({
          studyGuide: {
            request: vi
              .fn()
              .mockRejectedValue(new TRPCError({ code, message })),
          },
        }),
        { id: MEDIA_ID },
      );

    await expect(
      refuse('FORBIDDEN', 'Downloads are turned off for this media.'),
    ).rejects.toMatchObject({
      name: 'ToolError',
      message: 'Downloads are turned off for this media.',
    });
    await expect(refuse('NOT_FOUND')).rejects.toMatchObject({
      name: 'ToolError',
      message: `No sermon with id "${MEDIA_ID}".`,
    });
  });

  it('leaves rate limiting to the server’s shared handling', async () => {
    const error = new TRPCError({ code: 'TOO_MANY_REQUESTS' });
    const caller = fakeCaller({
      studyGuide: { request: vi.fn().mockRejectedValue(error) },
    });
    await expect(
      handlers.requestStudyGuide(caller, { id: MEDIA_ID }),
    ).rejects.toBe(error);
  });

  it('returns the guide’s text with timestamped links', async () => {
    const caller = fakeCaller({
      studyGuide: {
        status: vi.fn(async () => ready),
        content: vi.fn(async () => longGuide),
      },
    });

    const result = await handlers.getStudyGuide(caller, { id: MEDIA_ID });

    expect(getStudyGuideOutput.parse(result)).toEqual(result);
    expect(result.pdfUrl).toBe(`https://lets.church${pdfPath}`);
    expect(result.guide?.keyPassage?.label).toBe('Romans 3:23-28');
    for (const [i, quote] of longGuide.quotes.entries()) {
      expect(result.guide?.quotes[i]?.url).toBe(
        `https://lets.church/media/${MEDIA_ID}#t=${Math.floor(quote.startSec)}`,
      );
    }
    const i = longGuide.outline.findIndex((o) => o.answer !== null);
    const point = longGuide.outline[i];
    expect(result.guide?.outline[i]).toMatchObject({
      text: `${point?.before}${point?.answer}${point?.after}`,
      blank: point?.answer,
    });
  });

  it('keeps a blank with no recorded answer visible', async () => {
    const caller = fakeCaller({
      studyGuide: {
        status: vi.fn(async () => ready),
        content: vi.fn(async () => ({
          ...longGuide,
          outline: [
            {
              marker: 'I.',
              before: 'Scripture is ',
              answer: '',
              after: ' for all.',
              startSec: null,
            },
          ],
        })),
      },
    });
    const result = await handlers.getStudyGuide(caller, { id: MEDIA_ID });
    expect(result.guide?.outline).toEqual([
      {
        marker: 'I.',
        text: 'Scripture is ____ for all.',
        blank: null,
        startSec: null,
        url: null,
      },
    ]);
  });

  describe('while one is being written', () => {
    beforeEach(() => {
      vi.useFakeTimers();
    });
    afterEach(() => {
      vi.useRealTimers();
    });

    it('waits for it', async () => {
      const status = vi
        .fn()
        .mockResolvedValueOnce({ status: 'pending' })
        .mockResolvedValue(ready);
      const result = handlers.getStudyGuide(
        fakeCaller({
          studyGuide: { status, content: vi.fn(async () => longGuide) },
        }),
        { id: MEDIA_ID },
      );
      await vi.advanceTimersByTimeAsync(3_000);
      await expect(result).resolves.toMatchObject({ status: 'ready' });
      expect(status).toHaveBeenCalledTimes(2);
    });

    it('gives up waiting after 25 seconds', async () => {
      const result = handlers.getStudyGuide(
        fakeCaller({
          studyGuide: { status: vi.fn(async () => ({ status: 'pending' })) },
        }),
        { id: MEDIA_ID },
      );
      await vi.advanceTimersByTimeAsync(25_000);
      await expect(result).resolves.toEqual({
        id: MEDIA_ID,
        status: 'pending',
        pdfUrl: null,
        guide: null,
      });
    });
  });

  it('reports a failure without starting another generation', async () => {
    const request = vi.fn();
    const caller = fakeCaller({
      studyGuide: {
        request,
        status: vi.fn(async () => ({ status: 'failed' })),
      },
    });
    await expect(
      handlers.getStudyGuide(caller, { id: MEDIA_ID }),
    ).resolves.toMatchObject({ status: 'failed', guide: null });
    expect(request).not.toHaveBeenCalled();
  });
});

describe('find_churches', () => {
  it('formats meeting addresses and sorts by computed distance', async () => {
    const church = (slug: string, latitude: number | null) => ({
      slug,
      name: slug,
      websiteUrl: null,
      addresses: [
        {
          streetAddress: '1 Main St',
          locality: 'Town',
          region: 'CA',
          postalCode: '90000',
          country: 'United States',
          latitude,
          longitude: latitude === null ? null : -118.24,
        },
      ],
      tags: [{ slug: 'baptist', label: 'Baptist', category: 'DENOMINATION' }],
    });
    const caller = fakeCaller({
      church: {
        searchChurches: vi.fn(async () => ({
          items: [
            church('far', 34.5),
            church('unknown', null),
            church('near', 34.1),
          ],
          total: 3,
        })),
      },
    });

    const { churches } = await handlers.findChurches(caller, {
      lat: 34.05,
      lon: -118.24,
      radiusMiles: 50,
      limit: 15,
    });

    expect(churches.map((c) => c.slug)).toEqual(['near', 'far', 'unknown']);
    expect(churches[0]?.distanceMiles).toBeCloseTo(3.5, 0);
    expect(churches[0]?.address).toBe(
      '1 Main St, Town, CA, 90000, United States',
    );
    expect(churches[2]).toMatchObject({ address: null, distanceMiles: null });
  });
});

describe('search snippets', () => {
  it('strips highlight tags and decodes the highlighter’s HTML escaping', () => {
    expect(
      handlers.snippetToPlainText(
        'I&#x27;m <mark>called</mark> &amp; &quot;sent&quot; &lt;3 &#8212; &#x2F;',
      ),
    ).toBe('I\'m called & "sent" <3 — /');
    // Decoding happens once: an escaped entity stays literal text.
    expect(handlers.snippetToPlainText('&amp;lt;')).toBe('&lt;');
    expect(handlers.snippetToPlainText('&bogus; &#0;')).toBe('&bogus; &#0;');
  });
});

describe('search_sermons languages', () => {
  const emptyResult = {
    items: [],
    mediaCount: 0,
    channels: [],
    facetedChannels: [],
    facetedSpeakers: [],
    facetedVerses: [],
    facetedYears: [],
    facetedLanguages: [
      { code: 'en', label: 'English', count: 7 },
      { code: 'sv', label: 'Swedish', count: 3 },
    ],
    nextCursor: null,
    searchLogId: null,
  };

  it('filters by language alone and returns language refinements', async () => {
    const hybridSearch = vi.fn(async () => emptyResult);
    const caller = fakeCaller({
      search: { hybridSearch, suggest: vi.fn() },
    });

    const result = await handlers.searchSermons(caller, {
      query: '',
      languages: ['sv'],
      sort: 'relevance',
      limit: 10,
      offset: 0,
    });

    expect(hybridSearch).toHaveBeenCalledWith(
      expect.objectContaining({ q: '', languages: ['sv'] }),
    );
    expect(result.refine.languages).toEqual([
      { value: 'en', label: 'English', count: 7 },
      { value: 'sv', label: 'Swedish', count: 3 },
    ]);
    // A language filter alone counts as a filter; it has no did-you-mean.
    expect(result.unmatchedFilters).toEqual([]);
  });

  it("doesn't call a filter unmatched when its lookup fails", async () => {
    const caller = fakeCaller({
      search: {
        hybridSearch: vi.fn(async () => emptyResult),
        suggest: vi.fn(async () => {
          throw new TRPCError({ code: 'TOO_MANY_REQUESTS' });
        }),
      },
    });

    const result = await handlers.searchSermons(caller, {
      query: 'grace',
      speakers: ['Jane Doe'],
      sort: 'relevance',
      limit: 10,
      offset: 0,
    });

    expect(result.unmatchedFilters).toEqual([]);
  });
});

describe('find_filter_values languages', () => {
  const suggest = vi.fn(async () => ({
    titles: [],
    facetGroups: [
      {
        kind: 'languages',
        title: 'Language',
        rows: [{ value: 'sv', label: 'Swedish', count: 3, avatarUrl: null }],
      },
      {
        kind: 'speakers',
        title: 'Speakers',
        rows: [{ value: 'A', label: 'A', count: 1, avatarUrl: null }],
      },
    ],
  }));

  it('returns language buckets from the palette', async () => {
    const caller = fakeCaller({ search: { suggest } });
    const values = await handlers.findFilterValues(caller, {
      query: 'swedish',
      limit: 6,
    });
    expect(values.languages).toEqual([
      { value: 'sv', label: 'Swedish', count: 3 },
    ]);
  });

  it('honors the language kind', async () => {
    const caller = fakeCaller({ search: { suggest } });
    const onlyLanguage = await handlers.findFilterValues(caller, {
      query: 'swedish',
      kinds: ['language'],
      limit: 6,
    });
    expect(onlyLanguage.languages).toHaveLength(1);
    expect(onlyLanguage.speakers).toEqual([]);

    const noLanguage = await handlers.findFilterValues(caller, {
      query: 'swedish',
      kinds: ['speaker'],
      limit: 6,
    });
    expect(noLanguage.languages).toEqual([]);
  });
});
