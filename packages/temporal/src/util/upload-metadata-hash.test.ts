import { describe, expect, test } from 'vitest';

import { metadataSourceHash } from './upload-metadata-hash';

const base = { title: 'Nåd', description: 'Om nåd', summary: 'Sammanfattning' };

describe('metadataSourceHash', () => {
  test('is stable for the same text', () => {
    expect(metadataSourceHash({ ...base })).toBe(metadataSourceHash(base));
  });

  test('changes when any field changes', () => {
    const hash = metadataSourceHash(base);
    expect(metadataSourceHash({ ...base, title: 'Tro' })).not.toBe(hash);
    expect(metadataSourceHash({ ...base, description: null })).not.toBe(hash);
    expect(metadataSourceHash({ ...base, summary: 'Annan' })).not.toBe(hash);
  });

  test('keeps field boundaries apart', () => {
    expect(
      metadataSourceHash({ title: 'ab', description: 'c', summary: null }),
    ).not.toBe(
      metadataSourceHash({ title: 'a', description: 'bc', summary: null }),
    );
  });
});
