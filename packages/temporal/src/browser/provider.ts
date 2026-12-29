/**
 * A hosted browser vendor. Everything vendor-specific lives behind this: a
 * provider only starts a browser and says where its CDP endpoint is, and the
 * rest of the code drives it with Playwright. To switch vendors, add a module
 * like kernel.ts, list it in index.ts, and set BROWSER_PROVIDER.
 *
 * Browsers must run on the vendor's network, never ours: they open URLs that
 * strangers submit (docs/security.md §2).
 */
export type BrowserProvider = {
  id: string;
  /** False when this environment has no credentials for the vendor. */
  isConfigured: () => boolean;
  open: (options: OpenBrowserOptions) => Promise<HostedBrowser>;
};

export type OpenBrowserOptions = {
  /**
   * How long the vendor may leave the browser running once nothing is using
   * it, in case we die before closing it.
   */
  idleTimeoutSeconds: number;
  signal?: AbortSignal;
};

export type HostedBrowser = {
  /** Carries credentials for most vendors: never log it. */
  cdpUrl: string;
  /** Ends the vendor's session, and its billing. */
  close: () => Promise<void>;
};
