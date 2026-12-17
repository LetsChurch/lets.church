import { UploadViewSource } from '@letschurch/db/types';
import { useSuspenseQuery } from '@tanstack/react-query';
import { createFileRoute, notFound } from '@tanstack/react-router';
import { useCallback, useRef } from 'react';

import { Player } from '@/components/player';
import { trpcClient, useTRPC } from '@/trpc/react';
import { cn } from '@/util/cn';
import { getVisitOrigin } from '@/util/visit-origin';

export const Route = createFileRoute('/embed/media/$mediaId')({
  component: RouteComponent,
  notFoundComponent: () => (
    <div className="flex min-h-screen items-center justify-center bg-black px-4 text-center">
      <p className="text-sm text-gray-300">Media not found.</p>
    </div>
  ),
  validateSearch: (search: Record<string, unknown>) => {
    return {
      type: (search.type as 'video' | 'audio' | undefined) ?? 'video',
      // Off unless the embedding page opts in with ?autoplay=1. Always-on
      // autoplay let a second (even hidden) embed on the same page start
      // playing once the user interacted with the first.
      autoplay:
        search.autoplay === 1 ||
        search.autoplay === '1' ||
        search.autoplay === true ||
        search.autoplay === 'true',
    };
  },
  loader: async ({ context: { queryClient, trpc }, params }) => {
    // Only primes/returns media (head() needs it for SEO meta, where hooks
    // can't run). View recording happens in a mount effect in the component —
    // loaders also run on preload/revalidation, which would count views the
    // user never actually saw.
    const media = await queryClient.ensureQueryData(
      trpc.media.getMediaById.queryOptions({
        mediaId: params.mediaId,
      }),
    );

    // getMediaById returns null for missing/private/unapproved media; render
    // the route's notFoundComponent instead of crashing on the destructure.
    if (!media) {
      throw notFound();
    }

    // Exclude the probe field from media to avoid serialization issues
    const { probe: _probe, ...mediaWithoutProbe } = media;

    return {
      media: mediaWithoutProbe,
    };
  },
  head: ({ loaderData }) => {
    const media = loaderData?.media;
    if (!media) return {};
    const title = media.title
      ? `${media.title} - Let's Church`
      : "Let's Church";
    const description =
      media.description ||
      `Watch ${media.title || 'this video'} on Let's Church`;
    const url =
      typeof window !== 'undefined'
        ? window.location.href
        : `https://lets.church/embed/media/${media.id}`;
    const imageUrl = media.ogImageUrl;

    return {
      meta: [
        {
          title,
        },
        {
          name: 'description',
          content: description,
        },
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
      ],
      links: [
        {
          rel: 'canonical',
          href: `https://lets.church/embed/media/${media.id}`,
        },
      ],
    };
  },
});

function RouteComponent() {
  const params = Route.useParams();
  const search = Route.useSearch();
  const trpc = useTRPC();

  const { data: mediaData } = useSuspenseQuery(
    trpc.media.getMediaById.queryOptions({
      mediaId: params.mediaId,
    }),
  );

  // getMediaById returns null for missing/inaccessible media, but the loader
  // throws notFound() in that case, so by the time this component renders the
  // media is guaranteed to be present.
  const media = mediaData as NonNullable<typeof mediaData>;

  // Record a view on first play — not on mount (an embed that's loaded but
  // never played, e.g. hidden on the host page, isn't a view) and not in the
  // loader, which also runs on preload/revalidation.
  const viewRequestedRef = useRef(false);
  const handlePlaybackStart = useCallback(() => {
    if (viewRequestedRef.current) return;
    viewRequestedRef.current = true;
    trpcClient.media.createUploadView
      .mutate({
        uploadRecordId: params.mediaId,
        source: UploadViewSource.EMBED,
        origin: getVisitOrigin(),
      })
      // Playback is still counted, just not where it came from.
      .catch((error) => {
        console.error('[Embed] Error recording view', error);
      });
  }, [params.mediaId]);

  // Determine what type to show based on query param and availability
  const requestedType = search.type;
  const hasVideo = media.mediaSource !== null;
  const hasAudio = media.audioSource !== null;

  // Show video if requested and available, otherwise show audio if available
  const showVideo =
    requestedType === 'video'
      ? hasVideo
      : requestedType === 'audio'
        ? false
        : hasVideo;

  // For video: use actual dimensions, for audio: use a fixed ratio that looks good
  const aspectWidth = showVideo ? (media.width ?? 1920) : 8;
  const aspectHeight = showVideo ? (media.height ?? 1080) : 3;

  return (
    <div
      className={cn(
        'flex w-full items-center justify-center bg-black',
        showVideo ? 'h-screen' : 'h-[150px]',
      )}
    >
      <Player
        uploadRecordId={params.mediaId}
        mediaSource={showVideo ? media.mediaSource : null}
        audioSource={!showVideo && hasAudio ? media.audioSource : null}
        posterThumbnailUrl={media.posterThumbnailUrl}
        videoWidth={aspectWidth}
        videoHeight={aspectHeight}
        peaksJsonUrl={media.peaksJsonUrl}
        storyboardUrl={showVideo ? media.storyboardUrl : null}
        captionTracks={showVideo ? media.captionTracks : null}
        lengthSeconds={media.lengthSeconds}
        isLive={media.isLive}
        videoClassName="size-full"
        embed={true}
        autoplay={search.autoplay}
        onPlaybackStart={handlePlaybackStart}
      />
    </div>
  );
}
