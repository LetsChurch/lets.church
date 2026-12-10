# Let's Church Mirror (browser extension)

Chrome + Firefox (MV3) extension that adds **"Mirror to Let's Church"** to
YouTube Studio, for one video (edit page) or a selection (Content list). It
downloads the owner's original file through Studio's own **Download** and
uploads it to a Let's Church channel, so it works for Private videos and never
uses yt-dlp.

Built with [WXT](https://wxt.dev) + React + Base UI + Tailwind.

## How it works

```
YouTube Studio tab                      extension                     lets.church
──────────────────                      ─────────                     ───────────
studio.content (shadow-root UI)
  ├─ reads selection / current video
  ├─ get_creator_videos (Studio API) ──▶ title, description, length,
  │                                      publish time, downloadUrl
  └─ Mirror dialog ─── lc:* messages ──▶ background ── /api/v1 ───────▶ GET /me
                                                                        POST …/uploads/find-duplicates
                       queue:enqueue ──▶ storage.local job:<id>
                                         queue page (runner)
                                           ├─ fetch download_my_video (→ *.c.youtube.com)
                                           ├─ POST …/uploads ─────────▶ record + presigned parts
                                           ├─ thumbnail (i9.ytimg.com) ─▶ POST …/thumbnail → PUT → …/thumbnail/complete
                                           ├─ PUT 10 MB parts ────────▶ ingest bucket (S3)
                                           └─ POST …/complete ────────▶ processing workflow
```

- **API**: the public REST API (`docs/api.md`). `src/lib/api.gen.ts` holds its
  types, generated from `packages/web/openapi/api.json` by `pnpm generate:api`;
  `pnpm check` fails when it's stale, so an API change that breaks the
  extension fails its typecheck. Creates send an `idempotencyKey`, and the
  client retries network errors, 5xx and 429.
- **Auth**: OAuth (code + PKCE) against Let's Church's OIDC provider as client
  `lets.church-mirror`, through `identity.launchWebAuthFlow` (`src/lib/auth.ts`).
  **Connect** in the popup or the Mirror dialog; if you're signed in on the
  site it completes without a prompt. Tokens live in `storage.local`;
  **Disconnect** forgets them and revokes the grant on the server. See `docs/security.md` → "Browser extension
  clients".
- **Studio data** comes from Studio's internal `creator/get_creator_videos`
  API, called from the content script with Studio's own config (`ytcfg`) and a
  `SAPISIDHASH` header. It is undocumented; everything that knows its shape is
  in `src/lib/studio-api.ts`, and DOM selectors are in `src/lib/studio-dom.ts`.
  If Studio changes, those two files are where to look.
- **Transfers run in the queue tab**, one video at a time, streaming the
  download into parts (never holding the whole file). Service workers / event
  pages can be suspended mid-download; a tab can't, and it shows progress.
  Downloads without a `Content-Length` are spooled to OPFS first. Studio's
  download redirects to a YouTube media host (`rr*---sn-*.c.youtube.com`, or
  `*.googlevideo.com`); those need host permissions, or the redirect is
  CORS-blocked. Download links
  expire, so before each job the queue asks any open Studio tab for a fresh one.
- **Thumbnails** are mirrored too: the largest one Studio lists (signed
  `i9.ytimg.com` URL, up to 1920×1080, private videos included) uploads as the
  Let's Church upload's custom thumbnail before the video is finalized (the
  server only accepts it for a still-pending mirror). It's best-effort: if it
  fails, the job shows a warning and the video still mirrors with generated
  thumbnails.
- **Duplicates** are matched heuristically on title, publish date, duration and
  original filename (`packages/web/src/util/mirror-duplicates.ts`). Certain
  matches are unticked in the dialog; possible ones are flagged.
- Closing the queue tab cancels in-flight uploads; reopening it re-queues them
  from the start (their server-side records are aborted).

## Development

```sh
pnpm install                      # runs `wxt prepare`
WXT_LC_URL=http://localhost:4000 pnpm dev            # Chrome, against local stack
WXT_LC_URL=http://localhost:4000 pnpm dev:firefox    # Firefox
pnpm test                         # vitest (pure helpers)
pnpm check                        # tsc + oxlint + oxfmt
```

`WXT_LC_URL` defaults to `https://lets.church`; it sets both the API base URL
and the extension's host permission.

Sign-in needs the build's redirect URI registered on the server
(`OIDC_CLIENT_LETS_CHURCH_MIRROR_REDIRECT_URIS`, exact match). Builds against a
dev stack carry a public manifest `key` that pins the Chrome ID to
`hnamoncpeecambbfkndpejjhlkbgooei`, whose URI is the server's dev default, so
Chrome dev builds connect with no setup. For Firefox (or any other ID), open
the popup's **Connection details** and add the URL shown there to that
variable.

After the API changes: `pnpm generate:api`.

To load a build by hand: `pnpm build:chrome` → `chrome://extensions` →
Developer mode → **Load unpacked** → `.output/chrome-mv3`. For Firefox,
`pnpm build:firefox` → `about:debugging` → **Load Temporary Add-on** →
`.output/firefox-mv3/manifest.json`. Firefox treats MV3 host permissions as
opt-in: the popup shows **Allow access** until they're granted.

Store packages: `pnpm zip` (Chrome Web Store + AMO zips in `.output/`).

The package is excluded from the server Docker build (`.dockerignore`).

## Requirements on the server side

- The user needs `canUpload` (or admin) on the target channel.
- Ingest buckets must allow cross-origin `PUT` and expose `ETag` (see the root
  README's bucket CORS section); extension pages upload parts directly.
