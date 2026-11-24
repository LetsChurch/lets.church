import { describe, expect, test } from 'vitest';

import {
  calculateLayout,
  type CalculateLayoutParams,
} from './use-video-layout';

// The defaults useVideoLayout passes, for a 16:9 video.
const base: Omit<CalculateLayoutParams, 'vw' | 'vh'> = {
  aspectWidth: 1920,
  aspectHeight: 1080,
  minVisibleHeight: 200,
  headerHeight: 64,
  contentMargins: 32,
  chromeBelow: 120,
  transcriptSidebarWidth: 368,
  gap: 16,
  pageSidebarCollapsed: false,
  isAudio: false,
  hasSidebar: true,
};

describe('calculateLayout', () => {
  test.each([320, 360, 375, 390, 430])(
    'never makes the video wider than a %ipx phone',
    (vw) => {
      const layout = calculateLayout({ ...base, vw, vh: 800 });
      expect(layout.showSidebar).toBe(false);
      expect(layout.videoWidth).toBeLessThanOrEqual(vw - base.contentMargins);
      expect(layout.containerWidth).toBeLessThanOrEqual(
        vw - base.contentMargins,
      );
    },
  );

  test('keeps the 16:9 shape when the width is capped', () => {
    const layout = calculateLayout({ ...base, vw: 360, vh: 800 });
    expect(layout.videoWidth).toBe(328);
    expect(layout.videoHeight).toBe(185);
  });

  test('still applies the height floor when the width allows it', () => {
    // A short, wide window: the floor (200px) fits within the width.
    const layout = calculateLayout({ ...base, vw: 1200, vh: 300 });
    expect(layout.videoHeight).toBe(200);
  });

  test('desktop layout is unchanged', () => {
    expect(calculateLayout({ ...base, vw: 1440, vh: 900 })).toEqual({
      videoWidth: 824,
      videoHeight: 464,
      containerWidth: 824,
      showSidebar: true,
    });
  });
});
