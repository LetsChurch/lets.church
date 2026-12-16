import { AlertDialog } from '@base-ui/react/alert-dialog';
import { UploadViewSource } from '@letschurch/db/types';
import { STUDY_GUIDE_MIN_SECONDS } from '@letschurch/temporal/util/study-guide';
import { useStore } from '@nanostores/react';
import {
  IconListNumbers,
  IconMessageCircle2,
  IconPlayerPlayFilled,
  IconSearch,
  IconX,
} from '@tabler/icons-react';
import {
  useMutation,
  useQuery,
  useQueryClient,
  useSuspenseQuery,
} from '@tanstack/react-query';
import {
  createFileRoute,
  Link,
  notFound,
  redirect,
  useLocation,
} from '@tanstack/react-router';
import { formatDistanceToNow } from 'date-fns';
import { useEffect, useMemo, useRef, useState, useTransition } from 'react';
import { z } from 'zod';

import { AutoplayCountdown } from '@/components/autoplay-countdown';
import { CommentsSection } from '@/components/comments-section';
import LcButton from '@/components/lc-button';
import { LcModal, ModalHeader } from '@/components/lc-modal';
import MainLayout from '@/components/main-layout';
import { MediaAskAnswer } from '@/components/media-ask-answer';
import { MediaCarousel } from '@/components/media-carousel';
import { MediaHeader } from '@/components/media-header';
import { MediaInfoTabs } from '@/components/media-info-tabs';
import { MediaSidebarTabs } from '@/components/media-sidebar-tabs';
import { MobileDrawer } from '@/components/mobile-drawer';
import { PlayerSlot } from '@/components/persistent-player';
import { DOCKED_AUDIO_PLAYER_HEIGHT } from '@/components/player';
import {
  type PlaylistPage,
  PlaylistSidebar,
} from '@/components/playlist-sidebar';
import { pageUrl } from '@/components/share-dialog';
import { TranscriptLanguageToggle } from '@/components/transcript-language-toggle';
import {
  type TranscriptParagraph,
  TranscriptNoMatches,
  TranscriptParagraphs,
} from '@/components/transcript-paragraphs';
import { WindowSplitter } from '@/components/window-splitter';
import { useAutoplay } from '@/hooks/use-autoplay';
import { useDockedPlayer } from '@/hooks/use-docked-player';
import { useIsLoggedIn } from '@/hooks/use-is-logged-in';
import { IncomingIdSchema, idTranslator } from '@/schemas/common';
import { useBrowserSize } from '@/stores/browser-size';
import { $nowPlaying, type NowPlayingMedia } from '@/stores/now-playing';
import { $currentTime, $setPlayAt } from '@/stores/player';
import { offerPush } from '@/stores/push-prompt';
import { requestShareSeries } from '@/stores/share';
import {
  $isSearchActive,
  $searchQuery,
  $searchResults,
  performSearch,
  resetSearch,
} from '@/stores/transcript-search';
import {
  DEFAULT_TRANSCRIPT_WIDTH,
  getInitialTranscriptWidth,
  setTranscriptWidth as saveTranscriptWidth,
} from '@/stores/transcript-width';
import { trpcClient, useTRPC } from '@/trpc/react';
import { formatTime } from '@/util/format';
import { buildKeywordIndex } from '@/util/keyword-index';
import { mediaPagePath } from '@/util/media-path';
import { oEmbedDiscoveryHref } from '@/util/oembed';
import { buildScriptureIndex } from '@/util/scripture-index';
import { languageName } from '@/util/transcript-translation';
import { useVideoLayout } from '@/util/use-video-layout';

function toCarouselItem(item: {
  id: string;
  title: string | null;
  thumbnailUrl: string | null;
  channelName: string;
  channelAvatarUrl: string | null;
  lengthSeconds: number | null;
  publishedAt: string | Date;
}) {
  return {
    id: item.id,
    title: item.title,
    thumbnailUrl: item.thumbnailUrl,
    channelName: item.channelName,
    channelAvatarUrl: item.channelAvatarUrl,
    duration: item.lengthSeconds
      ? formatTime(item.lengthSeconds * 1000)
      : undefined,
    timestamp: item.publishedAt
      ? formatDistanceToNow(new Date(item.publishedAt), { addSuffix: true })
      : undefined,
  };
}

// Docked player height cap, as a fraction of the viewport height, so the
// transcript/playlist below it keeps most of the sidebar.
const MAX_DOCKED_PLAYER_VIEWPORT_FRACTION = 0.4;

export const Route = createFileRoute('/_main/media/$mediaId')({
  component: RouteComponent,
  notFoundComponent: MediaNotFound,
  params: {
    parse: (params) => ({
      mediaId: IncomingIdSchema.parse(params.mediaId),
    }),
    stringify: (params) => ({
      mediaId: params.mediaId,
    }),
  },
  validateSearch: z.object({
    list: z.string().optional(),
  }),
  beforeLoad: ({ params, location, search }) => {
    // Both the full UUID and the short (base58) id resolve here, but the short
    // id is canonical. If the URL used the full UUID, 301 to the short form so
    // the same media isn't served under two URLs. `params.mediaId` is already
    // normalized to a full lowercase UUID by the parser above; we inspect the
    // raw path segment to know which form the visitor actually used.
    const lastSegment =
      location.pathname.split('/').filter(Boolean).pop() ?? '';
    // decodeURIComponent throws on malformed input (e.g. `/media/%E`); fall back
    // to the raw segment so a bad URL 404s rather than erroring the loader.
    let rawId: string;
    try {
      rawId = decodeURIComponent(lastSegment);
    } catch {
      rawId = lastSegment;
    }
    if (z.uuid().safeParse(rawId).success) {
      throw redirect({
        to: '/media/$mediaId',
        params: { mediaId: idTranslator.fromUUID(params.mediaId) },
        search,
        replace: true,
        statusCode: 301,
      });
    }
  },
  loader: async ({ context: { queryClient, trpc }, params }) => {
    // The paragraphs/rating/comments ensureQueryData calls run for
    // their cache-priming side effect (the component reads them via
    // useSuspenseQuery); only media is used here directly. View recording is
    // deliberately NOT done here — loaders also run on preload/revalidation,
    // which would count views the user never actually saw. It happens in a
    // mount effect in the component instead.
    const [media] = await Promise.all([
      queryClient.ensureQueryData(
        trpc.media.getMediaById.queryOptions({
          mediaId: params.mediaId,
        }),
      ),
      queryClient.ensureQueryData(
        trpc.media.getTranscriptParagraphs.queryOptions({
          mediaId: params.mediaId,
        }),
      ),
      queryClient.ensureQueryData(
        trpc.media.getMediaRating.queryOptions({
          mediaId: params.mediaId,
        }),
      ),
      queryClient.ensureQueryData(
        trpc.media.getComments.queryOptions({
          mediaId: params.mediaId,
        }),
      ),
    ]);

    // getMediaById returns null for missing/private/unapproved media; render
    // the route's notFoundComponent instead of crashing on the destructure.
    if (!media) {
      throw notFound();
    }

    if (media.series?.id) {
      await queryClient.prefetchQuery(
        trpc.list.getListContext.queryOptions({
          listId: media.series.id,
          currentMediaId: params.mediaId,
        }),
      );
    }

    // Exclude the probe field from media to avoid serialization issues
    const { probe: _probe, ...mediaWithoutProbe } = media;

    // Only `media` is read off loaderData (consumed by head() for SEO meta,
    // where hooks can't run). paragraphs/rating/comments are read
    // in the component via useSuspenseQuery — the ensureQueryData calls above
    // already primed them into the cache, so returning them here too would
    // just bloat the serialized SSR payload.
    return {
      media: mediaWithoutProbe,
    };
  },
  head: ({ loaderData }) => {
    const media = loaderData?.media;

    if (!media) {
      return {};
    }

    const title = media.title
      ? `${media.title} - Let's Church`
      : "Let's Church";
    const description =
      media.description ||
      `Watch ${media.title || 'this video'} on Let's Church`;

    // TODO: centralize the public url logic
    // `media.id` is already the canonical short (base58) id — getMediaById runs
    // it through OutgoingIdSchema — so it's emitted directly here. Do NOT wrap it
    // in idTranslator.fromUUID(): that expects a full UUID and throws on a short
    // id, which crashes head() and blanks the page during client hydration.
    const url =
      typeof window !== 'undefined'
        ? window.location.href
        : `https://lets.church/media/${media.id}`;
    const imageUrl = media.ogImageUrl;

    return {
      meta: [
        // Basic meta tags
        {
          title,
        },
        {
          name: 'description',
          content: description,
        },
        // OpenGraph tags
        {
          property: 'og:url',
          content: url,
        },
        {
          property: 'og:type',
          content: 'video.other',
        },
        {
          property: 'og:title',
          content: title,
        },
        {
          property: 'og:description',
          content: description,
        },
        ...(imageUrl
          ? [
              {
                property: 'og:image',
                content: imageUrl,
              },
            ]
          : []),
        {
          property: 'og:site_name',
          content: "Let's Church",
        },
        // Twitter Card tags
        {
          name: 'twitter:card',
          content: 'summary_large_image',
        },
        {
          property: 'twitter:domain',
          content: 'lets.church',
        },
        {
          property: 'twitter:url',
          content: url,
        },
        {
          name: 'twitter:title',
          content: title,
        },
        {
          name: 'twitter:description',
          content: description,
        },
        ...(imageUrl
          ? [
              {
                name: 'twitter:image',
                content: imageUrl,
              },
            ]
          : []),
        // Additional video metadata
        ...(media.lengthSeconds
          ? [
              {
                property: 'video:duration',
                content: media.lengthSeconds.toString(),
              },
            ]
          : []),
        ...(media.publishedAt
          ? [
              {
                property: 'article:published_time',
                content: new Date(media.publishedAt).toISOString(),
              },
            ]
          : []),
      ],
      links: [
        {
          rel: 'canonical',
          href: `https://lets.church/media/${media.id}`,
        },
        // oEmbed discovery (see routes/oembed.ts). Only where /oembed would
        // answer: public/unlisted and playable. Consumers cache a failed
        // lookup, so advertising it for a still-processing upload would leave
        // the link unembeddable after it finishes.
        ...(media.visibility !== 'PRIVATE' &&
        (media.mediaSource || media.audioSource)
          ? [
              {
                rel: 'alternate',
                type: 'application/json+oembed',
                href: oEmbedDiscoveryHref(
                  'https://lets.church',
                  `https://lets.church/media/${media.id}`,
                ),
                title,
              },
            ]
          : []),
      ],
    };
  },
});

function MobileTranscriptDrawerContent({
  paragraphs,
  isTranscriptProcessing,
  linkPath,
  languageToggle,
}: {
  paragraphs: Array<TranscriptParagraph>;
  isTranscriptProcessing: boolean;
  linkPath: string;
  languageToggle?: React.ReactNode;
}) {
  const isSearchActive = useStore($isSearchActive);
  const searchQuery = useStore($searchQuery);
  const searchResults = useStore($searchResults);

  // Search results re-render through TranscriptParagraphs so annotations
  // stay visible. See media-sidebar-tabs.tsx for context.
  const matchedParagraphs = useMemo(() => {
    const matchedIds = new Set(searchResults);
    return paragraphs.filter((_, i) => matchedIds.has(i));
  }, [paragraphs, searchResults]);

  const handleSearchClick = () => {
    $isSearchActive.set(true);
  };

  const handleCloseSearch = () => {
    resetSearch();
  };

  const handleSearchChange = (e: React.ChangeEvent<HTMLInputElement>) => {
    const query = e.target.value;
    $searchQuery.set(query);
    void performSearch(query, paragraphs);
  };

  const hasQuery = searchQuery.trim().length > 0;

  return (
    <>
      <div className="flex h-10 items-center gap-2 border-b border-solid border-zinc-200 px-5 dark:border-zinc-800">
        {isSearchActive ? (
          <>
            <div className="relative flex-1">
              <input
                type="text"
                value={searchQuery}
                onChange={handleSearchChange}
                placeholder="Search transcript..."
                className="text-primary w-full rounded-md border border-gray-600 bg-transparent px-3 py-1.5 pr-8 text-sm focus:border-blue-500 focus:ring-1 focus:ring-blue-500 focus:outline-none"
                // oxlint-disable-next-line jsx-a11y/no-autofocus -- this is rendered by user interaction
                autoFocus
              />
              {hasQuery ? (
                <div className="absolute top-1/2 right-2 -translate-y-1/2 text-xs text-gray-400">
                  {searchResults.length}
                </div>
              ) : null}
            </div>
            <button
              type="button"
              onClick={handleCloseSearch}
              className="flex size-7 items-center justify-center rounded-lg hover:bg-white/10"
              aria-label="Close search"
            >
              <IconX size={16} className="text-primary/80" />
            </button>
          </>
        ) : (
          <>
            <div className="flex grow items-baseline gap-2 pb-0.5">
              <MobileDrawer.Title className="text-primary text-base font-bold">
                Transcript
              </MobileDrawer.Title>
            </div>
            {languageToggle}
            <button
              type="button"
              className="flex size-7 items-center justify-center rounded-lg hover:bg-white/10"
              onClick={handleSearchClick}
            >
              <IconSearch size={16} className="text-primary/80" />
            </button>
          </>
        )}
      </div>

      <div className="fade-bottom flex min-h-0 flex-1 flex-col overflow-hidden">
        {isSearchActive && hasQuery ? (
          matchedParagraphs.length > 0 ? (
            <TranscriptParagraphs
              paragraphs={matchedParagraphs}
              isTranscriptProcessing={isTranscriptProcessing}
              linkPath={linkPath}
              highlightQuery={searchQuery}
            />
          ) : (
            <TranscriptNoMatches />
          )
        ) : (
          <TranscriptParagraphs
            paragraphs={paragraphs}
            isTranscriptProcessing={isTranscriptProcessing}
            linkPath={linkPath}
          />
        )}
      </div>
    </>
  );
}

function MobilePlaylistDrawerContent({
  listId,
  listType,
  listTitle,
  initialPage,
  currentMediaId,
  currentPosition,
  total,
  onShare,
}: {
  listId: string;
  listType: 'playlist' | 'series';
  listTitle?: string;
  initialPage: PlaylistPage;
  currentMediaId: string;
  currentPosition: number | null;
  total: number;
  onShare?: () => void;
}) {
  return (
    <>
      <div className="flex h-10 items-center gap-2 border-b border-solid border-zinc-200 px-5 dark:border-zinc-800">
        <div className="flex grow items-baseline gap-2 pb-0.5">
          <MobileDrawer.Title className="text-primary text-base font-bold">
            {listTitle ?? (listType === 'playlist' ? 'Playlist' : 'Series')}
          </MobileDrawer.Title>
          <span className="text-secondary text-xs">
            {currentPosition ?? '?'} / {total}
          </span>
        </div>
        <MobileDrawer.Close className="flex size-7 items-center justify-center rounded-lg hover:bg-white/10">
          <IconListNumbers size={16} className="text-primary/80" />
        </MobileDrawer.Close>
      </div>

      <div className="fade-bottom flex min-h-0 flex-1 flex-col overflow-hidden">
        <PlaylistSidebar
          key={`${listId}-${currentMediaId}`}
          listId={listId}
          listType={listType}
          listTitle={listTitle}
          initialPage={initialPage}
          currentMediaId={currentMediaId}
          currentPosition={currentPosition}
          total={total}
          onShare={onShare}
        />
      </div>
    </>
  );
}

function MediaNotFound() {
  return (
    <MainLayout>
      <div className="mx-auto mt-32 max-w-5xl px-6 text-center">
        <h1 className="text-4xl font-bold tracking-tight text-zinc-900 dark:text-white">
          Media not found
        </h1>
        <p className="mx-auto mt-4 max-w-md text-lg leading-relaxed text-zinc-600 dark:text-zinc-400">
          The media you're looking for doesn't exist, is private, or may have
          been removed.
        </p>
        <Link
          to="/"
          className="mt-8 inline-block rounded-lg bg-indigo-600 px-6 py-3 font-medium text-white transition-all hover:bg-indigo-700 dark:bg-indigo-500 dark:hover:bg-indigo-600"
        >
          Back to home
        </Link>
      </div>
    </MainLayout>
  );
}

function RouteComponent() {
  const params = Route.useParams();
  const location = useLocation();
  const searchParams = Route.useSearch();
  const trpc = useTRPC();
  const queryClient = useQueryClient();
  const isLoggedIn = useIsLoggedIn();
  const { data: participationStatus } = useQuery({
    ...trpc.account.getParticipationStatus.queryOptions(),
    enabled: isLoggedIn,
  });
  const canParticipate = participationStatus?.accepted ?? false;
  const requireParticipationAgreements = () => {
    window.location.assign(
      `/dashboard/account/participation?redirect=${encodeURIComponent(location.href)}`,
    );
  };
  const [transcriptDialogOpen, setTranscriptDialogOpen] = useState(false);
  const [playlistDialogOpen, setPlaylistDialogOpen] = useState(false);
  const [commentsDialogOpen, setCommentsDialogOpen] = useState(false);
  const [loginDialogOpen, setLoginDialogOpen] = useState(false);
  const [loginDialogAction, setLoginDialogAction] = useState<
    'rate' | 'save' | 'follow' | 'comment'
  >('rate');
  const [unfollowConfirmOpen, setUnfollowConfirmOpen] = useState(false);

  const [initialTimestamp, setInitialTimestamp] = useState<number | undefined>(
    undefined,
  );
  const [transcriptWidth, setTranscriptWidth] = useState(
    getInitialTranscriptWidth(),
  );

  // While awaiting media, poll for about half an hour, then stop: a transcode
  // that failed or never ran would otherwise be polled for as long as the tab
  // stays open. The notice then says to check back later.
  const [pollGaveUpFor, setPollGaveUpFor] = useState<string | null>(null);
  const mediaPollGaveUp = pollGaveUpFor === params.mediaId;
  const { data: mediaData } = useSuspenseQuery({
    ...trpc.media.getMediaById.queryOptions({
      mediaId: params.mediaId,
    }),
    refetchInterval: (query) => {
      const data = query.state.data;
      if (!data) return false;
      // Still transcoding: check so the player can be offered soon after;
      // often for an editor previewing it, less often for everyone else.
      if (!data.mediaSource && !data.audioSource) {
        if (data.transcodingFinishedAt || mediaPollGaveUp) return false;
        return data.canEdit ? 15000 : 60000;
      }
      return !data.transcribingFinishedAt ? 60000 : false;
    },
  });

  // getMediaById returns null for missing/inaccessible media, but the loader
  // throws notFound() in that case, so by the time this component renders the
  // media is guaranteed to be present.
  const media = mediaData as NonNullable<typeof mediaData>;

  const hasNoMedia = !media.mediaSource && !media.audioSource;
  // Transcoded, yet nothing to play: it never will be.
  const isUnplayable = hasNoMedia && Boolean(media.transcodingFinishedAt);
  const isAwaitingMedia = hasNoMedia && !isUnplayable;
  // Uploaded but not transcoded yet: the page can be previewed without a
  // player. Once the media is ready, the page offers a Play button rather
  // than mounting the player on its own, so it never starts playing by itself.
  // Only media the page was opened without is held: one that loses its
  // sources on a later refetch (a live broadcast handing over to its
  // recording) keeps its player.
  const [openedMediaId, setOpenedMediaId] = useState(params.mediaId);
  const [heldMediaId, setHeldMediaId] = useState<string | null>(
    hasNoMedia ? params.mediaId : null,
  );
  if (openedMediaId !== params.mediaId) {
    setOpenedMediaId(params.mediaId);
    setHeldMediaId(hasNoMedia ? params.mediaId : null);
    // Coming back to a media starts its checks afresh, and a start time
    // picked on the last one doesn't carry over.
    setPollGaveUpFor(null);
    setInitialTimestamp(undefined);
  }
  const isMediaHeld = heldMediaId === params.mediaId;
  useEffect(() => {
    if (!hasNoMedia || !isMediaHeld) return;
    // Opening a media page takes over playback, as it does when the media can
    // play. Stop the mini player too, even if it holds this media from before
    // it lost its sources: timestamps on this page (transcript, description,
    // comments, answers) seek whatever the player holds.
    $nowPlaying.set(null);
    // Nor its position (the share dialog's start time, transcript highlight).
    $currentTime.set(0);
  }, [hasNoMedia, isMediaHeld, params.mediaId]);
  useEffect(() => {
    if (hasNoMedia || !isMediaHeld) return;
    // Ready but held: a timestamp clicked on the page (transcript,
    // description, comments, answers) plays from there. There's no player to
    // seek yet, so start one at that time.
    return $setPlayAt.listen((time) => {
      if (time === null) return;
      setInitialTimestamp(time);
      setHeldMediaId(null);
    });
  }, [hasNoMedia, isMediaHeld]);
  useEffect(() => {
    // Only a held page gives up, and says so. A page with a player waiting for
    // its source (a live broadcast handing over to its recording) keeps
    // checking.
    if (!isAwaitingMedia || !isMediaHeld) return;
    const mediaId = params.mediaId;
    const timer = window.setTimeout(
      () => setPollGaveUpFor(mediaId),
      MEDIA_POLL_GIVE_UP_MS,
    );
    return () => window.clearTimeout(timer);
  }, [isAwaitingMedia, isMediaHeld, params.mediaId]);

  // Record a view once the page actually mounts on the client — not in the
  // loader, which also runs on preload/revalidation and would count views the
  // user never saw. createUploadView returns the daily viewHash the player
  // uses to record watch-time; it stays '' until the mutation resolves, which
  // the player treats as "not ready to record yet".
  const [viewHash, setViewHash] = useState('');
  useEffect(() => {
    // Not while the player is held back: a preview of an upload that can't
    // play yet isn't a view. Recorded once Play is pressed (or on arrival).
    if (isMediaHeld) return;
    let cancelled = false;
    trpcClient.media.createUploadView
      .mutate({
        uploadRecordId: params.mediaId,
        source: UploadViewSource.WEBSITE,
      })
      .then((res) => {
        if (!cancelled) {
          setViewHash(res?.viewHash ?? '');
        }
      });
    return () => {
      cancelled = true;
    };
  }, [params.mediaId, isMediaHeld]);

  // Use explicit ?list= param if provided, otherwise fall back to the upload's series
  const activeListId = searchParams.list ?? media.series?.id ?? undefined;

  const { data: playlistData } = useSuspenseQuery(
    activeListId
      ? trpc.list.getListContext.queryOptions({
          listId: activeListId,
          currentMediaId: params.mediaId,
        })
      : {
          queryKey: [['no-list']],
          queryFn: () =>
            Promise.resolve({
              title: '',
              type: 'PLAYLIST' as const,
              items: [],
              currentPosition: null,
              total: 0,
              nextItem: null,
              previousCursor: null,
              nextCursor: null,
            }),
        },
  );

  // Related content (semantic neighbors via the media summary embedding).
  // Non-suspense + below-the-fold, so it loads independently of the page.
  const { data: relatedMedia } = useQuery(
    trpc.media.getRelatedMedia.queryOptions({ mediaId: params.mediaId }),
  );

  const sameChannelItems = useMemo(
    () => (relatedMedia?.sameChannel ?? []).map(toCarouselItem),
    [relatedMedia],
  );

  const otherRelatedItems = useMemo(
    () => (relatedMedia?.otherChannels ?? []).map(toCarouselItem),
    [relatedMedia],
  );

  // The bounded context returns null for missing/inaccessible lists and
  // provides the exact next visible item independently of the loaded window.
  const hasPlaylistContext =
    Boolean(activeListId) && playlistData !== null && playlistData.total > 0;
  // No transcript exists while we're still playing from Mux (live or the
  // not-yet-imported recording), so hide the transcript UI; the sidebar still
  // shows when there's a series/playlist to navigate.
  const hideTranscript = media.servingMux;
  const mediaIdShort = idTranslator.fromUUID(params.mediaId);
  const transcriptLinkPath = mediaPagePath(mediaIdShort, searchParams.list);
  const nextItem = playlistData?.nextItem ?? undefined;
  // The series to offer in the Share dialog: the series being played through
  // (the viewer already holds its link, even if unlisted), else the upload's
  // own series, which getMediaById only exposes when it's publicly listable.
  const shareSeries =
    hasPlaylistContext && activeListId && playlistData?.type === 'SERIES'
      ? { id: activeListId, title: playlistData.title }
      : media.series
        ? { id: media.series.id, title: media.series.title }
        : null;
  const sidebarListIsSeries =
    hasPlaylistContext && playlistData?.type === 'SERIES';

  // Autoplay
  const autoplay = useAutoplay({
    enabled: hasPlaylistContext,
    nextMediaId: nextItem?.id,
    nextMediaUrl: nextItem
      ? searchParams.list
        ? `/media/${nextItem.id}?list=${searchParams.list}`
        : `/media/${nextItem.id}`
      : undefined,
  });

  // Coming back to media that's still playing (expanding the mini player,
  // browser back) picks up where playback is, not at the URL's #t=.
  const resumingPlaybackRef = useRef(
    $nowPlaying.get()?.media.id === params.mediaId &&
      Boolean($nowPlaying.get()?.started),
  );

  // Parse timestamp from URL hash on mount. TanStack Router's
  // `location.hash` already has the leading `#` stripped
  // (router-core/router.js: `hash.split('#').reverse()[0]`), so pass it
  // straight to URLSearchParams — slicing the first character would
  // drop the leading key letter and break the parse.
  useEffect(() => {
    if (resumingPlaybackRef.current) {
      resumingPlaybackRef.current = false;
      return;
    }
    if (location.hash) {
      const hashParams = new URLSearchParams(location.hash);
      const t = hashParams.get('t');

      if (t) {
        const timestamp = Number.parseFloat(t);
        if (!Number.isNaN(timestamp)) {
          setInitialTimestamp(timestamp);
        }
      }
    }
    // Also on a media change: the reset above clears the start time, and the
    // next media's URL may carry the same hash.
  }, [location.hash, params.mediaId]);

  // Drop the FlexSearch index when navigating between media — the index
  // is module-global and otherwise persists across routes, leaving the
  // next page's first search running against the previous page's
  // transcript until the user manually closes search.
  useEffect(() => {
    return () => {
      resetSearch();
    };
  }, [params.mediaId]);

  // Word-level paragraph transcript. Null until rows exist; polls while
  // transcription is in progress (never before there's media: transcription
  // follows the transcode).
  // Which language the transcript shows: the one it was preached in, or a
  // machine translation. Kept per media id so navigating to another sermon
  // starts on its original. Switched in a transition so the current
  // transcript stays up while the other language loads.
  const [languageChoice, setLanguageChoice] = useState<{
    mediaId: string;
    language: string;
  } | null>(null);
  const [, startLanguageTransition] = useTransition();
  const spokenLanguage = media?.transcriptLanguage ?? 'en';
  const translationLanguage =
    languageChoice?.mediaId === params.mediaId &&
    languageChoice.language !== spokenLanguage &&
    media?.transcriptTranslations.includes(languageChoice.language)
      ? languageChoice.language
      : null;
  const languageOptions = useMemo(
    () =>
      media && media.transcriptTranslations.length > 0
        ? [spokenLanguage, ...media.transcriptTranslations]
            .filter((lang, i, all) => all.indexOf(lang) === i)
            .map((lang) => ({
              value: lang,
              label: lang,
              name:
                lang === spokenLanguage
                  ? `${languageName(lang)} (original)`
                  : `${languageName(lang)} (machine translation)`,
            }))
        : [],
    [media, spokenLanguage],
  );
  const languageToggle =
    languageOptions.length > 1 ? (
      <TranscriptLanguageToggle
        options={languageOptions}
        value={translationLanguage ?? spokenLanguage}
        onValueChange={(language) =>
          startLanguageTransition(() =>
            setLanguageChoice({ mediaId: params.mediaId, language }),
          )
        }
      />
    ) : null;

  // Transcript search indexes the shown paragraphs' text; switching language
  // swaps that text, so start the search over.
  const searchedLanguageRef = useRef(translationLanguage);
  useEffect(() => {
    if (searchedLanguageRef.current === translationLanguage) return;
    searchedLanguageRef.current = translationLanguage;
    resetSearch();
  }, [translationLanguage]);

  const { data: paragraphsData } = useSuspenseQuery({
    ...trpc.media.getTranscriptParagraphs.queryOptions({
      mediaId: params.mediaId,
      ...(translationLanguage ? { language: translationLanguage } : {}),
    }),
    refetchInterval:
      media && !hasNoMedia && !media.transcribingFinishedAt ? 60000 : false,
  });
  const paragraphs = paragraphsData ?? null;

  // Back-of-the-book scripture index for the Summary tab — derived from
  // the BIBLE annotations already loaded with the paragraph transcript,
  // so no extra request is needed.
  const scriptureIndex = useMemo(
    () => buildScriptureIndex(paragraphs),
    [paragraphs],
  );
  const keywordIndex = useMemo(
    () => buildKeywordIndex(paragraphs),
    [paragraphs],
  );

  const { data: ratingData } = useSuspenseQuery(
    trpc.media.getMediaRating.queryOptions({
      mediaId: params.mediaId,
    }),
  );

  const rateMutation = useMutation({
    mutationFn: trpc.media.rateMedia.mutationOptions().mutationFn,
    onMutate: async (variables) => {
      const queryKey = trpc.media.getMediaRating.queryKey({
        mediaId: params.mediaId,
      });

      // Cancel any outgoing refetches
      // (so they don't overwrite our optimistic update)
      await queryClient.cancelQueries({ queryKey });

      // Snapshot the previous value
      const previousRating = queryClient.getQueryData(queryKey);

      // Optimistically update to the new value
      queryClient.setQueryData(queryKey, (old) => {
        if (!old) return old;

        const result = { ...old };

        // Calculate the delta based on the user's action
        if (old.userRating === variables.rating) {
          // Toggling off - decrement the count
          if (variables.rating === 'LIKE') {
            result.likes = Math.max(0, old.likes - 1);
          } else {
            result.dislikes = Math.max(0, old.dislikes - 1);
          }
          result.userRating = null;
        } else if (old.userRating === null) {
          // First time rating - increment the count
          if (variables.rating === 'LIKE') {
            result.likes = old.likes + 1;
          } else {
            result.dislikes = old.dislikes + 1;
          }
          result.userRating = variables.rating;
        } else {
          // Changing rating - decrement old, increment new
          if (old.userRating === 'LIKE') {
            result.likes = Math.max(0, old.likes - 1);
          } else {
            result.dislikes = Math.max(0, old.dislikes - 1);
          }
          if (variables.rating === 'LIKE') {
            result.likes = old.likes + 1;
          } else {
            result.dislikes = old.dislikes + 1;
          }
          result.userRating = variables.rating;
        }

        return result;
      });

      // Return a context object with the snapshotted value
      return { previousRating };
    },
    onError: (_error, _variables, context) => {
      // Roll back to the previous value on any error
      if (context?.previousRating) {
        queryClient.setQueryData(
          trpc.media.getMediaRating.queryKey({
            mediaId: params.mediaId,
          }),
          context.previousRating,
        );
      }
    },
    onSettled: () => {
      // Always refetch after error or success to ensure we have the latest data
      queryClient.invalidateQueries({
        queryKey: trpc.media.getMediaRating.queryKey({
          mediaId: params.mediaId,
        }),
      });
    },
  });

  const followMutation = useMutation({
    mutationFn: trpc.home.followChannel.mutationOptions().mutationFn,
    onSuccess: () => offerPush('follow'),
    onMutate: async () => {
      const queryKey = trpc.media.getMediaById.queryKey({
        mediaId: params.mediaId,
      });

      await queryClient.cancelQueries({ queryKey });
      const previousMedia = queryClient.getQueryData(queryKey);

      queryClient.setQueryData(queryKey, (old) => {
        if (!old) return old;
        return {
          ...old,
          channel: {
            ...old.channel,
            isFollowing: true,
            subscriberCount: old.channel.subscriberCount + 1,
          },
        };
      });

      return { previousMedia };
    },
    onError: (_error, _variables, context) => {
      if (context?.previousMedia) {
        queryClient.setQueryData(
          trpc.media.getMediaById.queryKey({
            mediaId: params.mediaId,
          }),
          context.previousMedia,
        );
      }
    },
    onSettled: () => {
      queryClient.invalidateQueries({
        queryKey: trpc.media.getMediaById.queryKey({
          mediaId: params.mediaId,
        }),
      });
    },
  });

  const unfollowMutation = useMutation({
    mutationFn: trpc.home.unfollowChannel.mutationOptions().mutationFn,
    onMutate: async () => {
      const queryKey = trpc.media.getMediaById.queryKey({
        mediaId: params.mediaId,
      });

      await queryClient.cancelQueries({ queryKey });
      const previousMedia = queryClient.getQueryData(queryKey);

      queryClient.setQueryData(queryKey, (old) => {
        if (!old) return old;
        return {
          ...old,
          channel: {
            ...old.channel,
            isFollowing: false,
            subscriberCount: Math.max(0, old.channel.subscriberCount - 1),
          },
        };
      });

      return { previousMedia };
    },
    onError: (_error, _variables, context) => {
      if (context?.previousMedia) {
        queryClient.setQueryData(
          trpc.media.getMediaById.queryKey({
            mediaId: params.mediaId,
          }),
          context.previousMedia,
        );
      }
    },
    onSettled: () => {
      queryClient.invalidateQueries({
        queryKey: trpc.media.getMediaById.queryKey({
          mediaId: params.mediaId,
        }),
      });
    },
  });

  const saveMutation = useMutation({
    mutationFn: trpc.library.saveMedia.mutationOptions().mutationFn,
    onMutate: async () => {
      const queryKey = trpc.media.getMediaById.queryKey({
        mediaId: params.mediaId,
      });

      await queryClient.cancelQueries({ queryKey });
      const previousMedia = queryClient.getQueryData(queryKey);

      // TODO: should we do more of this, and less of the separate queries for mutable data?
      queryClient.setQueryData(queryKey, (old) => {
        if (!old) return old;
        return {
          ...old,
          isSaved: !old.isSaved,
        };
      });

      return { previousMedia };
    },
    onError: (_error, _variables, context) => {
      if (context?.previousMedia) {
        queryClient.setQueryData(
          trpc.media.getMediaById.queryKey({
            mediaId: params.mediaId,
          }),
          context.previousMedia,
        );
      }
    },
    onSettled: () => {
      queryClient.invalidateQueries({
        queryKey: trpc.media.getMediaById.queryKey({
          mediaId: params.mediaId,
        }),
      });
    },
  });

  const handleRate = (rating: 'LIKE' | 'DISLIKE') => {
    // Check if user is logged in before attempting to rate
    if (!isLoggedIn) {
      setLoginDialogAction('rate');
      setLoginDialogOpen(true);
      return;
    }
    if (!canParticipate) {
      requireParticipationAgreements();
      return;
    }

    rateMutation.mutate({
      mediaId: params.mediaId,
      rating,
    });
  };

  const handleFollowToggle = () => {
    // Check if user is logged in before attempting to follow
    if (!isLoggedIn) {
      setLoginDialogAction('follow');
      setLoginDialogOpen(true);
      return;
    }

    if (media.channel.isFollowing) {
      setUnfollowConfirmOpen(true);
    } else {
      followMutation.mutate({
        channelId: media.channel.id,
      });
    }
  };

  const handleUnfollowConfirm = () => {
    unfollowMutation.mutate({
      channelId: media.channel.id,
    });
    setUnfollowConfirmOpen(false);
  };

  const handleSaveToggle = () => {
    // Check if user is logged in before attempting to save
    if (!isLoggedIn) {
      setLoginDialogAction('save');
      setLoginDialogOpen(true);
      return;
    }

    saveMutation.mutate({
      mediaId: params.mediaId,
    });
  };

  const aspectWidth = media.width ?? 1920;
  const aspectHeight = media.height ?? 1080;

  const layout = useVideoLayout({
    aspectWidth,
    aspectHeight,
    transcriptSidebarWidth: transcriptWidth,
    isAudio: !media.mediaSource,
    // While playing from Mux (live / awaiting import) we hide the sidebar
    // entirely — including series/playlist — so the video uses the full width.
    hasSidebar: !hideTranscript,
  });

  const browserSize = useBrowserSize();

  // Once the inline player (video or audio) scrolls out of view, dock it above
  // the transcript. Video scales down to the height cap; the audio card has a
  // fixed height, so only dock it when the viewport is tall enough for it.
  const canDockAudio =
    Boolean(media.audioSource) &&
    browserSize.height * MAX_DOCKED_PLAYER_VIEWPORT_FRACTION >=
      DOCKED_AUDIO_PLAYER_HEIGHT;
  const dockedPlayer = useDockedPlayer({
    enabled:
      layout.showSidebar &&
      !hideTranscript &&
      (Boolean(media.mediaSource) || canDockAudio),
  });
  // Fill the sidebar's width, but cap tall (e.g. portrait) videos so the
  // transcript/playlist below keeps most of the viewport.
  const dockedVideoHeight = Math.round(
    Math.min(
      (transcriptWidth * aspectHeight) / aspectWidth,
      browserSize.height * MAX_DOCKED_PLAYER_VIEWPORT_FRACTION,
    ),
  );
  const dockedVideoWidth = Math.round(
    (dockedVideoHeight * aspectWidth) / aspectHeight,
  );

  // A boolean, not the Date: refetches hand back a new Date instance, which
  // would give the now-playing media a new identity on every poll.
  const isTranscriptProcessing = !media.transcribingFinishedAt;
  const nowPlayingMedia = useMemo<NowPlayingMedia>(
    () => ({
      id: params.mediaId,
      shortId: mediaIdShort,
      listId: searchParams.list,
      title: media.title,
      channelName: media.channel.name,
      mediaSource: media.mediaSource ?? null,
      audioSource: media.audioSource ?? null,
      posterThumbnailUrl: media.posterThumbnailUrl ?? null,
      peaksJsonUrl: media.peaksJsonUrl ?? null,
      storyboardUrl: media.storyboardUrl ?? null,
      captionTracks: media.captionTracks,
      lengthSeconds: media.lengthSeconds ?? null,
      width: media.width ?? null,
      height: media.height ?? null,
      isLive: media.isLive,
      // A video with no audio track finishes processing without a transcript:
      // the mini player offers no transcript panel for it.
      hasTranscript:
        !hideTranscript && (isTranscriptProcessing || media.hasTranscript),
      isTranscriptProcessing,
    }),
    [
      params.mediaId,
      mediaIdShort,
      searchParams.list,
      media.title,
      media.channel.name,
      media.mediaSource,
      media.audioSource,
      media.posterThumbnailUrl,
      media.peaksJsonUrl,
      media.storyboardUrl,
      media.captionTracks,
      media.lengthSeconds,
      media.width,
      media.height,
      media.isLive,
      media.hasTranscript,
      hideTranscript,
      isTranscriptProcessing,
    ],
  );

  const handleTranscriptWidthChange = (width: number) => {
    setTranscriptWidth(width);
    layout.setTranscriptWidth(width);
    saveTranscriptWidth(width);
  };

  return (
    <MainLayout
      containerClassName="mx-4"
      backgroundImageUrl={media.fullSizeThumbnailUrl ?? null}
    >
      {/* Main Content Area */}
      <div
        className="grid"
        style={{
          gridTemplateColumns: layout.showSidebar
            ? `${layout.containerWidth}px auto ${transcriptWidth}px`
            : // minmax(0, …) so the column's px width (computed from a
              // server-side guess at the viewport) can't widen the track.
              'minmax(0, 1fr)',
        }}
      >
        <div
          // max-w-full: until hydration the width is a server-side guess and
          // must never push the page wider than the screen.
          className="mb-10 max-w-full min-w-0"
          style={{ width: `${layout.containerWidth}px` }}
        >
          {/* TODO: remove mb-10 when related content is implemented */}
          <div className="mb-10 w-full">
            <div
              ref={dockedPlayer.placeholderRef}
              // Single column: keep the video pinned while scrolling the
              // details. Sticky goes on this wrapper (its parent spans the whole
              // column), not the Player, whose parent is only as tall as it is.
              className={
                !layout.showSidebar && media.mediaSource
                  ? 'sticky top-0 z-10'
                  : undefined
              }
              style={
                dockedPlayer.isDocked
                  ? { height: `${dockedPlayer.holdHeight}px` }
                  : undefined
              }
            >
              <div
                ref={dockedPlayer.floatingRef}
                className="relative rounded-2xl"
              >
                {isMediaHeld ? (
                  <MediaProcessingNotice
                    posterUrl={media.posterThumbnailUrl ?? null}
                    isEditor={media.canEdit}
                    state={
                      isUnplayable
                        ? 'unplayable'
                        : mediaPollGaveUp
                          ? 'slow'
                          : 'processing'
                    }
                    onPlay={
                      hasNoMedia
                        ? null
                        : () => {
                            setHeldMediaId(null);
                            // The focused Play button goes away; keep focus
                            // here rather than dropping it to the page top.
                            // Focusable only for this: a click on the player
                            // mustn't move focus off its controls.
                            requestAnimationFrame(() => {
                              const el = dockedPlayer.floatingRef.current;
                              if (!el) return;
                              el.tabIndex = -1;
                              el.addEventListener(
                                'blur',
                                () => el.removeAttribute('tabindex'),
                                { once: true },
                              );
                              el.focus();
                            });
                          }
                    }
                  />
                ) : (
                  <PlayerSlot
                    media={nowPlayingMedia}
                    viewHash={viewHash}
                    videoWidth={
                      dockedPlayer.isDocked
                        ? dockedVideoWidth
                        : layout.videoWidth
                    }
                    videoHeight={
                      dockedPlayer.isDocked
                        ? dockedVideoHeight
                        : layout.videoHeight
                    }
                    videoClassName={
                      // Centered in the slot when capped narrower than it.
                      dockedPlayer.isDocked ? 'mx-auto w-fit' : null
                    }
                    docked={dockedPlayer.isDocked}
                    initialTimestamp={initialTimestamp}
                    onVideoEnded={autoplay.handleVideoEnded}
                  />
                )}
                {hasPlaylistContext && nextItem ? (
                  <AutoplayCountdown
                    isVisible={autoplay.showCountdown}
                    countdown={autoplay.countdown}
                    nextMediaTitle={nextItem.title ?? 'Untitled'}
                    onCancel={autoplay.cancelAutoplay}
                  />
                ) : null}
              </div>
            </div>

            <MediaHeader
              title={media.title}
              channel={media.channel}
              ratingData={ratingData}
              onRate={handleRate}
              onFollowToggle={handleFollowToggle}
              isSaved={media.isSaved}
              onSaveToggle={handleSaveToggle}
              shareData={{
                title: media.title ?? 'Untitled',
                url: typeof window !== 'undefined' ? window.location.href : '',
              }}
              seriesShareData={
                shareSeries && typeof window !== 'undefined'
                  ? {
                      id: shareSeries.id,
                      title: shareSeries.title || 'Series',
                      url: pageUrl(`/series/${shareSeries.id}`),
                    }
                  : undefined
              }
              downloadData={{
                enabled: media.downloadsEnabled,
                urls: media.downloadUrls,
              }}
              mediaDimensions={
                media.width && media.height
                  ? { width: media.width, height: media.height }
                  : undefined
              }
              hasVideo={!!media.mediaSource}
              hasAudio={!!media.audioSource}
              uploadId={params.mediaId}
              canEditUpload={media.canEdit}
              // Matches the server's gate: a summary means annotation and
              // summarize have run over a non-empty transcript. The guide
              // follows the upload's downloads setting.
              studyGuideAvailable={
                media.downloadsEnabled &&
                !hideTranscript &&
                !media.isLive &&
                !!media.summary &&
                (media.lengthSeconds ?? 0) >= STUDY_GUIDE_MIN_SECONDS
              }
              publishedAt={media.publishedAt}
              lengthSeconds={media.lengthSeconds}
            />

            <MediaAskAnswer mediaId={mediaIdShort} />

            <MediaInfoTabs
              descriptionHtml={media.descriptionHtml}
              summary={media.summary}
              outline={
                translationLanguage
                  ? media.outline.map((section) => ({
                      ...section,
                      title:
                        section.translatedTitles[translationLanguage] ??
                        section.title,
                    }))
                  : media.outline
              }
              scriptureIndex={scriptureIndex}
              keywordIndex={keywordIndex}
              viewCount={media.viewCount}
              publishedAt={media.publishedAt}
              createdAt={media.createdAt}
              license={media.license}
              lengthSeconds={media.lengthSeconds}
              showTranscriptTab={!layout.showSidebar && !hideTranscript}
              showPlaylistTab={
                !layout.showSidebar && hasPlaylistContext && !hideTranscript
              }
              playlistTabLabel={
                playlistData?.type === 'SERIES' ? 'Series' : 'Playlist'
              }
              showCommentsTab={!layout.showSidebar}
              commentsEnabled={media.userCommentsEnabled}
              onTranscriptClick={() => setTranscriptDialogOpen(true)}
              onPlaylistClick={() => setPlaylistDialogOpen(true)}
              onCommentsClick={() => setCommentsDialogOpen(true)}
            />

            {layout.showSidebar ? (
              <CommentsSection
                mediaId={params.mediaId}
                lengthSeconds={media.lengthSeconds}
                onLoginRequired={() => {
                  setLoginDialogAction('comment');
                  setLoginDialogOpen(true);
                }}
                canParticipate={canParticipate}
                onParticipationRequired={requireParticipationAgreements}
                commentsEnabled={media.userCommentsEnabled}
              />
            ) : null}

            {sameChannelItems.length > 0 ? (
              <div className="mt-10 pb-4">
                <h2 className="text-primary mb-4 text-lg font-bold">
                  More from {media.channel.name}
                </h2>
                <MediaCarousel
                  items={sameChannelItems}
                  edgeMargin="-mx-4 px-4"
                  fadeSize={16}
                  buttonPositioning="inside"
                />
              </div>
            ) : null}

            {otherRelatedItems.length > 0 ? (
              <div className="mt-10 pb-4">
                <h2 className="text-primary mb-4 text-lg font-bold">
                  Other Related Content
                </h2>
                <MediaCarousel
                  items={otherRelatedItems}
                  edgeMargin="-mx-4 px-4"
                  fadeSize={16}
                  buttonPositioning="inside"
                />
              </div>
            ) : null}
          </div>
        </div>

        {layout.showSidebar && !hideTranscript ? (
          <>
            <WindowSplitter
              initialWidth={transcriptWidth}
              minWidth={250}
              maxWidth={800}
              defaultWidth={DEFAULT_TRANSCRIPT_WIDTH}
              onWidthChange={handleTranscriptWidthChange}
            />
            <div style={{ width: `${transcriptWidth}px` }}>
              <MediaSidebarTabs
                dockSlotRef={dockedPlayer.slotRef}
                dockSlotHeight={dockedPlayer.slotHeight}
                paragraphs={paragraphs ?? []}
                isTranscriptProcessing={!media.transcribingFinishedAt}
                linkPath={transcriptLinkPath}
                languageToggle={languageToggle}
                playlistContext={
                  hasPlaylistContext && activeListId && playlistData
                    ? {
                        listId: activeListId,
                        listType:
                          playlistData.type === 'SERIES'
                            ? 'series'
                            : 'playlist',
                        listTitle: playlistData.title,
                        initialPage: playlistData,
                        currentMediaId: mediaIdShort,
                        currentPosition: playlistData.currentPosition,
                        total: playlistData.total,
                        onShare: sidebarListIsSeries
                          ? requestShareSeries
                          : undefined,
                      }
                    : undefined
                }
              />
            </div>
          </>
        ) : null}
      </div>

      {/* Mobile Transcript Dialog */}
      <MobileDrawer.Root
        open={transcriptDialogOpen}
        onOpenChange={setTranscriptDialogOpen}
      >
        <MobileDrawer.Portal>
          <MobileDrawer.Content className="h-[85vh]">
            <MobileTranscriptDrawerContent
              paragraphs={paragraphs ?? []}
              isTranscriptProcessing={!media.transcribingFinishedAt}
              linkPath={transcriptLinkPath}
              languageToggle={languageToggle}
            />
          </MobileDrawer.Content>
        </MobileDrawer.Portal>
      </MobileDrawer.Root>

      {/* Mobile Playlist Dialog */}
      {hasPlaylistContext && activeListId && playlistData ? (
        <MobileDrawer.Root
          open={playlistDialogOpen}
          onOpenChange={setPlaylistDialogOpen}
        >
          <MobileDrawer.Portal>
            <MobileDrawer.Content className="h-[85vh]">
              <MobilePlaylistDrawerContent
                listId={activeListId}
                listType={
                  playlistData.type === 'SERIES' ? 'series' : 'playlist'
                }
                listTitle={playlistData.title}
                initialPage={playlistData}
                currentMediaId={mediaIdShort}
                currentPosition={playlistData.currentPosition}
                total={playlistData.total}
                onShare={
                  sidebarListIsSeries
                    ? () => {
                        setPlaylistDialogOpen(false);
                        requestShareSeries();
                      }
                    : undefined
                }
              />
            </MobileDrawer.Content>
          </MobileDrawer.Portal>
        </MobileDrawer.Root>
      ) : null}

      {/* Mobile Comments Dialog */}
      <MobileDrawer.Root
        open={commentsDialogOpen}
        onOpenChange={setCommentsDialogOpen}
      >
        <MobileDrawer.Portal>
          <MobileDrawer.Content>
            <div className="flex h-10 items-center justify-center gap-2 border-b border-solid border-zinc-200 px-5 dark:border-zinc-800">
              <div className="flex grow items-baseline gap-2 pb-0.5">
                <MobileDrawer.Title className="text-primary text-base font-bold">
                  Comments
                </MobileDrawer.Title>
              </div>
              <MobileDrawer.Close className="flex size-7 items-center justify-center rounded-lg hover:bg-white/10">
                <IconMessageCircle2 size={16} className="text-primary/80" />
              </MobileDrawer.Close>
            </div>

            <div className="flex-1 overflow-hidden">
              <div className="h-full overflow-y-auto">
                <CommentsSection
                  mediaId={params.mediaId}
                  lengthSeconds={media.lengthSeconds}
                  onLoginRequired={() => {
                    setLoginDialogAction('comment');
                    setLoginDialogOpen(true);
                  }}
                  canParticipate={canParticipate}
                  onParticipationRequired={requireParticipationAgreements}
                  showContainer={false}
                  commentsEnabled={media.userCommentsEnabled}
                />
              </div>
            </div>
          </MobileDrawer.Content>
        </MobileDrawer.Portal>
      </MobileDrawer.Root>

      {/* Login Required Alert Dialog */}
      <AlertDialog.Root
        open={loginDialogOpen}
        onOpenChange={setLoginDialogOpen}
      >
        <AlertDialog.Portal>
          <AlertDialog.Backdrop className="fixed inset-0 z-50 bg-black/80 backdrop-blur-sm" />
          <AlertDialog.Popup className="fixed top-1/2 left-1/2 z-50 w-full max-w-md -translate-x-1/2 -translate-y-1/2 rounded-2xl border border-white/10 bg-zinc-900 p-6 shadow-xl">
            <AlertDialog.Title className="text-primary mb-2 text-lg font-bold">
              Login Required
            </AlertDialog.Title>
            <AlertDialog.Description className="text-primary/70 mb-6 text-sm">
              {loginDialogAction === 'rate'
                ? 'You need to be logged in to rate this content.'
                : loginDialogAction === 'save'
                  ? 'You need to be logged in to save this content to your library.'
                  : loginDialogAction === 'follow'
                    ? 'You need to be logged in to follow this channel.'
                    : 'You need to be logged in to comment on this content.'}{' '}
              Please sign in to continue.
            </AlertDialog.Description>
            <div className="flex justify-end gap-3">
              <AlertDialog.Close>
                <LcButton>Cancel</LcButton>
              </AlertDialog.Close>
              <Link to="/auth/login">
                <LcButton className="bg-indigo-600 hover:bg-indigo-700">
                  Sign In
                </LcButton>
              </Link>
            </div>
          </AlertDialog.Popup>
        </AlertDialog.Portal>
      </AlertDialog.Root>

      {/* Unfollow Confirmation Modal */}
      <LcModal.Root
        open={unfollowConfirmOpen}
        onOpenChange={setUnfollowConfirmOpen}
      >
        <LcModal.Portal>
          <LcModal.Backdrop />
          <LcModal.Popup>
            <ModalHeader title="Unfollow Channel" />
            <p className="text-secondary mb-6 text-sm">
              Are you sure you want to unfollow{' '}
              <span className="text-primary font-semibold">
                {media.channel.name}
              </span>
              ? You will no longer see their content in your feed.
            </p>
            <div className="flex gap-3">
              <button
                type="button"
                onClick={() => setUnfollowConfirmOpen(false)}
                className="text-primary flex-1 rounded-lg border border-white/10 bg-white/5 px-4 py-2 text-sm font-semibold"
              >
                Cancel
              </button>
              <button
                type="button"
                onClick={handleUnfollowConfirm}
                className="flex-1 rounded-lg bg-red-600 px-4 py-2 text-sm font-semibold text-white"
              >
                Unfollow
              </button>
            </div>
          </LcModal.Popup>
        </LcModal.Portal>
      </LcModal.Root>
    </MainLayout>
  );
}

const MEDIA_POLL_GIVE_UP_MS = 30 * 60_000;

/**
 * Stands in for the player while an upload is still transcoding, so the rest
 * of the page (title, description, thumbnail, comments) can be checked first.
 */
function MediaProcessingNotice({
  posterUrl,
  isEditor,
  state,
  onPlay,
}: {
  posterUrl: string | null;
  isEditor: boolean;
  /**
   * processing: transcoding; slow: stopped checking, so say to check back
   * later; unplayable: transcoded with nothing to play.
   */
  state: 'processing' | 'slow' | 'unplayable';
  /** Set once the media is ready: shows a play button instead. */
  onPlay: (() => void) | null;
}) {
  return (
    <div
      role="status"
      className="relative flex aspect-video w-full items-center justify-center overflow-hidden rounded-2xl bg-zinc-900"
    >
      {posterUrl ? (
        <img
          src={posterUrl}
          alt=""
          className="absolute inset-0 size-full object-contain"
        />
      ) : null}
      <div aria-hidden className="absolute inset-0 bg-black/50" />
      {/* On its own panel, so it reads over any thumbnail. */}
      <div className="relative mx-6 flex max-w-sm flex-col items-center gap-3 rounded-xl bg-zinc-950/85 px-6 py-5 text-center text-white shadow-lg backdrop-blur-sm">
        {onPlay ? (
          <>
            <p className="text-lg font-semibold">Ready to play</p>
            <button
              type="button"
              onClick={onPlay}
              className="flex items-center gap-2 rounded-full bg-white px-4 py-2 text-sm font-semibold text-zinc-950 transition-colors hover:bg-zinc-200 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-white"
            >
              <IconPlayerPlayFilled size={16} aria-hidden />
              Play
            </button>
          </>
        ) : (
          <>
            {state === 'processing' ? (
              <div className="size-8 animate-spin rounded-full border-4 border-white/25 border-t-white" />
            ) : null}
            <p className="text-lg font-semibold">
              {state === 'unplayable' ? 'Not available' : 'Still processing'}
            </p>
            <p className="text-sm text-white/80">
              {
                {
                  processing: 'This upload will play here once it’s ready.',
                  slow: 'This is taking a while. Reload the page later to check again.',
                  unplayable: 'This upload can’t be played.',
                }[state]
              }
              {isEditor && state !== 'unplayable'
                ? ' Everything else on this page is shown as it will appear.'
                : null}
            </p>
          </>
        )}
      </div>
    </div>
  );
}
