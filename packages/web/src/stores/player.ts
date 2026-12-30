import { atom } from 'nanostores';
import { useSyncExternalStore } from 'react';

/** Playback time, a few times a second (the media element's `timeupdate`). */
export const $currentTime = atom<number>(0);

/**
 * Playback time on every frame while playing, for following words, many of
 * which are shorter than the gap between two `$currentTime` updates. Read it in
 * components through `usePlaybackPosition`, so they don't render every frame.
 */
export const $frameTime = atom<number>(0);
// Seeks, resets and background tabs (which get no frames) only report here.
$currentTime.listen((time) => $frameTime.set(time));

const listenToFrameTime = (onChange: () => void) => $frameTime.listen(onChange);

/**
 * What `select` finds at the current playback time, such as the index of the
 * word being said. Checked every frame, but renders only when the result
 * changes, so `select` must be cheap and return a primitive.
 */
export function usePlaybackPosition(select: (time: number) => number): number {
  const getSnapshot = () => select($frameTime.get());
  return useSyncExternalStore(listenToFrameTime, getSnapshot, getSnapshot);
}

// Seek requests for the persistent player. Write through `seekTo`, not `set`:
// an atom ignores a value equal to the one it holds, so seeking to the same
// spot twice (e.g. clicking a citation again after playback moved on) would
// otherwise do nothing.
export const $setPlayAt = atom<number | null>(null);

export function seekTo(seconds: number): void {
  $setPlayAt.set(null);
  $setPlayAt.set(seconds);
}
