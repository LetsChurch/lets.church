import {
  IconAdjustmentsHorizontal,
  IconCheck,
  IconChevronDown,
  IconSparkles,
  IconX,
} from '@tabler/icons-react';
import type { ReactNode } from 'react';
import { useState } from 'react';

import { useSearchFilters } from '@/hooks/use-search-filters';
import {
  bibleBookName,
  bibleBookOrder,
  formatBibleRefShort,
  formatVerseRef,
  isSingleChapterBook,
  parseVerseRef,
} from '@/util/bible-url';
import { cn } from '@/util/cn';
import { languageName } from '@/util/transcript-translation';

import { LcTooltip } from './lc-tooltip';
import { MobileDrawer } from './mobile-drawer';

type Channel = {
  id: string;
  name: string;
  slug: string;
  avatarUrl?: string | null;
};

// A Bible-verse facet row: the OSIS token used as the filter value, a
// human-readable label ("John 3:16"), and the result count.
type Verse = {
  ref: string;
  label: string;
  count: number;
};

// A year facet row: the 4-digit year and its result count (from the
// publishedAt date_histogram). Selecting one applies that calendar-year range.
type Year = {
  year: string;
  count: number;
};

// A speaker facet row: the resolved speaker name (filter value + label) and its
// result count (from the doc-level `speakers` terms agg).
type Speaker = {
  name: string;
  count: number;
};

// A language facet row: the ISO 639-1 code (filter value), its English name
// (labeled server-side) and its result count (from the doc-level `language`
// terms agg).
type Language = {
  code: string;
  label: string;
  count: number;
};

// One verse chip within a book group: the filter token, the book-less short
// ref ("3:16") shown on the chip, the count, and chapter/verse for ordering.
type VerseChip = {
  ref: string;
  short: string;
  count: number;
  chapter: number;
  verse: number;
};

// Verses grouped under their book for display: the book header + its verse
// chips.
type VerseGroup = {
  book: string;
  bookName: string;
  verses: VerseChip[];
};

// Reshape the flat verse facet into book groups, in canonical (Genesis →
// Revelation) order; chips within a book read canonically (chapter then verse).
// Tokens that don't parse to a specific verse are dropped.
function groupVersesByBook(
  verses: ReadonlyArray<Verse>,
): ReadonlyArray<VerseGroup> {
  const byBook = new Map<string, VerseGroup>();
  for (const v of verses) {
    const meta = parseVerseRef(v.ref);
    if (!meta || meta.chapter == null || meta.verse == null) continue;
    const chip: VerseChip = {
      ref: v.ref,
      // Single-chapter books (Jude, Philemon, …) are cited by verse alone, so
      // drop the always-1 chapter: "Jude 2", not "Jude 1:2".
      short: isSingleChapterBook(meta.book)
        ? String(meta.verse)
        : formatBibleRefShort(meta),
      count: v.count,
      chapter: meta.chapter,
      verse: meta.verse,
    };
    const existing = byBook.get(meta.book);
    if (existing) {
      existing.verses.push(chip);
    } else {
      byBook.set(meta.book, {
        book: meta.book,
        bookName: bibleBookName(meta.book),
        verses: [chip],
      });
    }
  }
  const groups = Array.from(byBook.values());
  // Canonical order (Genesis → Revelation) so the panel reads like a
  // back-of-the-book scripture index rather than a relevance ranking.
  groups.sort((a, b) => bibleBookOrder(a.book) - bibleBookOrder(b.book));
  for (const group of groups) {
    group.verses.sort((a, b) => a.chapter - b.chapter || a.verse - b.verse);
  }
  return groups;
}

// Chip count above which a book's verse chips collapse to ~two rows; book count
// above which the whole panel collapses. Content under the limit renders in full
// (never clipped without a toggle), so no measurement is needed.
const COLLAPSED_VERSE_LIMIT = 12;
const COLLAPSED_BOOK_LIMIT = 6;

// Collapsed-state classes: a max height + clip + a bottom fade mask (matching
// the AI answer's "See more" collapse). Kept as full literal strings so
// Tailwind's scanner picks the arbitrary mask utilities up. Two rows for chips
// (chip ≈ 1.375rem + 0.375rem gap); a taller window for the book panel, faded
// only near its bottom edge.
const CHIP_COLLAPSE =
  'max-h-13 overflow-hidden [-webkit-mask-image:linear-gradient(to_bottom,black_50%,transparent)] [mask-image:linear-gradient(to_bottom,black_50%,transparent)]';
const BOOK_PANEL_COLLAPSE =
  'max-h-96 overflow-hidden [-webkit-mask-image:linear-gradient(to_bottom,black_80%,transparent)] [mask-image:linear-gradient(to_bottom,black_80%,transparent)]';

// Collapse content behind a "See more" toggle when `collapsible`, with a faded
// cutoff. Otherwise the children render in full. No measurement — the caller
// decides collapsibility from a count. `className` is the always-on layout;
// `collapsedClassName` adds the max-height + clip + fade while collapsed.
function ClampedRows({
  children,
  collapsible,
  className,
  collapsedClassName,
}: {
  children: ReactNode;
  collapsible: boolean;
  className: string;
  collapsedClassName: string;
}) {
  const [expanded, setExpanded] = useState(false);
  const collapsed = collapsible && !expanded;

  return (
    <>
      <div className={cn(className, collapsed && collapsedClassName)}>
        {children}
      </div>
      {collapsible ? (
        <button
          type="button"
          onClick={() => setExpanded((e) => !e)}
          className="text-muted hover:text-primary mt-1 cursor-pointer text-xs font-medium transition-colors"
        >
          {expanded ? 'See less' : 'See more'}
        </button>
      ) : null}
    </>
  );
}

type DateRange =
  | 'all-time'
  | 'today'
  | 'this-week'
  | 'this-month'
  | 'this-year';

// The parser's date recommendation: a current-period bucket (marks that bucket
// option) or an absolute range with an optional relative label (marks an
// applyable chip in the custom-range block).
export type DateSuggestion =
  | {
      kind: 'bucket';
      bucket: 'today' | 'this-week' | 'this-month' | 'this-year';
    }
  | {
      kind: 'range';
      gte: string | null;
      lte: string | null;
      label: string | null;
    };

// Human-friendly label for a date-only ("YYYY-MM-DD") bound, collapsing a
// year-boundary date to the year so "since 2020" reads as "Since 2020".
function formatBound(iso: string, edge: 'start' | 'end'): string {
  const [y, m, d] = iso.split('-').map(Number);
  if (!y || !m || !d) return iso;
  if (edge === 'start' && m === 1 && d === 1) return String(y);
  if (edge === 'end' && m === 12 && d === 31) return String(y);
  return new Date(y, m - 1, d).toLocaleDateString(undefined, {
    year: 'numeric',
    month: 'short',
    day: 'numeric',
  });
}

// Label for a recommended custom range ("Past month", "Since 2020", "2020 –
// 2022", "Through 2018"). Prefers the parser's relative label when present.
function rangeLabel(s: {
  gte: string | null;
  lte: string | null;
  label: string | null;
}): string {
  if (s.label) return s.label;
  if (s.gte && s.lte) {
    return `${formatBound(s.gte, 'start')} – ${formatBound(s.lte, 'end')}`;
  }
  if (s.gte) return `Since ${formatBound(s.gte, 'start')}`;
  // `lte` is an inclusive upper bound, so "Through" reads more accurately.
  if (s.lte) return `Through ${formatBound(s.lte, 'end')}`;
  return 'Custom range';
}

const DATE_RANGE_OPTIONS: ReadonlyArray<{ value: DateRange; label: string }> = [
  { value: 'all-time', label: 'All Time' },
  { value: 'today', label: 'Today' },
  { value: 'this-week', label: 'This Week' },
  { value: 'this-month', label: 'This Month' },
  { value: 'this-year', label: 'This Year' },
];

type Sort = 'relevance' | 'date-asc' | 'date-desc';

const SORT_OPTIONS: ReadonlyArray<{ value: Sort; label: string }> = [
  { value: 'relevance', label: 'Relevance' },
  { value: 'date-desc', label: 'Date (Newest First)' },
  { value: 'date-asc', label: 'Date (Oldest First)' },
];

type SectionProps = { title: string; children: ReactNode };

function SectionHeading({ children }: { children: ReactNode }) {
  return (
    <h3 className="px-1 text-[10px] font-bold tracking-[1px] text-gray-500 uppercase dark:text-zinc-400">
      {children}
    </h3>
  );
}

// Desktop: each section is its own bordered card (the sidebar).
function FacetBlock({ title, children }: SectionProps) {
  return (
    <div className="border-fancy-pants rounded-2xl bg-zinc-100 p-4 dark:bg-zinc-900">
      <div className="mb-2">
        <SectionHeading>{title}</SectionHeading>
      </div>
      <div className="flex flex-col items-start">{children}</div>
    </div>
  );
}

// Mobile: plain sections inside the drawer — no nested card chrome.
function FacetSection({ title, children }: SectionProps) {
  return (
    <div>
      <div className="mb-1">
        <SectionHeading>{title}</SectionHeading>
      </div>
      <div className="flex flex-col items-start">{children}</div>
    </div>
  );
}

function FacetOption({
  onClick,
  selected,
  recommended = false,
  count,
  children,
}: {
  onClick: () => void;
  selected: boolean;
  // Marks an AI-recommended option with a sparkle.
  recommended?: boolean;
  // Result count shown muted before the check (e.g. year facet). Omit to hide.
  count?: number;
  children: ReactNode;
}) {
  return (
    <button
      type="button"
      onClick={onClick}
      className="text-primary hover:bg-primary/10 flex w-full cursor-pointer items-center justify-between gap-2 rounded-lg px-1 py-[7px] text-left text-sm font-medium transition-colors"
    >
      <span className="flex min-w-0 items-center gap-1.5">
        <span className="truncate">{children}</span>
        {recommended ? (
          <IconSparkles
            size={14}
            className="shrink-0 text-indigo-500 dark:text-indigo-300"
            aria-hidden="true"
          />
        ) : null}
        {recommended ? <span className="sr-only"> (recommended)</span> : null}
      </span>
      <span className="flex shrink-0 items-center gap-2">
        {typeof count === 'number' ? (
          <span className="text-muted text-xs tabular-nums">
            {count.toLocaleString('en-US')}
          </span>
        ) : null}
        <IconCheck
          size={16}
          className={selected ? 'text-primary' : 'opacity-0'}
        />
      </span>
    </button>
  );
}

/**
 * The faceting controls for the search page. On desktop (`bordered`) each
 * section is its own card forming the right-hand sidebar; in the mobile drawer
 * (`bordered={false}`) the sections are listed plainly without nested card
 * chrome. All state lives in the URL via `useSearchFilters`, so selections
 * survive navigation and are shared with the rest of the page.
 */
export function SearchFacets({
  availableChannels = [],
  availableSpeakers = [],
  availableVerses = [],
  availableYears = [],
  availableLanguages = [],
  bordered = true,
  channelsLoading = false,
  recommendedChannelSlugs = [],
  recommendedSpeakers = [],
  recommendedDate = null,
}: {
  availableChannels?: Channel[];
  /** Speaker facet rows (name + count), most-frequent first. */
  availableSpeakers?: ReadonlyArray<Speaker>;
  /** Bible-verse facet rows (token + label + count), doc_count-ordered. */
  availableVerses?: ReadonlyArray<Verse>;
  /** Year facet rows (year + count), newest-first. */
  availableYears?: ReadonlyArray<Year>;
  /** Language facet rows (ISO 639-1 code + count), most-frequent first. */
  availableLanguages?: ReadonlyArray<Language>;
  bordered?: boolean;
  /** Show placeholder rows in the Channels/Verses sections while results load. */
  channelsLoading?: boolean;
  /** Channel slugs the parser recommends — marked with a sparkle in the list. */
  recommendedChannelSlugs?: ReadonlyArray<string>;
  /** Speaker names the parser recommends — marked with a sparkle in the list. */
  recommendedSpeakers?: ReadonlyArray<string>;
  /** Date the parser recommends — marks the matching bucket, or surfaces an
   * applyable chip in the custom-range block for an absolute/relative range. */
  recommendedDate?: DateSuggestion | null;
}) {
  const Section = bordered ? FacetBlock : FacetSection;
  const {
    filters,
    hasCustomDates,
    setSort,
    setDateRange,
    setCustomDates,
    setChannelSlugs,
    setBibleRefs,
    setBibleBooks,
    setSpeakers,
    setLanguages,
    clearFilters,
    hasActiveFilters,
  } = useSearchFilters();

  const selectedSlugs = filters.channelSlugs ?? [];
  const selectedVerses = filters.bibleRefs ?? [];
  const selectedBooks = filters.bibleBooks ?? [];
  const selectedSpeakers = filters.speakers ?? [];
  const selectedLanguages = filters.languages ?? [];
  const dateRange = filters.dateRange ?? 'all-time';
  const dateStart = filters.dateStart ?? '';
  const dateEnd = filters.dateEnd ?? '';
  const sort = filters.sort ?? 'relevance';

  // Custom range is a collapsed disclosure by default (keeps the Date facet
  // compact); it's also shown whenever a custom range is currently applied.
  const [customOpen, setCustomOpen] = useState(false);
  const showCustom = customOpen || hasCustomDates;

  const toggleChannel = (slug: string) => {
    const next = selectedSlugs.includes(slug)
      ? selectedSlugs.filter((s) => s !== slug)
      : [...selectedSlugs, slug];
    setChannelSlugs(next.length > 0 ? next : undefined);
  };

  const toggleVerse = (ref: string) => {
    const next = selectedVerses.includes(ref)
      ? selectedVerses.filter((r) => r !== ref)
      : [...selectedVerses, ref];
    setBibleRefs(next.length > 0 ? next : undefined);
  };

  const toggleBook = (book: string) => {
    const next = selectedBooks.includes(book)
      ? selectedBooks.filter((b) => b !== book)
      : [...selectedBooks, book];
    setBibleBooks(next.length > 0 ? next : undefined);
  };

  const toggleSpeaker = (name: string) => {
    const next = selectedSpeakers.includes(name)
      ? selectedSpeakers.filter((s) => s !== name)
      : [...selectedSpeakers, name];
    setSpeakers(next.length > 0 ? next : undefined);
  };

  const toggleLanguage = (code: string) => {
    const next = selectedLanguages.includes(code)
      ? selectedLanguages.filter((l) => l !== code)
      : [...selectedLanguages, code];
    setLanguages(next.length > 0 ? next : undefined);
  };

  // Keep selected channels visible even if they drop out of the faceted set
  // (e.g. a pre-filled channel whose scoped results don't surface it back).
  const channels = [...availableChannels].sort((a, b) =>
    a.name.localeCompare(b.name),
  );

  // Speakers come pre-ordered by count. Keep any selected speaker visible even
  // if a combined filter pushed it out of the faceted set (count 0).
  const speakerNames = new Set(availableSpeakers.map((s) => s.name));
  const speakers: ReadonlyArray<Speaker> = [
    ...availableSpeakers,
    ...selectedSpeakers
      .filter((name) => !speakerNames.has(name))
      .map((name) => ({ name, count: 0 })),
  ];

  // Languages come pre-ordered by count. A single language isn't a choice, so
  // the section shows only when the results span two or more — unless one is
  // selected, which stays visible (count 0 if it dropped out) to be toggled off.
  const languageCodes = new Set(availableLanguages.map((l) => l.code));
  const languages: ReadonlyArray<Language> = [
    ...availableLanguages,
    ...selectedLanguages
      .filter((code) => !languageCodes.has(code))
      .map((code) => ({ code, label: languageName(code), count: 0 })),
  ];
  const showLanguages =
    availableLanguages.length >= 2 || selectedLanguages.length > 0;

  // Verses come pre-ordered by count (most-cited first). Keep any selected
  // verse visible even if a combined filter pushed it out of the faceted set,
  // appending it with a 0 count so it can still be toggled off.
  const verseRefs = new Set(availableVerses.map((v) => v.ref));
  const verses: ReadonlyArray<Verse> = [
    ...availableVerses,
    ...selectedVerses
      .filter((ref) => !verseRefs.has(ref))
      .map((ref) => ({ ref, label: formatVerseRef(ref), count: 0 })),
  ];
  const verseGroups = groupVersesByBook(verses);

  const recommendedSlugs = new Set(recommendedChannelSlugs);
  const recommendedSpeakerNames = new Set(recommendedSpeakers);
  const recommendedBucket =
    recommendedDate?.kind === 'bucket' ? recommendedDate.bucket : null;
  const recommendedRange =
    recommendedDate?.kind === 'range' ? recommendedDate : null;

  return (
    <div className={bordered ? 'space-y-4' : 'space-y-6'}>
      <Section title="Sort">
        {SORT_OPTIONS.map((option) => (
          <FacetOption
            key={option.value}
            onClick={() => setSort(option.value)}
            selected={sort === option.value}
          >
            {option.label}
          </FacetOption>
        ))}
      </Section>

      {channels.length > 0 ? (
        <Section title="Channels">
          <div className="max-h-72 w-full overflow-y-auto">
            {channels.map((channel) => (
              <FacetOption
                key={channel.slug}
                onClick={() => toggleChannel(channel.slug)}
                selected={selectedSlugs.includes(channel.slug)}
                recommended={recommendedSlugs.has(channel.slug)}
              >
                {channel.name}
              </FacetOption>
            ))}
          </div>
        </Section>
      ) : channelsLoading ? (
        <Section title="Channels">
          <div className="w-full space-y-2 py-1">
            {[0, 1, 2, 3, 4].map((i) => (
              <div
                key={i}
                className="h-5 animate-pulse rounded bg-zinc-200 dark:bg-zinc-800"
                style={{ width: `${85 - i * 8}%` }}
              />
            ))}
          </div>
        </Section>
      ) : null}

      {speakers.length > 0 ? (
        <Section title="Speakers">
          <div className="max-h-72 w-full overflow-y-auto">
            {speakers.map((speaker) => (
              <FacetOption
                key={speaker.name}
                onClick={() => toggleSpeaker(speaker.name)}
                selected={selectedSpeakers.includes(speaker.name)}
                recommended={recommendedSpeakerNames.has(speaker.name)}
                count={speaker.count}
              >
                {speaker.name}
              </FacetOption>
            ))}
          </div>
        </Section>
      ) : null}

      {verseGroups.length > 0 ? (
        <Section title="Bible Verses">
          {/* One tooltip provider around the whole panel so every chip's
              full-reference tooltip shares the same hover delay grouping. */}
          <LcTooltip.Provider>
            {/* Collapse the whole panel behind a faded "See more" once it spans
                many books, rather than giving it its own scrollbar. */}
            <ClampedRows
              collapsible={verseGroups.length > COLLAPSED_BOOK_LIMIT}
              className="w-full space-y-3"
              collapsedClassName={BOOK_PANEL_COLLAPSE}
            >
              {verseGroups.map((group) => {
                const bookSelected = selectedBooks.includes(group.book);
                return (
                  <div key={group.book}>
                    {/* Clickable book header — filters to the whole book. */}
                    <button
                      type="button"
                      onClick={() => toggleBook(group.book)}
                      aria-pressed={bookSelected}
                      className={cn(
                        'flex w-full cursor-pointer items-center justify-between gap-2 rounded-lg px-1 py-0.5 text-left font-medium text-sm transition-colors hover:bg-primary/10',
                        bookSelected ? 'text-brand' : 'text-primary',
                      )}
                    >
                      <span className="truncate">{group.bookName}</span>
                      <IconCheck
                        size={14}
                        className={
                          bookSelected
                            ? 'text-brand shrink-0'
                            : 'shrink-0 opacity-0'
                        }
                      />
                    </button>
                    <div className="mt-1 pl-3">
                      <ClampedRows
                        collapsible={
                          group.verses.length > COLLAPSED_VERSE_LIMIT
                        }
                        className="flex flex-wrap gap-1.5"
                        collapsedClassName={CHIP_COLLAPSE}
                      >
                        {group.verses.map((verse) => {
                          const isSelected = selectedVerses.includes(verse.ref);
                          // Full reference, honoring single-chapter books via the
                          // chip's `short` ("Jude 2", "John 3:16"), plus the count.
                          const fullRef = `${group.bookName} ${verse.short}`;
                          const tip = `${fullRef} · ${verse.count.toLocaleString('en-US')} ${
                            verse.count === 1 ? 'result' : 'results'
                          }`;
                          return (
                            <LcTooltip
                              key={verse.ref}
                              content={tip}
                              render={
                                <button
                                  type="button"
                                  onClick={() => toggleVerse(verse.ref)}
                                  aria-pressed={isSelected}
                                  aria-label={fullRef}
                                  title={tip}
                                  className={cn(
                                    'cursor-pointer rounded-full border px-2 py-0.5 font-medium text-xs tabular-nums transition-colors',
                                    isSelected
                                      ? 'border-brand bg-brand/10 text-brand dark:border-white dark:bg-white/10 dark:text-white'
                                      : 'border-gray-950/15 text-primary hover:bg-primary/10 dark:border-white/15',
                                  )}
                                />
                              }
                            >
                              {verse.short}
                            </LcTooltip>
                          );
                        })}
                      </ClampedRows>
                    </div>
                  </div>
                );
              })}
            </ClampedRows>
          </LcTooltip.Provider>
        </Section>
      ) : channelsLoading ? (
        <Section title="Bible Verses">
          <div className="w-full space-y-2 py-1">
            {[0, 1, 2].map((i) => (
              <div
                key={i}
                className="h-5 animate-pulse rounded bg-zinc-200 dark:bg-zinc-800"
                style={{ width: `${70 - i * 12}%` }}
              />
            ))}
          </div>
        </Section>
      ) : null}

      {showLanguages ? (
        <Section title="Language">
          <div className="max-h-72 w-full overflow-y-auto">
            {languages.map((language) => (
              <FacetOption
                key={language.code}
                onClick={() => toggleLanguage(language.code)}
                selected={selectedLanguages.includes(language.code)}
                count={language.count}
              >
                {language.label}
              </FacetOption>
            ))}
          </div>
        </Section>
      ) : null}

      <Section title="Date">
        {DATE_RANGE_OPTIONS.map((option) => (
          <FacetOption
            key={option.value}
            onClick={() => {
              setDateRange(option.value);
              setCustomOpen(false);
            }}
            selected={!hasCustomDates && dateRange === option.value}
            recommended={option.value === recommendedBucket}
          >
            {option.label}
          </FacetOption>
        ))}

        {/* Recommended custom range, presented as another date option (with the
            sparkle suffix) so it sits cleanly in the list. Applying it sets the
            custom range — which then surfaces in "Choose dates". */}
        {recommendedRange ? (
          <FacetOption
            onClick={() =>
              setCustomDates(
                recommendedRange.gte ?? undefined,
                recommendedRange.lte ?? undefined,
              )
            }
            selected={false}
            recommended
          >
            {rangeLabel(recommendedRange)}
          </FacetOption>
        ) : null}

        {/* Custom range disclosure: collapsed until opened (or a range is
            active). When set, the trigger shows the applied range + a dot. */}
        <button
          type="button"
          onClick={() => setCustomOpen((o) => !o)}
          aria-expanded={showCustom}
          className="text-primary hover:bg-primary/10 flex w-full cursor-pointer items-center justify-between gap-2 rounded-lg px-1 py-[7px] text-left text-sm font-medium transition-colors"
        >
          <span className="min-w-0 truncate">
            {hasCustomDates
              ? rangeLabel({
                  gte: dateStart || null,
                  lte: dateEnd || null,
                  label: null,
                })
              : 'Choose dates'}
          </span>
          <span className="flex shrink-0 items-center gap-1.5">
            {hasCustomDates ? (
              <span
                className="bg-brand size-1.5 rounded-full"
                aria-hidden="true"
              />
            ) : null}
            <IconChevronDown
              size={16}
              className={cn(
                'shrink-0 text-muted transition-transform',
                showCustom && 'rotate-180',
              )}
            />
          </span>
        </button>

        {showCustom ? (
          <div className="mt-1 w-full space-y-2 px-1">
            <div className="grid grid-cols-2 gap-2">
              <label className="text-muted flex flex-col gap-1 text-xs font-medium">
                From
                <input
                  type="date"
                  value={dateStart}
                  max={dateEnd || undefined}
                  onChange={(e) =>
                    setCustomDates(
                      e.target.value || undefined,
                      dateEnd || undefined,
                    )
                  }
                  className="text-primary h-8 rounded-lg border border-gray-950/10 bg-gray-950/5 px-2 text-sm outline-none dark:border-white/10 dark:bg-white/5 dark:[color-scheme:dark]"
                />
              </label>
              <label className="text-muted flex flex-col gap-1 text-xs font-medium">
                To
                <input
                  type="date"
                  value={dateEnd}
                  min={dateStart || undefined}
                  onChange={(e) =>
                    setCustomDates(
                      dateStart || undefined,
                      e.target.value || undefined,
                    )
                  }
                  className="text-primary h-8 rounded-lg border border-gray-950/10 bg-gray-950/5 px-2 text-sm outline-none dark:border-white/10 dark:bg-white/5 dark:[color-scheme:dark]"
                />
              </label>
            </div>
            {hasCustomDates ? (
              <button
                type="button"
                onClick={() => {
                  setCustomDates(undefined, undefined);
                  setCustomOpen(false);
                }}
                className="cursor-pointer text-xs font-medium text-red-500 transition-colors hover:text-red-400"
              >
                Clear dates
              </button>
            ) : null}
          </div>
        ) : null}

        {/* Per-year options with real counts (publishedAt histogram) — their own
            section below the divider, beneath the relative presets + manual
            range. Selecting one applies that calendar-year range; selecting it
            again clears it. */}
        {availableYears.length > 0 ? (
          <div className="mt-2 w-full border-t border-gray-950/10 pt-2 dark:border-white/10">
            <div className="max-h-44 w-full overflow-y-auto">
              {availableYears.map((y) => {
                const yearStart = `${y.year}-01-01`;
                const yearEnd = `${y.year}-12-31`;
                const yearSelected =
                  hasCustomDates &&
                  dateStart === yearStart &&
                  dateEnd === yearEnd;
                return (
                  <FacetOption
                    key={y.year}
                    onClick={() => {
                      setCustomDates(
                        yearSelected ? undefined : yearStart,
                        yearSelected ? undefined : yearEnd,
                      );
                      setCustomOpen(false);
                    }}
                    selected={yearSelected}
                    count={y.count}
                  >
                    {y.year}
                  </FacetOption>
                );
              })}
            </div>
          </div>
        ) : null}
      </Section>

      {hasActiveFilters ? (
        <button
          type="button"
          onClick={clearFilters}
          className="w-full cursor-pointer px-1 py-2 text-left text-sm font-medium text-red-500 transition-colors hover:text-red-400"
        >
          Clear all filters
        </button>
      ) : null}
    </div>
  );
}

/**
 * Mobile entry point for the facets: a "Filters" button that opens a bottom
 * drawer holding the same blocks as the desktop sidebar. AI recommendations are
 * marked inline in the facet list (sparkles); the button shows a badge with how
 * many are on offer so they're discoverable without opening the drawer.
 */
export function MobileFacets({
  availableChannels = [],
  availableSpeakers = [],
  availableVerses = [],
  availableYears = [],
  availableLanguages = [],
  channelsLoading = false,
  recommendedChannelSlugs = [],
  recommendedSpeakers = [],
  recommendedDate = null,
}: {
  availableChannels?: Channel[];
  availableSpeakers?: ReadonlyArray<Speaker>;
  availableVerses?: ReadonlyArray<Verse>;
  availableYears?: ReadonlyArray<Year>;
  availableLanguages?: ReadonlyArray<Language>;
  channelsLoading?: boolean;
  recommendedChannelSlugs?: ReadonlyArray<string>;
  recommendedSpeakers?: ReadonlyArray<string>;
  recommendedDate?: DateSuggestion | null;
}) {
  const [open, setOpen] = useState(false);
  const { hasActiveFilters } = useSearchFilters();

  const suggestionCount =
    recommendedChannelSlugs.length +
    recommendedSpeakers.length +
    (recommendedDate ? 1 : 0);

  return (
    <>
      <button
        type="button"
        onClick={() => setOpen(true)}
        className={cn(
          'flex items-center gap-2 rounded-full border px-4 py-2 font-medium text-sm transition-colors',
          hasActiveFilters
            ? 'border-brand/40 bg-brand/10 text-brand'
            : 'border-gray-950/15 text-primary hover:bg-primary/10 dark:border-white/15',
        )}
      >
        <IconAdjustmentsHorizontal size={18} />
        Filters
        {suggestionCount > 0 ? (
          <span className="inline-flex items-center gap-0.5 rounded-full bg-indigo-500/15 py-0.5 pr-1.5 pl-1 text-[11px] font-semibold text-indigo-600 dark:text-indigo-300">
            <IconSparkles size={11} aria-hidden="true" />
            <span aria-hidden="true">{suggestionCount}</span>
            <span className="sr-only">
              {suggestionCount} suggested{' '}
              {suggestionCount === 1 ? 'filter' : 'filters'}
            </span>
          </span>
        ) : null}
      </button>

      <MobileDrawer.Root open={open} onOpenChange={setOpen}>
        <MobileDrawer.Portal>
          <MobileDrawer.Content>
            {/* Fixed, non-scrolling header — matches the transcript/playlist
                drawers, so the whole top is a draggable (swipe-to-dismiss)
                surface, not just the grab handle. */}
            <div className="flex h-10 items-center gap-2 border-b border-solid border-zinc-200 px-5 dark:border-zinc-800">
              <MobileDrawer.Title className="text-primary grow text-base font-bold">
                Filters
              </MobileDrawer.Title>
              <MobileDrawer.Close
                className="flex size-7 items-center justify-center rounded-lg hover:bg-white/10"
                aria-label="Close filters"
              >
                <IconX size={16} className="text-primary/80" />
              </MobileDrawer.Close>
            </div>

            {/* Scroll lives on a nested element (outer overflow-hidden) like the
                other drawers, so Base UI's swipe-to-dismiss reads the body's
                scroll position and drags the sheet when scrolled to the top. */}
            <div className="fade-bottom flex-1 overflow-hidden">
              <div className="h-full overflow-y-auto p-4 pb-8">
                <SearchFacets
                  availableChannels={availableChannels}
                  availableSpeakers={availableSpeakers}
                  availableVerses={availableVerses}
                  availableYears={availableYears}
                  availableLanguages={availableLanguages}
                  bordered={false}
                  channelsLoading={channelsLoading}
                  recommendedChannelSlugs={recommendedChannelSlugs}
                  recommendedSpeakers={recommendedSpeakers}
                  recommendedDate={recommendedDate}
                />
              </div>
            </div>
          </MobileDrawer.Content>
        </MobileDrawer.Portal>
      </MobileDrawer.Root>
    </>
  );
}
