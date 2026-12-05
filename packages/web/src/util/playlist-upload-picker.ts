export type PlaylistPickerItem = {
  value: string;
  label: string;
  createdAt: Date;
  /** Set when the upload can't be added; says why. */
  disabledReason?: string;
};

export type PlaylistPickerCandidates = {
  uploads: ReadonlyArray<{
    id: string;
    title: string | null;
    createdAt: Date;
    otherSeries: { id: string; title: string } | null;
  }>;
  hasMore: boolean;
};

/**
 * What the playlist page's "add upload" picker shows. Results are only shown
 * when they answer what is typed now: while the search is debouncing or its
 * request is in flight the picker shows a loading message instead of the
 * previous term's results, so Enter can't add an upload that doesn't match.
 */
export function playlistPickerState({
  searchValue,
  debouncedSearchValue,
  candidates,
  inPlaylist = [],
  failed = false,
}: {
  searchValue: string;
  debouncedSearchValue: string;
  /** The candidates query's data for `debouncedSearchValue`; undefined while loading. */
  candidates: PlaylistPickerCandidates | undefined;
  /**
   * Ids already in the playlist. The server leaves these out too, but its
   * cached result can lag an add (while it refetches), and picking one again
   * would fail.
   */
  inPlaylist?: ReadonlyArray<string>;
  /** The candidates query errored, so `candidates` won't arrive. */
  failed?: boolean;
}): {
  items: PlaylistPickerItem[];
  emptyMessage: string;
  /** Shown under the results when the list was cut off. */
  moreHint: string | null;
} {
  const term = searchValue.trim();

  if (term !== debouncedSearchValue.trim()) {
    return { items: [], emptyMessage: 'Loading uploads…', moreHint: null };
  }

  // A failed background refetch keeps the data it already had; only report
  // failure when there is nothing to show.
  if (candidates === undefined) {
    return {
      items: [],
      emptyMessage: failed ? "Couldn't load uploads" : 'Loading uploads…',
      moreHint: null,
    };
  }

  const added = new Set(inPlaylist);

  return {
    items: candidates.uploads
      .filter((upload) => !added.has(upload.id))
      .map((upload) => ({
        value: upload.id,
        label: upload.title || 'Untitled',
        createdAt: upload.createdAt,
        // Series are exclusive: show the upload, but say where it is.
        ...(upload.otherSeries
          ? { disabledReason: `Already in ${upload.otherSeries.title}` }
          : {}),
      })),
    emptyMessage: term ? 'No uploads match your search' : 'No uploads to add',
    moreHint: candidates.hasMore
      ? term
        ? 'More uploads match. Keep typing to narrow the list.'
        : 'Showing your newest uploads. Type to search for older ones.'
      : null,
  };
}
