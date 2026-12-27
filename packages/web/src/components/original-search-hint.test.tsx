import { renderToStaticMarkup } from 'react-dom/server';
import { expect, test, vi } from 'vitest';

import { OriginalSearchHint } from './original-search-hint';
import type { TranscriptAnnotation } from './transcript-paragraphs';

vi.mock('@/components/ui', () => ({ notifications: { show: vi.fn() } }));

const render = (annotations: TranscriptAnnotation[]) =>
  renderToStaticMarkup(
    <OriginalSearchHint
      onSearch={vi.fn()}
      paragraphs={[
        {
          order: 0,
          start: 0,
          end: 1,
          speaker: null,
          speakerName: null,
          text: 'halagos',
          words: [{ word: 'halagos', start: 0, end: 1 }],
          annotations,
        },
      ]}
    />,
  );
const said = (language: string): TranscriptAnnotation => ({
  kind: 'ORIGINAL',
  startWord: 0,
  endWord: 1,
  metadata: { language, text: 'ὁ λόγος', words: [] },
});

test('shows only for a transcript with an original language in it', () => {
  expect(render([])).toBe('');
  expect(render([said('el')])).toContain(
    'aria-label="How to search for Greek"',
  );
});
