import { expect, it } from 'vitest';

import { PlayTracker } from './play-tracker';

it('reports what played since the last report', () => {
  const tracker = new PlayTracker();
  tracker.moveTo(1.2, false);
  expect(tracker.take()).toBeNull();
  tracker.moveTo(3.4, false);
  tracker.moveTo(5.1, false);
  expect(tracker.take()).toEqual({
    ranges: [{ start: 1, end: 4 }],
    liveSeconds: 0,
  });
  // Paused.
  tracker.moveTo(5.1, false);
  expect(tracker.take()).toBeNull();
});

it('leaves out what was skipped, and counts a part played again', () => {
  const tracker = new PlayTracker();
  tracker.moveTo(0, false);
  tracker.moveTo(2, false);
  tracker.take();
  tracker.jump();
  tracker.moveTo(60, false);
  tracker.moveTo(61.5, false);
  tracker.jump();
  tracker.moveTo(0.5, false);
  tracker.moveTo(1.5, false);
  expect(tracker.take()?.ranges).toEqual([
    { start: 0, end: 0 },
    { start: 60, end: 60 },
  ]);
});

it("doesn't add up brief stops to more than was played", () => {
  const tracker = new PlayTracker();
  // Eight stops of half a second, each crossing into another second.
  for (let i = 0; i < 8; i++) {
    tracker.jump();
    tracker.moveTo(i * 30 + 0.7, false);
    tracker.moveTo(i * 30 + 1.2, false);
  }
  expect(tracker.take()).toBeNull();
  // Nine seconds straight through.
  tracker.jump();
  for (let t = 0; t <= 9; t += 0.25) tracker.moveTo(t, false);
  expect(tracker.take()?.ranges).toEqual([{ start: 0, end: 8 }]);
});

it('keeps live time apart, also when the broadcast ends', () => {
  const tracker = new PlayTracker();
  tracker.moveTo(900, true);
  tracker.moveTo(903.6, true);
  expect(tracker.take()).toEqual({ ranges: [], liveSeconds: 3 });
  tracker.moveTo(904.2, true);
  tracker.moveTo(906, false);
  expect(tracker.take()).toEqual({
    ranges: [{ start: 904, end: 905 }],
    liveSeconds: 1,
  });
});

it('reports again what failed to send, once', () => {
  const tracker = new PlayTracker();
  tracker.moveTo(0, true);
  tracker.moveTo(5, true);
  const report = tracker.take();
  // Being sent.
  expect(tracker.take()).toBeNull();
  if (report) tracker.putBack(report);
  expect(tracker.take()).toEqual({ ranges: [], liveSeconds: 5 });
});
