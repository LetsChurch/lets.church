/// <reference types="vitest/config" />

import path from 'node:path';

import posthogSourcemaps from '@posthog/rollup-plugin';
import { storybookTest } from '@storybook/addon-vitest/vitest-plugin';
import tailwindcss from '@tailwindcss/vite';
import { tanstackStart } from '@tanstack/react-start/plugin/vite';
import viteReact from '@vitejs/plugin-react';
import { playwright } from '@vitest/browser-playwright';
import { nitro } from 'nitro/vite';
import { defineConfig, type Plugin } from 'vite';

// Security response headers applied to every route by Nitro's routeRules (only
// in the built server — the Vite dev server doesn't run Nitro, so localhost dev
// is unaffected and `upgrade-insecure-requests` never fights http://localhost).
//
// The CSP is intentionally a *hardening* policy (framing + injection surface),
// NOT a resource allow-list: we omit default-src/script-src/img-src/connect-src
// so we don't have to enumerate every external origin (Mux, Mapbox, the media
// CDN, image hosts) and risk breaking them. `frame-ancestors 'self'` supersedes
// X-Frame-Options in modern browsers, and is relaxed per-route for /embed/**.
//
// Permissions-Policy keeps the features the app actually uses enabled for its
// own origin — geolocation (proximity church search), autoplay/fullscreen/
// picture-in-picture (the media player) — and disables everything else.
const securityHeaders: Record<string, string> = {
  'Strict-Transport-Security': 'max-age=63072000; includeSubDomains; preload',
  'X-Content-Type-Options': 'nosniff',
  'Referrer-Policy': 'strict-origin-when-cross-origin',
  'X-Frame-Options': 'SAMEORIGIN',
  'Permissions-Policy':
    'accelerometer=(), autoplay=(self), camera=(), display-capture=(), encrypted-media=(self), fullscreen=(self), geolocation=(self), gyroscope=(), magnetometer=(), microphone=(), midi=(), payment=(), picture-in-picture=(self), usb=()',
  'Content-Security-Policy':
    "frame-ancestors 'self'; object-src 'none'; base-uri 'self'; upgrade-insecure-requests",
};

// Embed routes are meant to be iframed by third-party sites. Widen
// frame-ancestors so browsers allow cross-origin framing; because a
// frame-ancestors directive is present, browsers ignore the inherited
// X-Frame-Options: SAMEORIGIN (CSP Level 2 supersedes X-Frame-Options).
const embedSecurityHeaders: Record<string, string> = {
  'Content-Security-Policy':
    "frame-ancestors *; object-src 'none'; base-uri 'self'; upgrade-insecure-requests",
};

// Server-only packages kept out of the SSR bundle: native modules, and packages
// that read their own files at runtime (uglify-js via html-minifier, pino's
// transport workers). Vite's ssr.external leaves them as bare imports and
// Nitro's traceDeps copies them into .output/server/node_modules; Nitro v3
// bundles everything else. Nitro resolves and traces these from web's own
// node_modules, so any that are imported here only through a workspace package
// (pino via @letschurch/util, mjml/html-minifier via @letschurch/temporal) must
// also be declared in web's package.json. @temporalio/client is traced but not
// listed as external: src/temporal/index.ts loads it through createRequire,
// which the bundler can't see.
const serverExternals = [
  '@node-rs/xxhash',
  // Its PDF engine (@react-pdf/pdfkit) loads standard fonts through package
  // `imports` subpaths (#standard-fonts/…) that break once bundled.
  '@react-pdf/renderer',
  // Its certificate library (@peculiar/x509) needs the reflect-metadata
  // polyfill loaded before tsyringe, an order bundling doesn't keep: every
  // request then fails.
  '@simplewebauthn/server',
  'argon2',
  'blurhash',
  'execa',
  'html-minifier',
  'mime',
  'mjml',
  'mkdirp',
  'nodemailer',
  'pino',
  'pino-pretty',
  'playwright',
  'rimraf',
  'sharp',
  'stripe',
  'subtitle',
];

// Uploads the browser bundle's source maps to PostHog error tracking, so its
// exception stack traces show the real source. The plugin tags every chunk with
// an id the uploaded map is keyed by, writes hidden maps (no sourceMappingURL)
// and deletes them after upload, so they never ship. Only the production image
// build sets POSTHOG_PROJECT_ID, and HOG_PERSONAL_API_KEY from a Docker build
// secret (see the Dockerfile); other builds leave the plugin and source maps
// out. With a project id but no key, hog warns, the maps are deleted and the
// build carries on. Client only: server errors don't go to PostHog, and the
// plugin's own `config` hook would turn on source maps for the SSR and Nitro
// builds too, so it is dropped and the client's are set below.
const posthogProjectId = process.env.POSTHOG_PROJECT_ID || undefined;

function posthogClientSourcemaps(projectId: string): Plugin {
  const { config: _config, ...plugin } = posthogSourcemaps({
    projectId,
    host: 'https://us.i.posthog.com',
    sourcemaps: {
      releaseName: 'web',
      releaseVersion: process.env.GIT_SHA || undefined,
      // A PostHog outage or bad credentials shouldn't block a deploy: hog's
      // error is logged and the maps are deleted, so none ship either way.
      failOnError: false,
    },
  });
  return {
    ...plugin,
    apply: 'build',
    applyToEnvironment: (env) => env.name === 'client',
  };
}

// More info at: https://storybook.js.org/docs/next/writing-tests/integrations/vitest-addon
export default defineConfig((_config) => ({
  server: {
    port: 3000,
    // Allow the in-compose-network service hostname so other dev containers can
    // reach http://web:3000 without Vite's dev-server host check rejecting them —
    // e.g. the oidc-client example's back-channel calls and the mux-webhooks
    // forwarder POSTing to /webhooks/mux. Dev stacks share one Docker network,
    // so each stack reaches its own web container as `web.<worktree>.internal`
    // (see docs/worktrees.md). `*.localhost` (the HTTPS router) is allowed by
    // default.
    allowedHosts: ['web', '.internal'],
  },
  resolve: {
    tsconfigPaths: true,
  },
  plugins: [
    tanstackStart(),
    // Vitest 5 shares one Vite server across projects, where Nitro's dev hook
    // evaluates the SSR entry and crashes on React's CJS entry. Tests never need
    // the server build, so leave Nitro out under Vitest.
    ...(process.env.VITEST
      ? []
      : [
          nitro({
            preset: 'node-server',
            routeRules: {
              '/**': { headers: securityHeaders },
              '/embed/**': { headers: embedSecurityHeaders },
            },
            // Missing build assets must 404 without the year-long immutable
            // cache header, or the CDN caches the 404 (see the handler).
            handlers: [
              {
                route: '/assets/**',
                handler: './src/nitro/missing-asset.ts',
              },
            ],
            traceDeps: [
              ...serverExternals,
              '@temporalio/client',
              // Copied whole: it loads its standard fonts through a dynamic
              // subpath the tracer can't follow (react-pdf study guides).
              'pdfkit*',
            ],
          }),
        ]),
    viteReact(),
    tailwindcss(),
    ...(posthogProjectId && !process.env.VITEST
      ? [posthogClientSourcemaps(posthogProjectId)]
      : []),
  ],
  ...(posthogProjectId && {
    environments: {
      // Hidden: uploaded to PostHog and deleted, never served.
      client: { build: { sourcemap: 'hidden' } },
    },
  }),
  ssr: {
    noExternal: ['@tanstack/react-start', '@tanstack/react-router'],
    external: serverExternals,
  },
  test: {
    projects: [
      {
        extends: true,
        test: {
          name: 'unit',
          include: ['src/**/*.test.ts', 'src/**/*.test.tsx'],
          // The oracle files' framework must use this runner's Vitest; see
          // vitest.oracle.config.ts.
          server: { deps: { inline: ['@tanstack/oracles'] } },
        },
      },
      {
        extends: true,
        plugins: [
          // The plugin will run tests for the stories defined in your Storybook config
          // See options at: https://storybook.js.org/docs/next/writing-tests/integrations/vitest-addon#storybooktest
          storybookTest({
            configDir: path.join(import.meta.dirname, '.storybook'),
          }),
        ],
        test: {
          name: 'storybook',
          browser: {
            enabled: true,
            headless: true,
            provider: playwright(),
            instances: [
              {
                browser: 'chromium',
              },
            ],
          },
          setupFiles: ['.storybook/vitest.setup.ts'],
        },
      },
    ],
  },
}));
