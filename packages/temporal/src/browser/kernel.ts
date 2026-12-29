import Kernel from '@onkernel/sdk';
import { z } from 'zod';

import type { BrowserProvider } from './provider';

const { KERNEL_API_KEY } = z
  .object({
    // docker-compose passes an empty string when it's unset.
    KERNEL_API_KEY: z.string().trim().optional(),
  })
  .parse(process.env);

/** https://www.kernel.sh/docs */
export const kernel: BrowserProvider = {
  id: 'kernel',
  isConfigured: () => Boolean(KERNEL_API_KEY),
  open: async ({ idleTimeoutSeconds, signal }) => {
    const client = new Kernel({ apiKey: KERNEL_API_KEY });
    const browser = await client.browsers.create(
      {
        // Headless costs an eighth of the default, headful.
        headless: true,
        stealth: true,
        timeout_seconds: idleTimeoutSeconds,
      },
      // One quick try: without a browser the research still has web search.
      { signal, timeout: 30_000, maxRetries: 0 },
    );
    return {
      cdpUrl: browser.cdp_ws_url,
      // Not given the signal: a cancelled run still has to stop its browser.
      close: () =>
        client.browsers.deleteByID(browser.session_id, {
          timeout: 10_000,
        }),
    };
  },
};
