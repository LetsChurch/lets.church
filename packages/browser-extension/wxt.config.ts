import tailwindcss from '@tailwindcss/vite';
import { defineConfig } from 'wxt';

// Which Let's Church to talk to. Production by default; point a dev build at
// the local stack with `WXT_LC_URL=http://localhost:4000 pnpm dev`.
const DEFAULT_LC_URL = 'https://lets.church';

// Public key that pins the Chrome extension ID for builds against a dev stack
// (hnamoncpeecambbfkndpejjhlkbgooei), so sign-in's redirect URI
// (https://<id>.chromiumapp.org/) is known in advance and listed as the dev
// default of the `lets.church-mirror` OIDC client. It's a public key; the
// private half isn't needed for unpacked builds and isn't kept. Production
// builds leave it out and get their Chrome Web Store ID.
const DEV_CHROME_KEY =
  'MIIBIjANBgkqhkiG9w0BAQEFAAOCAQ8AMIIBCgKCAQEA063R8uf4FPcKluEDPbjf58iJzbg5XjgIkZwjNIYGmk+PAHPI9wZTmgMeNHdkuz0DLG57B1UVOJ+HUAtdaT38SK/va346jGXb9bubGppUdB5tmDVYJfTp0ET/d//xldLaJUkIfbsEq7dwj6hpTMLvPpHn6sEUnpzqUPDiuJGxjec8AIdy0dTWwa1ku2+/fspNZIA5jp6uLFELEJSsMp5BULT5qIh7uimBcQxbOA6X/xecLmdkcKPPrx1EKUlOpPv/XgNHW/t5YY3DjHRMm6dDj3EgTgjH0YleS3ho7FC1k3q1fsaChaeNe/XFqKpI2I4cSHfCGl5VKNxdvTr/OcscAwIDAQAB';

export default defineConfig({
  srcDir: 'src',
  modules: ['@wxt-dev/module-react'],
  vite: () => ({
    plugins: [tailwindcss()],
  }),
  manifest: ({ browser }) => {
    const lcOrigin = new URL(process.env.WXT_LC_URL || DEFAULT_LC_URL).origin;
    const devStack = lcOrigin !== new URL(DEFAULT_LC_URL).origin;

    return {
      name: "Let's Church Mirror",
      description:
        "Mirror your YouTube videos to Let's Church from YouTube Studio, one at a time or in bulk.",
      // identity: sign-in through lets.church (launchWebAuthFlow).
      permissions: ['storage', 'identity'],
      ...(browser !== 'firefox' && devStack ? { key: DEV_CHROME_KEY } : {}),
      host_permissions: [
        // Sign-in (token endpoint) and the public API.
        `${lcOrigin}/*`,
        // Studio pages we augment, and Studio's own video API.
        'https://studio.youtube.com/*',
        // "Download" on your own videos: www.youtube.com/download_my_video
        // redirects to a media host, observed as rr*---sn-*.c.youtube.com
        // (October 2026) and historically *.googlevideo.com. Without host
        // access the redirect is CORS-blocked.
        'https://www.youtube.com/*',
        'https://*.c.youtube.com/*',
        'https://*.googlevideo.com/*',
        // Video thumbnails (Studio hands out signed i9.ytimg.com URLs, including
        // for private videos).
        'https://*.ytimg.com/*',
      ],
      ...(browser === 'firefox'
        ? {
            browser_specific_settings: {
              gecko: {
                id: 'mirror@lets.church',
                strict_min_version: '128.0',
              },
            },
          }
        : {}),
    };
  },
});
