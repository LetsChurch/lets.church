/**
 * Stop a media element on unmount so it can't keep emitting audio once React
 * has detached it ("phantom playback").
 *
 * Video.js's media components destroy their playback engine (hls.js) when they
 * unmount, so this is a belt-and-braces guard rather than the only teardown:
 *  - `pause()` stops any playback already in progress;
 *  - removing `autoplay` means nothing can start the detached element later,
 *    even if an engine callback that was already queued fires after unmount.
 */
export function stopMediaElement(el: HTMLMediaElement | null | undefined) {
  if (!el) return;
  el.pause();
  el.removeAttribute('autoplay');
  el.autoplay = false;
}
