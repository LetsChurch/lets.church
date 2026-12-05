import { describe, expect, it } from 'vitest';

import {
  type PlaylistPickerCandidates,
  playlistPickerState,
} from './playlist-upload-picker';

const day = (d: number) => new Date(Date.UTC(2026, 11, d));

const candidates: PlaylistPickerCandidates = {
  uploads: [
    {
      id: 'a',
      title: 'Jonah - BSB Audio',
      createdAt: day(3),
      otherSeries: null,
    },
    { id: 'b', title: null, createdAt: day(2), otherSeries: null },
    { id: 'c', title: '', createdAt: day(1), otherSeries: null },
  ],
  hasMore: false,
};

const settled = { searchValue: '', debouncedSearchValue: '' };

describe('playlistPickerState', () => {
  it('lists candidates with no search term, labelling untitled uploads', () => {
    expect(playlistPickerState({ ...settled, candidates }).items).toEqual([
      { value: 'a', label: 'Jonah - BSB Audio', createdAt: day(3) },
      { value: 'b', label: 'Untitled', createdAt: day(2) },
      { value: 'c', label: 'Untitled', createdAt: day(1) },
    ]);
  });

  it('shows an upload in another series, disabled with where it is', () => {
    const { items } = playlistPickerState({
      ...settled,
      candidates: {
        uploads: [
          {
            id: 'a',
            title: 'Jonah 1',
            createdAt: day(1),
            otherSeries: { id: 's', title: 'Jonah' },
          },
        ],
        hasMore: false,
      },
    });

    expect(items).toEqual([
      {
        value: 'a',
        label: 'Jonah 1',
        createdAt: day(1),
        disabledReason: 'Already in Jonah',
      },
    ]);
  });

  it('shows loading, not stale results, while the search is debouncing', () => {
    expect(
      playlistPickerState({
        searchValue: 'Jonah',
        debouncedSearchValue: '',
        candidates,
      }),
    ).toEqual({ items: [], emptyMessage: 'Loading uploads…', moreHint: null });
  });

  it('shows loading while the request for the current term is in flight', () => {
    expect(
      playlistPickerState({
        searchValue: 'Jonah',
        debouncedSearchValue: 'Jonah',
        candidates: undefined,
      }).emptyMessage,
    ).toBe('Loading uploads…');
  });

  it('treats surrounding whitespace as the same term', () => {
    expect(
      playlistPickerState({
        searchValue: ' Jonah ',
        debouncedSearchValue: 'Jonah',
        candidates,
      }).items,
    ).toHaveLength(3);
  });

  it('leaves out uploads already in the playlist even if the server list is stale', () => {
    expect(
      playlistPickerState({
        ...settled,
        candidates,
        inPlaylist: ['a', 'c'],
      }).items.map((item) => item.value),
    ).toEqual(['b']);
  });

  it('reports a failed load instead of loading forever', () => {
    expect(
      playlistPickerState({
        searchValue: 'Jonah',
        debouncedSearchValue: 'Jonah',
        candidates: undefined,
        failed: true,
      }).emptyMessage,
    ).toBe("Couldn't load uploads");
  });

  it('keeps showing loaded results when a later refetch fails', () => {
    expect(
      playlistPickerState({ ...settled, candidates, failed: true }).items,
    ).toHaveLength(3);
  });

  it('explains an empty result for a search and with no search', () => {
    const empty = { uploads: [], hasMore: false };
    expect(
      playlistPickerState({
        searchValue: 'Ruth',
        debouncedSearchValue: 'Ruth',
        candidates: empty,
      }).emptyMessage,
    ).toBe('No uploads match your search');
    expect(
      playlistPickerState({ ...settled, candidates: empty }).emptyMessage,
    ).toBe('No uploads to add');
  });

  it('says when the list was cut off, and how to find the rest', () => {
    const more = { ...candidates, hasMore: true };
    expect(playlistPickerState({ ...settled, candidates: more }).moreHint).toBe(
      'Showing your newest uploads. Type to search for older ones.',
    );
    expect(
      playlistPickerState({
        searchValue: 'J',
        debouncedSearchValue: 'J',
        candidates: more,
      }).moreHint,
    ).toBe('More uploads match. Keep typing to narrow the list.');
    expect(playlistPickerState({ ...settled, candidates }).moreHint).toBeNull();
  });
});
