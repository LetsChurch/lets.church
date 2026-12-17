export type PlayReport = {
  /** Whole seconds of a recording, both ends included. */
  ranges: Array<{ start: number; end: number }>;
  liveSeconds: number;
};

// As many as the server takes in one report.
const MAX_RANGES = 1000;

/**
 * Keeps what has played since the last report. An element's own `played` can't
 * tell: it covers everything since it loaded, so it doesn't show a part being
 * played again, and sending it whole would count a tab left open overnight as
 * having been watched again the next day.
 */
export class PlayTracker {
  #last: number | null = null;
  #seconds = new Set<number>();
  #live = 0;

  /** Playback got to `position`, from the last one given if there is one. */
  moveTo(position: number, isLive: boolean) {
    const last = this.#last;
    this.#last = position;
    if (last === null || position <= last) return;
    if (isLive) {
      // Positions in a live stream keep moving, so only how long counts.
      this.#live += position - last;
      return;
    }
    // A second counts once its middle has played, so that skipping around
    // doesn't add up to more seconds than were played.
    for (let s = Math.ceil(last - 0.5); s + 0.5 < position; s++) {
      this.#seconds.add(s);
    }
  }

  /** The next position won't have been reached by playing. */
  jump() {
    this.#last = null;
  }

  /** What to report, if anything. If that fails, `putBack` keeps it for later. */
  take(): PlayReport | null {
    const ranges: PlayReport['ranges'] = [];
    for (const s of [...this.#seconds].sort((a, b) => a - b)) {
      const range = ranges.at(-1);
      if (range?.end === s - 1) range.end = s;
      else if (ranges.length < MAX_RANGES) ranges.push({ start: s, end: s });
      else break;
      this.#seconds.delete(s);
    }
    const liveSeconds = Math.floor(this.#live);
    this.#live -= liveSeconds;
    return ranges.length > 0 || liveSeconds > 0
      ? { ranges, liveSeconds }
      : null;
  }

  putBack({ ranges, liveSeconds }: PlayReport) {
    for (const { start, end } of ranges) {
      for (let s = start; s <= end; s++) this.#seconds.add(s);
    }
    this.#live += liveSeconds;
  }
}
