import { z } from 'zod';

import { kernel } from './kernel';
import type { BrowserProvider } from './provider';

const PROVIDERS = { kernel } satisfies Record<string, BrowserProvider>;

const { BROWSER_PROVIDER } = z
  .object({
    BROWSER_PROVIDER: z
      .enum(Object.keys(PROVIDERS) as [keyof typeof PROVIDERS])
      .default('kernel'),
  })
  .parse(process.env);

/** The hosted browser this environment uses, or null without credentials. */
export function hostedBrowserProvider(): BrowserProvider | null {
  const provider = PROVIDERS[BROWSER_PROVIDER];
  return provider.isConfigured() ? provider : null;
}
