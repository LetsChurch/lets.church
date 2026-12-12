import { describe, expect, test, vi } from 'vitest';

vi.mock('@letschurch/db', () => ({
  db: {},
  UploadRecord: {},
  UploadTranslation: {},
}));
vi.mock('../../util/llm', () => ({
  createChatCompletionTracked: vi.fn(),
  ANNOTATE_FALLBACK_MODEL: null,
}));
vi.mock('./translate-transcript', () => ({
  TRANSLATE_MODEL: 'openai/test',
  TRANSLATION_LANGUAGE: 'en',
}));

import {
  buildMetadataTranslationSystemPrompt,
  droppedFields,
  parseMetadataTranslation,
} from './translate-upload-metadata';

describe('parseMetadataTranslation', () => {
  test('reads the translated fields, keeping nulls', () => {
    expect(
      parseMetadataTranslation(
        '{"title":"Grace","description":null,"summary":"About grace."}',
      ),
    ).toEqual({ title: 'Grace', description: null, summary: 'About grace.' });
  });

  test('strips code fences a model adds anyway', () => {
    expect(parseMetadataTranslation('```json\n{"title":"Grace"}\n```')).toEqual(
      { title: 'Grace' },
    );
  });

  test('rejects a reply that is not the expected object', () => {
    expect(() => parseMetadataTranslation('Grace')).toThrow();
    expect(() => parseMetadataTranslation('{"title":3}')).toThrow();
  });
});

describe('buildMetadataTranslationSystemPrompt', () => {
  test('names the source language', () => {
    expect(buildMetadataTranslationSystemPrompt('sv')).toContain(
      'from Swedish into English',
    );
  });
});

describe('droppedFields', () => {
  test('lists fields sent with text that came back missing or blank', () => {
    expect(
      droppedFields(
        {
          title: 'Nåd',
          description: 'Om nåd',
          summary: null,
          searchSummary: 'x',
        },
        { title: 'Grace', description: '  ', searchSummary: undefined },
      ),
    ).toEqual(['description', 'searchSummary']);
  });

  test('accepts a complete reply, and null for a field sent as null', () => {
    expect(
      droppedFields(
        { title: 'Nåd', description: null },
        { title: 'Grace', description: null },
      ),
    ).toEqual([]);
  });
});
