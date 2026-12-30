import { useStore } from '@nanostores/react';
import {
  IconBadgeCc,
  IconBadgeCcFilled,
  IconRewindBackward10,
  IconRewindForward10,
} from '@tabler/icons-react';
import { useMutation } from '@tanstack/react-query';
import { Hls, type HlsJsAdapter } from '@videojs/hlsjs-video';
import {
  Container,
  Controls,
  createPlayer,
  FullscreenButton,
  Gesture,
  Hotkey,
  LiveButton,
  liveFeature,
  MuteButton,
  PiPButton,
  PlayButton,
  PlaybackRateButton,
  SeekButton,
  SeekIndicator,
  Slider,
  Time,
  TimeSlider,
  useCaptionsOptions,
} from '@videojs/react';
import { HlsJsVideo } from '@videojs/react/media/hlsjs-video';
import { videoFeatures } from '@videojs/react/video';
import posthog from 'posthog-js';
import {
  type CSSProperties,
  type HTMLAttributes,
  type ReactNode,
  useEffect,
  useRef,
  useState,
} from 'react';

import { LcTooltip } from '@/components/lc-tooltip';
import Logo from '@/components/logo';
import { MediaSwitcher } from '@/components/media-switcher';
import {
  FullscreenIcon,
  PauseIcon,
  PipIcon,
  PlayIcon,
  SeekIcon,
  VolumeIcon,
} from '@/components/player-icons';
import { WaveformBackground } from '@/components/waveform-background';
import { $currentTime, $frameTime, $setPlayAt } from '@/stores/player';
import { useTRPC } from '@/trpc/react';
import { cn } from '@/util/cn';
import { formatTime } from '@/util/format';
import { playMedia } from '@/util/play-media';
import { PlayTracker } from '@/util/play-tracker';
import { stopMediaElement } from '@/util/stop-media-element';

declare module 'react' {
  // oxlint-disable-next-line typescript/consistent-type-definitions -- external interface
  interface CSSProperties {
    [key: `--${string}`]: string | number;
  }
}

type Props = {
  uploadRecordId: string;
  mediaSource?: string | null;
  audioSource?: string | null;
  posterThumbnailUrl?: string | null;
  videoWidth: number;
  videoHeight: number;
  peaksJsonUrl?: string | null;
  // WebVTT storyboard for timeline hover previews (video only).
  storyboardUrl?: string | null;
  // Subtitle tracks (video only): the transcript as spoken, and its machine
  // translations. Served same-origin by /media/$mediaId/captions.vtt.
  captionTracks?: ReadonlyArray<CaptionTrack> | null;
  lengthSeconds?: number | null;
  videoClassName?: string | null;
  embed?: boolean;
  // Start playback as soon as the media is ready. Embeds turn this off by
  // default so a page can't end up with several frames playing on their own.
  autoplay?: boolean;
  initialTimestamp?: number;
  onVideoEnded?: () => void;
  // Fires once on the first play, user- or autoplay-initiated.
  onPlaybackStart?: () => void;
  // True while this is a live broadcast streaming from Mux's live HLS. Shows a
  // LIVE badge and disables the VOD-only view-range tracking.
  isLive?: boolean;
  // Docked into the media page's sidebar (see useDockedPlayer). Audio gets a
  // card surface (it no longer sits on the page's tinted header backdrop) and a
  // compact height so the transcript/playlist below keeps its room.
  docked?: boolean;
  // Shrunk into the persistent mini player (see persistent-player.tsx): just
  // the picture at videoWidth x videoHeight, with the mini player supplying its
  // own controls. Audio shows the poster as artwork.
  mini?: boolean;
  // Receives the underlying media element, so controls outside the player
  // (the mini player's) can drive it.
  onMediaElement?: (el: HTMLVideoElement | null) => void;
};

export type CaptionTrack = { src: string; srclang: string; label: string };

// Steps through Off and each subtitle track. A single button rather than a
// menu: a portalled menu would render outside the fullscreen element.
function CaptionsCycleButton({ className }: { className: string }) {
  const captions = useCaptionsOptions();
  if (!captions || captions.hidden || captions.options.length < 2) {
    return null;
  }
  const index = captions.options.findIndex((o) => o.value === captions.value);
  const next = captions.options[(index + 1) % captions.options.length];
  const showing = captions.value !== 'off';
  return (
    <LcTooltip
      content={`Captions: ${captions.selectedLabel}`}
      side="bottom"
      render={
        <button
          type="button"
          className={className}
          aria-label={`Captions: ${captions.selectedLabel}${next ? `. Switch to ${next.label}` : ''}`}
          aria-pressed={showing}
          onClick={() => {
            if (next) captions.setValue(next.value);
          }}
        >
          {showing ? <IconBadgeCcFilled /> : <IconBadgeCc />}
        </button>
      }
    />
  );
}

const AUDIO_PLAYER_HEIGHT = 240;
export const DOCKED_AUDIO_PLAYER_HEIGHT = 176;

// The seek buttons' step, and the J/L keyboard step.
const BUTTON_SEEK_SECONDS = 15;
const KEY_SEEK_SECONDS = 10;
// media-chrome's playback-rate cycle, kept so the button steps the same way.
const PLAYBACK_RATES = [1, 1.2, 1.5, 1.7, 2];

// media-chrome's control typeface. The controls keep it (rather than the app's
// Inter) so they look exactly as they did before the move to Video.js.
const CONTROL_FONT: CSSProperties = {
  fontFamily: '"helvetica neue", "segoe ui", roboto, arial, sans-serif',
};

// One player store for every <Player>: the stock video features plus live-edge
// tracking, so a live broadcast gets a working LIVE button without remounting
// into a separate live preset (which would break the live→VOD handoff and the
// persistent player's never-remount invariant).
const { Player: MediaPlayer, usePlayer } = createPlayer({
  features: [...videoFeatures, liveFeature],
  displayName: 'LcMediaPlayer',
});

// media-chrome's clock format ("1:00", "1:02:03"): unlike Video.js's default,
// minutes aren't zero-padded to the duration's width.
function formatClockTime(seconds: number) {
  return formatTime(Math.floor(Math.max(0, seconds)) * 1000);
}

function renderClockTime(
  props: HTMLAttributes<HTMLElement>,
  state: { seconds: number },
) {
  return <span {...props}>{formatClockTime(state.seconds)}</span>;
}

/**
 * The play/seek buttons' hover label, matching media-chrome's built-in button
 * tooltip exactly: pure CSS, shown at once on hover or keyboard focus with a
 * 0.3s fade, 12px above the button, with a small arrow. It repeats the
 * button's accessible name, so it's hidden from assistive technology.
 */
function ControlTooltip({ children }: { children: ReactNode }) {
  return (
    <span
      aria-hidden="true"
      className="pointer-events-none invisible absolute bottom-[calc(100%+12px)] left-1/2 z-1 -translate-x-1/2 rounded-[5px] bg-[rgb(20_20_30/0.7)] px-[0.7em] py-[0.35em] text-[13px]/[18px] font-normal whitespace-nowrap text-[rgb(238_238_238)] opacity-0 drop-shadow-[0_0_4px_rgb(0_0_0/0.2)] transition-[opacity,visibility] duration-300 group-hover/control:visible group-hover/control:opacity-100 group-focus-visible/control:visible group-focus-visible/control:opacity-100"
    >
      {children}
      <span className="absolute top-full left-1/2 -translate-x-1/2 border-x-[6px] border-t-[5px] border-x-transparent border-t-[rgb(20_20_30/0.7)]" />
    </span>
  );
}

/**
 * The player's surface: Video.js's Container (the fullscreen and user-activity
 * target), marked with `data-fullscreen` so the controls can restyle themselves
 * through `group-data-fullscreen:` variants.
 */
function PlayerSurface({
  className,
  style,
  children,
}: {
  className?: string;
  style?: CSSProperties;
  children: ReactNode;
}) {
  const fullscreen = usePlayer((s) => s.isFullscreen);
  return (
    <Container
      data-lc-player=""
      data-fullscreen={fullscreen ? '' : undefined}
      className={className}
      style={style}
    >
      {children}
    </Container>
  );
}

export function Player({
  uploadRecordId,
  mediaSource,
  audioSource,
  posterThumbnailUrl,
  videoWidth,
  videoHeight,
  peaksJsonUrl,
  storyboardUrl,
  captionTracks,
  lengthSeconds,
  videoClassName,
  embed = false,
  autoplay = true,
  initialTimestamp,
  onVideoEnded,
  onPlaybackStart,
  isLive = false,
  docked = false,
  mini = false,
  onMediaElement,
}: Props) {
  const trpc = useTRPC();
  const videoRef = useRef<HTMLVideoElement>(null);
  const adapterRef = useRef<HlsJsAdapter>(null);
  const reportTimerRef = useRef<number | undefined>(undefined);
  const currentTime = useStore($currentTime);
  const [elementDuration, setElementDuration] = useState<number>(0);

  const hasVideo = !!mediaSource;
  const hasAudio = !!audioSource;
  const showToggle = hasVideo && hasAudio && !embed;

  const [mediaType, setMediaType] = useState<'video' | 'audio'>(
    hasVideo ? 'video' : 'audio',
  );

  const [savedPosition, setSavedPosition] = useState(0);
  const [savedPlayState, setSavedPlayState] = useState(false);
  // Track if we auto-switched to audio due to page being backgrounded
  const autoSwitchedToAudioRef = useRef(false);

  const recordViewSecondsMutation = useMutation(
    trpc.media.recordViewSeconds.mutationOptions(),
  );
  const { mutateAsync: recordViewSeconds } = recordViewSecondsMutation;
  const [tracker] = useState(() => new PlayTracker());

  const currentSource = mediaType === 'video' ? mediaSource : audioSource;
  // The media element only exists while there's a source, so what listens to it
  // has to start over when one comes back.
  const hasSource = Boolean(currentSource);

  // Defensive teardown when the player unmounts. Video.js destroys the hls.js
  // engine itself on unmount; this also pauses the element and drops its
  // autoplay so nothing can start a detached element. See stopMediaElement.
  //
  // Only once the element has actually left the document: StrictMode's dev-only
  // effect replay runs this cleanup on a still-mounted player, and tearing that
  // down would kill playback. A real unmount has already detached it by the
  // time passive cleanups run.
  useEffect(() => {
    const el = videoRef.current;
    return () => {
      if (!el?.isConnected) stopMediaElement(el);
    };
  }, []);

  useEffect(() => {
    onMediaElement?.(videoRef.current);
    return () => onMediaElement?.(null);
  }, [onMediaElement]);

  // Auto-switch between video and audio based on page visibility (iOS background playback)
  useEffect(() => {
    // Only enable this feature if both video and audio sources are available
    if (!hasVideo || !hasAudio) return;

    const handleVisibilityChange = () => {
      if (
        document.hidden &&
        mediaType === 'video' &&
        videoRef.current &&
        !videoRef.current.paused
      ) {
        // Page is being backgrounded while video is playing - switch to audio
        setSavedPosition(videoRef.current.currentTime);
        setSavedPlayState(true);
        autoSwitchedToAudioRef.current = true;
        setMediaType('audio');
      } else if (
        !document.hidden &&
        mediaType === 'audio' &&
        autoSwitchedToAudioRef.current
      ) {
        // Page is becoming visible and we previously auto-switched - switch back to video
        if (videoRef.current) {
          setSavedPosition(videoRef.current.currentTime);
          setSavedPlayState(!videoRef.current.paused);
        }
        autoSwitchedToAudioRef.current = false;
        setMediaType('video');
      }
    };

    document.addEventListener('visibilitychange', handleVisibilityChange);
    return () =>
      document.removeEventListener('visibilitychange', handleVisibilityChange);
  }, [hasVideo, hasAudio, mediaType]);

  // Media Session API for lock screen controls
  useEffect(() => {
    if (!('mediaSession' in navigator)) return;

    navigator.mediaSession.setActionHandler('play', () => {
      if (videoRef.current) playMedia(videoRef.current);
    });
    navigator.mediaSession.setActionHandler('pause', () => {
      videoRef.current?.pause();
    });
    navigator.mediaSession.setActionHandler('seekforward', () => {
      if (videoRef.current) {
        videoRef.current.currentTime = Math.min(
          videoRef.current.duration || 0,
          videoRef.current.currentTime + BUTTON_SEEK_SECONDS,
        );
      }
    });
    navigator.mediaSession.setActionHandler('seekbackward', () => {
      if (videoRef.current) {
        videoRef.current.currentTime = Math.max(
          0,
          videoRef.current.currentTime - BUTTON_SEEK_SECONDS,
        );
      }
    });

    return () => {
      navigator.mediaSession.setActionHandler('play', null);
      navigator.mediaSession.setActionHandler('pause', null);
      navigator.mediaSession.setActionHandler('seekforward', null);
      navigator.mediaSession.setActionHandler('seekbackward', null);
    };
  }, []);

  // Seek to initial timestamp from URL hash
  useEffect(() => {
    if (!videoRef.current || initialTimestamp === undefined) {
      return;
    }

    const videoElement = videoRef.current;
    let hasSeekCompleted = false;

    const seekToTimestamp = () => {
      if (hasSeekCompleted) return;

      // Check if we can seek (readyState >= HAVE_METADATA)
      if (videoElement.readyState >= 1) {
        videoElement.currentTime = initialTimestamp;
        hasSeekCompleted = true;
      }
    };

    // Try immediately in case metadata is already loaded
    seekToTimestamp();

    // Also listen for these events in case metadata isn't loaded yet
    const ac = new AbortController();
    videoElement.addEventListener('loadedmetadata', seekToTimestamp, ac);

    return () => {
      ac.abort();
    };
  }, [initialTimestamp]);

  // Restore position and play state when source changes
  // TODO: can this be done with renditions?
  useEffect(() => {
    if (!videoRef.current || savedPosition === 0) {
      return;
    }

    const videoElement = videoRef.current;

    const handleLoadedMetadata = () => {
      videoElement.currentTime = savedPosition;
      if (savedPlayState) {
        videoElement.play().catch((error) => {
          console.error('[Player] Error resuming playback', error);
        });
      }
    };

    videoElement.addEventListener('loadedmetadata', handleLoadedMetadata);

    return () => {
      videoElement.removeEventListener('loadedmetadata', handleLoadedMetadata);
    };
  }, [savedPosition, savedPlayState]);

  // Preserve playback position when the source URL swaps underneath us — most
  // importantly the live→VOD handoff, where `mediaSource` changes from Mux's
  // live HLS to our CDN master once the recording is imported. Without this the
  // element reloads and resets to t=0, yanking the viewer back to the start.
  const sourceInitializedRef = useRef(false);
  useEffect(() => {
    const videoElement = videoRef.current;
    if (!videoElement) return;
    // Skip the initial mount (initialTimestamp/savedPosition handle that).
    if (!sourceInitializedRef.current) {
      sourceInitializedRef.current = true;
      return;
    }
    // Captured before the new source loads (currentTime hasn't reset yet).
    const resumeAt = videoElement.currentTime;
    const wasPlaying = !videoElement.paused;
    if (resumeAt <= 0) return;

    const handleLoaded = () => {
      try {
        videoElement.currentTime = resumeAt;
        if (wasPlaying) {
          videoElement.play().catch(() => {});
        }
      } catch {
        // ignore — seeking can throw if the element isn't ready
      }
    };

    videoElement.addEventListener('loadedmetadata', handleLoaded, {
      once: true,
    });
    return () => {
      videoElement.removeEventListener('loadedmetadata', handleLoaded);
    };
  }, [currentSource]);

  // Before the effect that reports it, so that on unmount the last moments are
  // in by then.
  useEffect(() => {
    const videoElement = videoRef.current;
    if (!videoElement || !hasSource) return;
    const track = () => {
      if (videoElement.seeking) tracker.jump();
      else tracker.moveTo(videoElement.currentTime, isLive);
    };
    const jump = () => tracker.jump();
    videoElement.addEventListener('timeupdate', track);
    videoElement.addEventListener('playing', track);
    videoElement.addEventListener('seeking', jump);
    videoElement.addEventListener('emptied', jump);
    return () => {
      track();
      videoElement.removeEventListener('timeupdate', track);
      videoElement.removeEventListener('playing', track);
      videoElement.removeEventListener('seeking', jump);
      videoElement.removeEventListener('emptied', jump);
    };
  }, [hasSource, isLive, tracker]);

  useEffect(() => {
    if (!videoRef.current || !hasSource) {
      return;
    }

    const videoElement = videoRef.current;

    const handleTimeUpdate = () => {
      $currentTime.set(videoElement.currentTime);
    };

    const handleDurationChange = () => {
      if (videoElement.duration && Number.isFinite(videoElement.duration)) {
        setElementDuration(videoElement.duration);
      }
    };

    const handleEnded = () => {
      onVideoEnded?.();
    };

    const cleanSetPlayAt = $setPlayAt.listen((time) => {
      if (time !== null) {
        videoElement.currentTime = time;
      }
    });

    videoElement.addEventListener('timeupdate', handleTimeUpdate);
    videoElement.addEventListener('durationchange', handleDurationChange);
    videoElement.addEventListener('ended', handleEnded);

    let stopped = false;

    async function reportPlayed() {
      const report = tracker.take();
      if (!report) return;
      try {
        await recordViewSeconds({
          uploadRecordId,
          source: embed ? 'EMBED' : 'WEBSITE',
          ...report,
        });
      } catch (error) {
        tracker.putBack(report);
        console.error('[Player] Error recording view seconds', error);
      }
    }

    async function keepReporting() {
      await reportPlayed();
      if (stopped) return;
      reportTimerRef.current = window.setTimeout(keepReporting, 5000);
    }

    reportTimerRef.current = window.setTimeout(keepReporting, 5000);

    // Closing the tab or leaving the site doesn't unmount anything.
    const reportBeforeLeaving = () => {
      if (document.visibilityState === 'hidden') void reportPlayed();
    };
    document.addEventListener('visibilitychange', reportBeforeLeaving);
    window.addEventListener('pagehide', reportPlayed);

    // Cleanup
    return () => {
      document.removeEventListener('visibilitychange', reportBeforeLeaving);
      window.removeEventListener('pagehide', reportPlayed);
      clearTimeout(reportTimerRef.current);
      videoElement.removeEventListener('timeupdate', handleTimeUpdate);
      videoElement.removeEventListener('durationchange', handleDurationChange);
      videoElement.removeEventListener('ended', handleEnded);
      cleanSetPlayAt();
      stopped = true;
      // Report one final time on unmount
      void reportPlayed();
    };
  }, [
    uploadRecordId,
    recordViewSeconds,
    onVideoEnded,
    embed,
    tracker,
    hasSource,
  ]);

  // `timeupdate` comes only about four times a second, which skips short words
  // in the transcript, so follow the time on every frame while playing.
  useEffect(() => {
    const videoElement = videoRef.current;
    if (!videoElement || !hasSource) return;
    let frame = 0;
    const follow = () => {
      if (videoElement.paused) return;
      $frameTime.set(videoElement.currentTime);
      frame = requestAnimationFrame(follow);
    };
    const start = () => {
      cancelAnimationFrame(frame);
      follow();
    };
    start();
    videoElement.addEventListener('playing', start);
    return () => {
      cancelAnimationFrame(frame);
      videoElement.removeEventListener('playing', start);
    };
  }, [hasSource]);

  // Track playback start and streaming resolution in PostHog
  useEffect(() => {
    const videoElement = videoRef.current;
    if (!videoElement) return;

    let hasStarted = false;
    let hlsCleanup: (() => void) | undefined;

    // The hls.js instance, when playing through MSE (null under native HLS).
    const getHls = () => adapterRef.current?.engine ?? null;

    const setupHls = () => {
      if (hlsCleanup || mediaType !== 'video') return;
      const hls = getHls();
      if (!hls) return;

      const onLevelSwitched = (_event: string, data: { level: number }) => {
        const level = hls.levels[data.level];
        if (!level) return;
        posthog.capture('media_quality_changed', {
          upload_record_id: uploadRecordId,
          media_type: 'video',
          height: level.height,
          bitrate: level.bitrate,
        });
      };

      hls.on(Hls.Events.LEVEL_SWITCHED, onLevelSwitched);
      hlsCleanup = () => hls.off(Hls.Events.LEVEL_SWITCHED, onLevelSwitched);
    };

    const onPlay = () => {
      if (hasStarted) return;
      hasStarted = true;
      onPlaybackStart?.();
      if (mediaType === 'video') {
        const hls = getHls();
        const idx = hls?.currentLevel ?? -1;
        const level = idx >= 0 ? hls?.levels[idx] : undefined;
        posthog.capture('media_playback_started', {
          upload_record_id: uploadRecordId,
          media_type: 'video',
          ...(level ? { height: level.height, bitrate: level.bitrate } : {}),
        });
      } else {
        posthog.capture('media_playback_started', {
          upload_record_id: uploadRecordId,
          media_type: 'audio',
        });
      }
    };

    const ac = new AbortController();

    setupHls();
    videoElement.addEventListener('canplay', setupHls, { signal: ac.signal });
    videoElement.addEventListener('play', onPlay, { signal: ac.signal });
    // Playback can already be under way by the time this effect attaches its
    // listener (autoplay starting during the first commit).
    if (!videoElement.paused) onPlay();

    return () => {
      ac.abort();
      hlsCleanup?.();
    };
  }, [uploadRecordId, mediaType, onPlaybackStart]);

  const isVideo = mediaType === 'video';

  // Shared control styling. Sizes, padding and colors match the media-chrome
  // controls this player used before, including media-chrome's keyboard focus
  // ring (an inset 2px blue box-shadow).
  const focusRing =
    'outline-none focus-visible:shadow-[inset_0_0_0_2px_rgb(27_127_204/0.9)]';
  const surface = isVideo
    ? 'border-fancy-pants bg-black/30 backdrop-blur-lg text-[rgb(238_238_238)]'
    : 'bg-transparent text-primary';
  const topButton = cn(
    'flex size-7 cursor-pointer items-center justify-center rounded-lg p-1 group-data-fullscreen:size-10 group-data-fullscreen:p-1.5',
    focusRing,
    surface,
  );
  const seekButton = cn(
    'group/control relative flex size-8 cursor-pointer items-center justify-center rounded-lg group-data-fullscreen:size-12',
    focusRing,
    surface,
  );
  const playButton = cn(
    'group/control relative flex size-12 cursor-pointer items-center justify-center rounded-lg group-data-fullscreen:size-18',
    focusRing,
    surface,
  );
  const timeText = cn(
    'flex text-xs tabular-nums group-data-fullscreen:text-base',
    isVideo ? 'text-white' : 'text-primary',
  );

  return (
    <LcTooltip.Provider>
      <div
        className={cn(
          'relative overflow-hidden',
          !embed && (mini ? 'rounded-lg' : 'rounded-2xl'),
          isVideo && 'bg-black',
          isVideo && videoClassName,
          !isVideo && embed && 'w-full',
          !isVideo &&
            docked &&
            'border-fancy-pants bg-zinc-100 dark:bg-zinc-900',
          mini && 'bg-black',
        )}
      >
        {isLive && currentSource && !mini && (
          <div className="pointer-events-none absolute top-3 left-3 z-10 flex items-center gap-1.5 rounded-md bg-red-600 px-2 py-1 text-xs font-semibold tracking-wide text-white uppercase">
            <span className="size-2 animate-pulse rounded-full bg-white" />
            Live
          </div>
        )}
        {currentSource ? (
          <>
            {!isVideo && !mini && (
              <WaveformBackground
                peaksJsonUrl={peaksJsonUrl}
                currentTime={currentTime}
                lengthSeconds={elementDuration || lengthSeconds || undefined}
              />
            )}
            <MediaPlayer>
              <PlayerSurface
                className={cn(
                  'group relative block outline-none',
                  // Hide the pointer with the idle controls while video plays.
                  isVideo && '[&:not([data-controls-visible])]:cursor-none',
                )}
                style={{
                  width:
                    (!isVideo || embed) && !mini ? '100%' : `${videoWidth}px`,
                  height: embed
                    ? '100%'
                    : !isVideo && !mini
                      ? `${docked ? DOCKED_AUDIO_PLAYER_HEIGHT : AUDIO_PLAYER_HEIGHT}px`
                      : `${videoHeight}px`,
                }}
              >
                <HlsJsVideo
                  ref={videoRef}
                  mediaRef={adapterRef}
                  src={currentSource}
                  // Tell the player whether this is a live (DVR) stream so the
                  // live button and timeline follow the live window instead of
                  // a fixed on-demand duration.
                  streamType={isLive ? 'live' : 'on-demand'}
                  preload="metadata"
                  poster={isVideo ? posterThumbnailUrl || undefined : undefined}
                  playsInline
                  autoPlay={autoplay}
                  className={cn(
                    'block size-full',
                    isVideo
                      ? 'bg-black'
                      : 'bg-linear-to-t from-gray-100 to-gray-400/0 to-50% dark:from-gray-900 dark:to-gray-900/0',
                  )}
                  // The element's own fallback link, shown only by browsers that
                  // can't play video at all, isn't wanted inside our layout.
                  fallback={null}
                >
                  {/* Read by the time slider's thumbnail preview. */}
                  {isVideo && storyboardUrl ? (
                    <track
                      kind="metadata"
                      label="thumbnails"
                      src={storyboardUrl}
                      default
                    />
                  ) : null}
                  {isVideo
                    ? captionTracks?.map((track) => (
                        <track
                          key={track.src}
                          kind="subtitles"
                          src={track.src}
                          srcLang={track.srclang}
                          label={track.label}
                        />
                      ))
                    : null}
                </HlsJsVideo>

                <Controls.Root visibility={isVideo ? 'auto' : 'always'}>
                  <Controls.Content
                    className={cn(
                      'pointer-events-none absolute inset-0 flex flex-col transition-opacity duration-300',
                      isVideo && 'not-data-visible:opacity-0',
                      // Hidden rather than unmounted so the controls don't have
                      // to re-associate with the player on every expand.
                      mini && 'hidden',
                    )}
                    style={CONTROL_FONT}
                  >
                    <div
                      className={cn(
                        'pointer-events-auto flex h-16 px-3 pt-3 group-data-fullscreen:h-24 group-data-fullscreen:px-6 group-data-fullscreen:pt-6',
                        showToggle || embed ? 'justify-between' : 'justify-end',
                        showToggle && 'group-data-fullscreen:justify-end',
                        isVideo &&
                          'bg-linear-to-b from-gray-950/70 to-transparent',
                      )}
                    >
                      {showToggle ? (
                        <div className="group-data-fullscreen:hidden">
                          <MediaSwitcher
                            value={mediaType}
                            onValueChange={(value) => {
                              if (value && videoRef.current) {
                                // Save current position and play state
                                setSavedPosition(videoRef.current.currentTime);
                                setSavedPlayState(!videoRef.current.paused);
                                // Clear auto-switch flag since user manually switched
                                autoSwitchedToAudioRef.current = false;
                                setMediaType(value);
                              }
                            }}
                          />
                        </div>
                      ) : embed ? (
                        <a
                          href={`https://lets.church/media/${uploadRecordId}`}
                          target="_blank"
                          rel="noopener"
                          className="flex items-start"
                        >
                          <Logo variant="light" />
                        </a>
                      ) : null}
                      <div className="flex items-start gap-2.5 group-data-fullscreen:gap-4">
                        {isVideo ? (
                          <CaptionsCycleButton className={topButton} />
                        ) : null}
                        <MuteButton
                          className={topButton}
                          render={(props, state) => (
                            <LcTooltip
                              content="Mute"
                              side="bottom"
                              render={
                                <button type="button" {...props}>
                                  <VolumeIcon level={state.volumeLevel} />
                                </button>
                              }
                            />
                          )}
                        />
                        <PlaybackRateButton
                          rates={PLAYBACK_RATES}
                          className={cn(
                            topButton,
                            'w-auto min-w-[5ch] text-sm/6 font-bold',
                          )}
                          render={(props, state) => (
                            <LcTooltip
                              content="Playback Rate"
                              side="bottom"
                              render={
                                <button type="button" {...props}>
                                  {state.rate}x
                                </button>
                              }
                            />
                          )}
                        />
                        {isVideo ? (
                          <>
                            <PiPButton
                              className={cn(topButton, 'data-hidden:hidden')}
                              render={(props) => (
                                <LcTooltip
                                  content="Picture in Picture"
                                  side="bottom"
                                  render={
                                    <button type="button" {...props}>
                                      <PipIcon />
                                    </button>
                                  }
                                />
                              )}
                            />
                            <FullscreenButton
                              className={cn(topButton, 'data-hidden:hidden')}
                              render={(props, state) => (
                                <LcTooltip
                                  content="Fullscreen"
                                  side="bottom"
                                  render={
                                    <button type="button" {...props}>
                                      <FullscreenIcon
                                        fullscreen={state.fullscreen}
                                      />
                                    </button>
                                  }
                                />
                              )}
                            />
                          </>
                        ) : null}
                      </div>
                    </div>

                    {/* Clicking this area plays/pauses (the Gesture below). */}
                    <div className="pointer-events-auto relative flex grow items-center justify-center gap-6 group-data-fullscreen:gap-10">
                      <SeekButton
                        seconds={-BUTTON_SEEK_SECONDS}
                        className={seekButton}
                        render={(props) => (
                          <button type="button" {...props}>
                            <SeekIcon
                              direction="backward"
                              seconds={BUTTON_SEEK_SECONDS}
                            />
                            <ControlTooltip>Seek backward</ControlTooltip>
                          </button>
                        )}
                      />
                      <PlayButton
                        className={playButton}
                        render={(props, state) => (
                          <button type="button" {...props}>
                            {state.paused ? <PlayIcon /> : <PauseIcon />}
                            <ControlTooltip>
                              {state.paused ? 'Play' : 'Pause'}
                            </ControlTooltip>
                          </button>
                        )}
                      />
                      <SeekButton
                        seconds={BUTTON_SEEK_SECONDS}
                        className={seekButton}
                        render={(props) => (
                          <button type="button" {...props}>
                            <SeekIcon
                              direction="forward"
                              seconds={BUTTON_SEEK_SECONDS}
                            />
                            <ControlTooltip>Seek forward</ControlTooltip>
                          </button>
                        )}
                      />
                    </div>

                    <div
                      className={cn(
                        'pointer-events-auto flex h-16 flex-col justify-end gap-1 px-4 pb-4 group-data-fullscreen:h-24 group-data-fullscreen:gap-2 group-data-fullscreen:px-8 group-data-fullscreen:pb-8',
                        isVideo &&
                          'bg-linear-to-t from-gray-950/70 to-transparent',
                      )}
                    >
                      <div className="flex justify-between px-2 font-normal tracking-[-0.2px]">
                        {isLive ? (
                          // Live: a LIVE button (lit at the edge, click to jump
                          // back to live) replaces the meaningless fixed
                          // duration; the range below acts as the DVR scrubber.
                          <LiveButton
                            className={cn(
                              'flex cursor-pointer items-center gap-1 text-xs font-bold group-data-fullscreen:text-base',
                              focusRing,
                              isVideo ? 'text-white' : 'text-primary',
                            )}
                            render={(props, state) => (
                              <button type="button" {...props}>
                                <span
                                  className={cn(
                                    'size-2 rounded-full',
                                    state.liveEdge
                                      ? 'bg-red-600'
                                      : 'bg-[rgb(140_140_140)]',
                                  )}
                                />
                                LIVE
                              </button>
                            )}
                          />
                        ) : (
                          <>
                            <Time.Value
                              type="current"
                              className={timeText}
                              render={renderClockTime}
                            />
                            <Time.Value
                              type="duration"
                              className={timeText}
                              render={renderClockTime}
                            />
                          </>
                        )}
                      </div>

                      {/* 3px in fullscreen too: the media-chrome range this
                          replaces kept an inline 3px height that overrode its
                          fullscreen size. */}
                      <div className="relative h-[3px] w-full">
                        <TimeSlider.Root
                          className={cn(
                            'absolute inset-x-2.5 top-1/2 flex h-5 -translate-y-1/2 cursor-pointer items-center',
                            focusRing,
                          )}
                        >
                          <TimeSlider.Track className="relative h-1 w-full overflow-hidden rounded-[3px] bg-gray-950/20 dark:bg-white/20">
                            <TimeSlider.Buffer className="absolute inset-y-0 left-0 w-(--media-slider-buffer) bg-white/40" />
                            <TimeSlider.Fill className="bg-brand/60 absolute inset-y-0 left-0 w-(--media-slider-fill)" />
                          </TimeSlider.Track>
                          <TimeSlider.Thumb className="bg-brand absolute top-1/2 left-(--media-slider-fill) size-[7px] -translate-1/2 rounded-[6px] bg-[linear-gradient(45deg,--alpha(var(--color-brand)/0%)_50%,var(--color-indigo-300)_100%)] shadow-[0_1px_6px_0_--alpha(var(--color-black)/50%),0_2px_12px_0_var(--color-brand)]" />
                          {/* The time under the pointer, as media-chrome showed it.
                              Preview centers itself on the pointer and keeps
                              within the slider's bounds. */}
                          <TimeSlider.Preview
                            overflow="clamp"
                            className="pointer-events-none invisible absolute bottom-[16.5px] flex flex-col items-center opacity-0 transition-[visibility,opacity] duration-250 data-pointing:visible data-pointing:opacity-100 data-pointing:delay-250 data-pointing:duration-500"
                          >
                            {/* The storyboard frame under the pointer; hidden
                                (data-hidden) when there's no storyboard, which
                                leaves just the time, as before. */}
                            <Slider.Thumbnail.Root className="mb-[5px] max-w-40 overflow-hidden rounded-[4px] bg-[rgb(20_20_30/0.7)] shadow-[0_0_4px_rgb(0_0_0/0.2)] data-hidden:hidden">
                              <Slider.Thumbnail.Image className="block" />
                            </Slider.Thumbnail.Root>
                            <TimeSlider.Value
                              type="pointer"
                              format={formatClockTime}
                              className="rounded-[4px] bg-[rgb(20_20_30/0.7)] px-[9px] py-[3.5px] text-[13px]/[17px] text-[rgb(238_238_238)] tabular-nums"
                            />
                            <span
                              aria-hidden="true"
                              className="h-[5px] w-3 bg-[rgb(20_20_30/0.7)] [clip-path:polygon(0_0,100%_0,50%_100%)]"
                            />
                          </TimeSlider.Preview>
                        </TimeSlider.Root>
                      </div>
                    </div>
                  </Controls.Content>
                </Controls.Root>

                {/* Click/tap the picture to play or pause. Off in the mini
                    player, which brings its own controls. */}
                <Gesture type="tap" action="togglePaused" disabled={mini} />

                {/* YouTube-style J/K/L anywhere on the page, plus media-chrome's
                    shortcuts while the player has focus. */}
                <Hotkey keys="k" action="togglePaused" target="document" />
                <Hotkey
                  keys="j"
                  action="seekStep"
                  value={-KEY_SEEK_SECONDS}
                  target="document"
                />
                <Hotkey
                  keys="l"
                  action="seekStep"
                  value={KEY_SEEK_SECONDS}
                  target="document"
                />
                <Hotkey keys="Space" action="togglePaused" />
                <Hotkey keys="m" action="toggleMuted" />
                <Hotkey keys="f" action="toggleFullscreen" />
                <Hotkey
                  keys="ArrowLeft"
                  action="seekStep"
                  value={-KEY_SEEK_SECONDS}
                />
                <Hotkey
                  keys="ArrowRight"
                  action="seekStep"
                  value={KEY_SEEK_SECONDS}
                />

                {/* Seek feedback for the keyboard seeks above. */}
                <SeekIndicator.Root
                  closeDelay={500}
                  className="pointer-events-none absolute inset-0"
                  render={(props, state) => (
                    <div {...props} aria-hidden="true">
                      {state.direction ? (
                        <div
                          className={cn(
                            'absolute top-1/2 flex size-16 -translate-1/2 animate-ping items-center justify-center rounded-full bg-black/50',
                            state.direction === 'backward'
                              ? 'left-1/4'
                              : 'left-3/4',
                          )}
                        >
                          {state.direction === 'backward' ? (
                            <IconRewindBackward10 className="size-8 text-white" />
                          ) : (
                            <IconRewindForward10 className="size-8 text-white" />
                          )}
                        </div>
                      ) : null}
                    </div>
                  )}
                />
              </PlayerSurface>
            </MediaPlayer>

            {mini && !isVideo && posterThumbnailUrl ? (
              <img
                src={posterThumbnailUrl}
                alt=""
                className="pointer-events-none absolute inset-0 size-full object-cover"
              />
            ) : null}
          </>
        ) : (
          <div className="flex size-full items-center justify-center">
            <p className="text-sm text-zinc-400">No media available</p>
          </div>
        )}
      </div>
    </LcTooltip.Provider>
  );
}
