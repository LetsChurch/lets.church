# Security

The principles below are how we keep application-level security from regressing.
Each one is backed by a shared helper that implements it — **follow the
principle, reuse the helper, and keep this document in sync** when you add or
change a control. Don't hand-roll a parallel version of something that already
exists here.

These are defense in depth at the application layer; they complement, not
replace, infrastructure controls (network egress policy, WAF, secret management).

---

## 1. Constrain untrusted input at the boundary

Validate shape, scheme, and size where data enters the system (request schemas),
and **allow-list rather than deny-list**. Reject what you can't positively
classify as safe, as early as possible, so later code can assume a narrow domain.

The admin LLM eval mutation allow-lists `annotationStrategy` to `markdown` or
`span-edits`. The eval-only `runAnnotationEdits` boundary treats model output as
untrusted: bounded JSON envelopes, exact source identity and span matching,
verified word alignment, and the canonical `bibleMetadataSchema` enforce the
accepted domain. A single targeted repair is limited to 128 rejected slots,
128 × 1024 source-context characters and 512 × 1024 repair-input characters.
Valid operations stay locked; replacements preserve Bible reference metadata and
heading titles, and drops require deterministic duplicate or same-reference
coverage authorization. Remaining errors reject the whole batch rather than
returning partial annotations. Diagnostics render as React text, not HTML.
A single complete outer `json` or unlabeled Markdown code fence is removed
before JSON parsing. Surrounding commentary, incomplete fences and extra JSON
documents remain invalid; raw-response size limits and all subsequent validation
still apply.

## 2. Treat any outbound request to a user-influenced destination as SSRF

A URL that a user can influence (directly, via a feed, or via a redirect) must be
assumed hostile. Route such requests through the vetted fetch wrapper that
enforces an http(s) scheme, resolves DNS and blocks internal/loopback/link-local/
metadata ranges, revalidates **every redirect hop**, and **fails closed**. Never
make a bare `fetch` to a user-influenced URL. Tools that do their own networking
(subprocesses, headless browsers) can only be input-validated — rely on egress
network policy for the rest.

Approval research (`docs/approval-research.md`) opens links that anyone can
submit, in a hosted browser (`createPageReader`). The browser runs on the
vendor's network with no access to ours, never on our workers, and each URL
still passes `assertPublicUrl` first. Redirects inside it aren't checked, so a
provider that runs the browser on our own network would need an egress policy.

Feed and batch imports (`importFeed`, CSV `bulkImportMedia`) carry URLs one step
removed from the user: enclosure URLs and artwork come out of a feed or CSV the
user points at. The web app never fetches any of them. The import worker reads
the feed through `safeFetch` (body capped), downloads each media URL through
the same `downloadFromUrl` path as a single-URL import, fetches artwork through
`downloadUrl` (`safeFetch` on every hop, capped at 25 MiB), and fails a feed
whose parsed result is too large for a Temporal payload rather than truncating
it silently.

Media services that fetch our own stored files follow the same idea with a
fixed allow-list instead of a DNS check (see `docs/storage-locations.md`):

- **imgproxy** fetches image originals over plain HTTP from the storage
  locations' public CDN URLs. `IMGPROXY_ALLOWED_SOURCES` restricts it to
  exactly those bases. (During the prod transition it also keeps its S3
  settings and an `s3://<public bucket>/` entry so previously signed image
  URLs keep working; both are removed in the rollout's cleanup step.) imgproxy
  treats each comma-separated entry as an anchored **prefix**, so every entry
  must end in `/` (`https://cdn.example.com` would also admit
  `https://cdn.example.com.evil.test/`), and the value must never be empty or
  contain an empty entry: either one allows every URL. Adding a location means
  appending its `STORAGE_<ID>_PUBLIC_URL` + `/`.
- **The download service** builds its ffmpeg input from the `mediaUrl` claim of
  the HS256 JWT the web app signs, never from a query parameter or other
  request input. It rejects a non-http(s) scheme, userinfo, a query or a
  fragment with 400 before starting ffmpeg (`parseMediaURL` in
  `services/download/main.go`). Only the web app's token signer may choose that
  value, and it takes it from the upload's persisted storage location. A token
  without the claim is rejected.

## 3. Neutralize untrusted data at the point of output

Encode for the **exact sink**: HTML text and HTML _attribute_ contexts have
different escaping needs, so use an escaper that is safe in both. Allow-list URL
schemes before putting a value in an `href`/`src`. Prefer structural rendering
(React nodes, DOM APIs) over building HTML by string concatenation, and sanitize
any generated HTML before injecting it. Assume every stored field is attacker-
controlled.

A cache key is a sink too. Joining request text into one with a separator lets a
request choose parts that spell another request's key, and so plant its result
for everyone. Encode the parts (`JSON.stringify([a, b])`) unless only the last
one is untrusted, and allow-list the ones with known values, like lets.bible's
`translation` (`TRANSLATION_IDS`).

Put every input that shapes the result in the key, too, including one that is
only a hint, such as the `context` that grounds search suggestions or the
`question` that frames a search answer. A client can send any value for it, and
would otherwise choose what everyone else gets for the same query. If an input
is only sometimes used, key on what was used, so requests still share entries.

## 4. Derive authorization from the authenticated principal; never trust client identifiers

Re-check, on **every read and write**, that the caller may see or act on the
resource — using the resource's own state, not the mere existence of a row or a
client-supplied id. Don't let a client choose which resource a write targets
(derive it from the authenticated context and the already-authorized resource).
Don't infer "this user can see it" from a user-scoped join row they were able to
create. Centralize the access predicate so call sites can't drift.

While the server renders a page, its tRPC calls carry the visitor's cookie, and
calls made at the same moment share one request. So each page gets its own client
from `getContext` (`trpc/react.tsx`, in both apps). Never use the module's
`trpcClient` in code that runs during rendering on the server: one visitor's calls
could go out with another's session.

Example: dashboard multipart uploads (`dashboard.channels.createMultipartUpload`
/ `finalizeMultipartUpload`) check the permission for the kind of upload. Media
needs `canEdit`, or `canUpload` on the caller's own record that has no file
yet, so an uploader can't replace someone else's sermon. Editing one upload
(`uploadEditProcedure`: its details, thumbnail, and series/playlist membership)
needs `canEdit`, or `canUpload` on an upload the caller created; channel-wide
changes such as creating a series stay with `canEdit`. A thumbnail upload uses
that same rule. Channel images need channel admin. Finalize reads the target from
the S3 key's `<targetId>/` prefix and checks it in the authorized channel:
channel admin for the channel's own images, and the edit-one-upload rule for
an upload record (the key doesn't say whether it is media or a thumbnail).
`account.finalizeMultipartUpload` and `dashboard.churches.finalizeMultipartUpload`
check the prefix the same way with `multipartKeyTargetId`
(`util/media-multipart.ts`), accepting only the caller's own id or the
authorized church's, so no route finishes an upload another route started
(`dashboard.mirror` checks its own `<uploadId>/` prefix). Members without
`canEdit` are also token-bucket limited when creating upload records and
starting media uploads, since each upload reserves storage for its declared
size (§6).

## 5. Keep secrets out of logs and other sinks

Redact at the logging boundary and never place credentials, tokens, or raw
request input into structured log context. Assume logs are durable and widely
readable.

Error trackers are sinks too. Workers initialize Sentry only through
`initSentry`, which pins an explicit `dataCollection` baseline (no user info,
cookies, bodies, database queries, or GenAI inputs/outputs; identifying headers
and query params denied). Sentry v11 collects all of those when the option is
unset, so never call `Sentry.init` directly or drop the baseline.

## 6. Bound everything the client controls

Cap array lengths, numeric sizes, and any value that drives allocation or
iteration — _before_ allocating or looping — so a single request can't exhaust
memory, CPU, or downstream quotas.

Every anonymous paid-model entry point must spend from the AI budget
(`src/ai/abuse-control.ts`) before provider work or a cache lookup that can miss
into provider work. `studyGuide.request` calls `enforceAiRateLimit` when it
starts a generation (it also spends a site-wide daily cap). The streaming
`search.answer` and `search.digDeeper` procedures charge it for every caller, and
`trpcMaxBodyBytes` (`trpc/body-limits.ts`) caps their request bodies at 96 KiB and
1.25 MiB per batched call instead of the 129 MiB tRPC default. The search helpers
(deep `search.hybridSearch`, `search.searchMeta`, `search.warmEmbed` and
`search.suggestQueries`) charge it in two halves, described next; their bounded
tRPC schemas are the allocation and downstream-quota boundary.

A budget that many clients share is different: charge it only when the cache has
missed, or one client (or a popular question) can use it up and deny everyone a
result that is already cached. Charge the client's own bucket before anything
else, cached or not, then the shared one after a cache miss and before the first
model call. Every miss is charged, so requests that miss together can't all
generate. The search helpers do this with `admitSearchModelRequest`
(`enforceAiClientLimit`, then `enforceAiResourceLimit` through the helper's
`beforeGenerate`), and lets.bible's `/api/answer` with `enforceAnswerClientLimit`
and `enforceAnswerGenerationLimit`. A visitor who leaves mid-answer gets no
refund, or starting and dropping answers would be free; lets.bible finishes and
caches the answer instead, so the spend isn't wasted.

Charge for what the server decides to do, not only for what the client asked. If
the server upgrades a request to costlier work, charge the difference before
that work starts. If that is refused, keep the client's first charge, or deciding
would be free, and make its `Retry-After` cover the whole price. Give a shared
budget's first charge back, since nothing was made for it, and if the shared
budget was what refused, try the full price once: requests that all paid the
first charge at once could otherwise leave none of them the rest. lets.bible does
this for its verse-finder (`enforceAnswerClientUpgrade`,
`enforceAnswerQuestionUpgrade`, `returnAnswerCharge`).

A limit per client can't stop a scraper with thousands of addresses, so the
search itself is bounded too. `searchGate` (`src/util/search-gate.ts`) caps how
many anonymous `search.hybridSearch` calls each web server runs at once, lets a
few wait, and turns away the rest with a 429. `suggestGate` does the same for the
search bar's suggestions. Every search stops when its visitor leaves or one of
its queries fails: `searchForVisitor` cancels its OpenSearch queries, and they
aren't retried. In the browser, a search query needs `trpc: { abortOnUnmount:
true }` to stop when another replaces it.

Per-client limiters key on the trusted client IP, grouped with `clientNetwork`
(`@letschurch/util/request-ip`): an IPv4 address stands for itself, and an IPv6
address for its /64, which one host usually holds whole and could otherwise
rotate through. Never put a raw client IP in a bucket key. A caller may pass a
finer `RateLimitSubject` (via `ctx.rateLimitSubject` → `clientBuckets`) only when
it has **verified** that identity server-side, like the MCP endpoint's signed
sessions — never from an unverified client-supplied value, which would let a
client pick its own bucket. Subjects always stay under a shared per-IP ceiling.

Posting a comment (`media.createComment`) starts a paid moderation screen, so
it is limited per signed-in user (the session's user is the verified subject:
a burst of 10, then one every 30 seconds) under a shared per-IP ceiling ten
times that, through `clientBuckets`.

Every uploaded image starts one too. Uploads of profile and church avatars, and
of any image for a channel, are limited per signed-in user
(`enforceImageUploadLimit`: a burst of 20, then one a minute). Only the editors
of an approved channel are exempt, trusted with its content; anyone can create a
channel, and it isn't approved until a site admin says so. YouTube mirror
thumbnails have their own per-user limit, and imports (`importMedia`) aren't
limited.

Creating a channel or a church starts paid research and emails the site admin
(`docs/approval-research.md`), so the two share one limit per signed-in user
(`enforceCreationLimit`: a burst of 10, then one every 10 minutes) under a
shared per-IP ceiling five times that. Site admins are exempt. One run is
capped at 16 model steps, 8 searches, 12 pages and 8 minutes.

## 7. Validate redirects against your own origin

Only allow same-origin internal navigation targets. Resolve the candidate
against a fixed origin and require the result to stay on it (this catches
backslash and protocol-relative tricks); return a path, never an absolute URL.
Reject a result whose path starts with `//` too: dot segments can produce one
on the same origin (`/a/..//evil.example`, `/..\/evil.example`), and the
browser reads that path as a protocol-relative URL to another site.

## 8. Centralize controls; don't reimplement

Every principle above has one canonical implementation. Reuse it. A second,
slightly-different copy is how a fix silently regresses at one call site.

---

## Where the canonical helpers live

| Principle                    | Helper(s)                                                                                                | Location                                                                            |
| ---------------------------- | -------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------- |
| 1 — input constraints        | `z.url({ protocol: /^https?$/ })`, slug regexes, size caps                                               | request schemas (`packages/web/src/schemas/**`)                                     |
| 2 — SSRF-safe fetch          | `assertPublicUrl`, `safeFetch`                                                                           | `packages/temporal/src/util/import/safe-url.ts`                                     |
| 3 — output encoding          | `escapeHtml`                                                                                             | `packages/util/src/html-escape.ts`                                                  |
| 3 — search snippets (HTML)   | `mergeParagraphSnippets(hit, escapeHtml)` (OpenSearch escapes only what it highlights)                   | `packages/opensearch/src/media-search.ts`                                           |
| 3 — URL scheme allow-list    | `isSafeUrl`, `safeHttpHref`                                                                              | `packages/web/src/util/safe-url.ts`                                                 |
| 4 — read/write authorization | `isChannelRoutable`, `canViewMedia`, `canViewMediaById`, `getMemberChannelIds`                           | `packages/web/src/util/media-visibility.ts`                                         |
| 5 — log redaction            | `redactLogInput`, `redactSensitive`                                                                      | `packages/web/src/util/redact-log-input.ts`, `packages/web/src/util/trpc-logger.ts` |
| 5 — query-error messages     | `safeErrorMessage` (drops a failed query's params and quoted values)                                     | `packages/web/src/donations/safe-error-message.ts`                                  |
| 5 — error-tracker collection | `initSentry`                                                                                             | `packages/temporal/src/util/sentry.ts`                                              |
| 6 — AI quota admission       | `enforceAiRateLimit`, or `enforceAiClientLimit` then `enforceAiResourceLimit`                            | `packages/web/src/ai/abuse-control.ts`                                              |
| 7 — open-redirect            | `safeRedirect`                                                                                           | `packages/web/src/util/safe-redirect.ts`                                            |
| CSRF (cookie POSTs)          | `isAllowedPostOrigin`                                                                                    | `packages/web/src/util/request-origin.ts`                                           |
| API keys                     | `findApiKeyPrincipal`, `revokeApiKeysForUser`                                                            | `packages/web/src/util/api-key.ts`                                                  |
| Public API request context   | `authenticateApiRequest`, `buildApiContext`, `apiProcedure`                                              | `packages/web/src/api/auth.ts`, `packages/web/src/api/procedure.ts`                 |
| Two-factor and passkeys      | `getTwoFactorStatus`, `issueSession`, `setPendingTwoFactor`, `clearTwoFactor`, `isRecentlyAuthenticated` | `packages/web/src/util/two-factor/`                                                 |

The pure helpers above are covered by unit tests in the matching `*.test.ts`
files; run `pnpm --filter @letschurch/web test` / `--filter @letschurch/temporal`.

---

## Internal service endpoints

`web` exposes one server-to-server endpoint consumed by the sibling **lets.bible**
app: `POST /api/internal/media-for-verse`
(`packages/web/src/routes/api/internal/media-for-verse.ts`), which returns media
that teaches a given Bible verse for lets.bible's study-panel Media tab.
lets.bible calls it in-cluster; it applies every principle above:

- **Auth: none, intentionally.** The response is only ever PUBLIC, already-
  approved media — the same rows anyone can reach through the public `/search`
  UI — so there is no secret to protect and no per-principal authorization to
  make. The endpoint is deliberately open rather than gated by a shared token
  that would guard nothing. (An earlier revision used an `INTERNAL_API_TOKEN`
  bearer; it was dropped because the payload carries no confidential data and
  the token only added an operational failure mode — a missing/stale secret
  silently emptied the Media tab.) If a future internal endpoint returns
  non-public data, do **not** copy this "open" posture — add real auth (a signed
  short-lived JWT) at that point.
- **Authorization (principle 4):** results reuse the canonical media
  access-control filter (`accessControlFilter` in `@letschurch/opensearch`
  `media-search.ts`) — PUBLIC visibility + approved channel + finished
  transcode/transcribe — and `hydrateUploads` re-checks channel visibility from
  Postgres. Nothing derives visibility from a client-supplied id; the only client
  inputs are a validated OSIS book + integer chapter/verse.
- **Input + bounds (principles 1, 6):** the book is allow-listed by shape (OSIS
  token, no dots), chapter/verse are positive ints, and `limit` is capped
  (default 6, max 12). The verse token is assembled server-side, so it can't
  inject into the OpenSearch `terms` filter.

lets.bible's caller (`bible.relatedMedia`) fails closed — a non-2xx, network
error, or unparseable payload degrades to an empty result, never a thrown error.

---

## Browser extension clients

The YouTube Studio mirror extension (`packages/browser-extension`) is a
first-party client of the **public API** (`/api/v1`, see "Public API"). From
0.2.0 it signs in as the OIDC client `lets.church-mirror`: authorization code +
PKCE through `identity.launchWebAuthFlow`, then bearer access tokens. It never
uses the `lc-session` cookie.

- **OIDC client.** Allowed scopes are `openid offline_access account:read
  uploads:read uploads:write`. Redirect URIs are the browsers'
  per-extension ones (`https://<id>.chromiumapp.org/`, Firefox's
  `extensions.allizom.org` URL), matched exactly. That matters more than
  usual: consent is implicit for first-party clients, so any extension whose
  redirect URI were accepted could silently obtain tokens for a signed-in
  user. Production lists the store builds' URIs in
  `OIDC_CLIENT_LETS_CHURCH_MIRROR_REDIRECT_URIS`. The in-code default is the
  dev Chrome build, whose ID is pinned by a public `key` that only dev-stack
  builds carry; since anyone can load an extension with that key, the
  default applies only when `WEB_URL` is a local origin, and anywhere else
  without the variable the client has no redirect URI and can't sign in.
- **Tokens.** The refresh token (rotating, four weeks) and the access token
  (ten minutes) are kept in `storage.local`, which only the extension can
  read. Refreshes are serialized across extension contexts with a Web Lock,
  because presenting a rotated-out refresh token revokes the whole family.
  The one exception, for every OIDC client: for 30 seconds after a rotation
  (Okta's default; RFC 9700 sets no window), the token just rotated away may
  be presented again while its successor is still unused, which covers a
  refresh whose response was lost. The unused successor is revoked and
  replaced, so one live token remains; once the successor has been used, or
  after the window, it is reuse as before. A retry of a token that has
  expired since its rotation is refused, and its unused successor stays live.
  Every request that changes a family (rotation, revocation, a replayed code)
  holds that family's lock (`lockFamily` in `util/oidc/tokens.ts`), so
  concurrent requests on one family run one at a time and never deadlock.
  An authorization code is single-use for every OIDC client: the first
  presentation uses it up even if its checks fail, and presenting it again
  revokes the refresh-token family it issued (RFC 6749 §4.1.2), since two
  parties hold it. Password reset, ban and account deletion revoke the refresh tokens like any
  OIDC client's. Disconnecting forgets the tokens locally and then revokes the
  family at the provider's RFC 7009 endpoint (`/oidc/revoke`, listed in
  discovery). That call is best effort: offline, the refresh token stays
  valid until it expires or one of
  those events. Access tokens are stateless JWTs and lapse within ten
  minutes either way.
- **Retries.** The client retries network errors, 5xx and 429; creates carry
  an `idempotencyKey`, so a retry can't create a second upload. Completing a
  handle that already completed succeeds without signalling again, so a
  retried `/complete` whose first response was lost doesn't fail the job.

**Older builds (≤ 0.1.x)** still call `dashboard.mirror.*` on `/trpc` with the
session cookie, and the rules below keep that path safe until they're gone.
The API calls the same procedures, so the rules apply to both.

- **Origin gate (CSRF defense-in-depth).** `handleTrpcRequest` rejects any POST
  whose `Origin` is a foreign web origin (`isAllowedPostOrigin`). Allowed: no
  `Origin`, this app's host or `WEB_URL`, and `chrome-extension:` /
  `moz-extension:` / `safari-web-extension:` origins. Extension origins can't be
  pinned to an id: Firefox assigns each install a random `moz-extension://<uuid>`.
  `SameSite=Lax` remains the primary control.
- **Authorization** (`dashboard.mirror.*`, `trpc/procedures/dashboard/mirror.ts`)
  derives from channel membership: `canUpload` (or channel/site admin) may create
  an upload _with_ its metadata, mirroring `importMedia`. Finalize and abort only
  act on a record the caller created, in that channel, that isn't finalized, and
  whose S3 key is prefixed by that record's id, so a client can't complete or
  cancel someone else's upload with a guessed key. Media vs thumbnail handles
  are further bound by key path (`<id>/<uuid>` vs `<id>/thumbnail/<uuid>`):
  `abortUpload` rejects thumbnail keys, and `finalizeThumbnailUpload` /
  `abortThumbnailUpload` reject media keys, so a client can't cancel the wrong
  MPU by posting to the other route. `finalizeUpload` accepts either kind
  under the record's prefix, because 0.1.x builds put thumbnails under the
  media prefix; the API checks the kind itself before calling it. Abort also
  requires the handle to name this record's Temporal multipart workflow
  (`UploadId` attribute): one that isn't this record's, or that doesn't
  exist, returns `NOT_FOUND` and deletes nothing. One that has already closed
  (timed out) still proceeds to the storage abort and record delete, so a late
  or retried abort cleans up. So does a missing workflow on a record older
  than two days: its workflow has given up and aborted its S3 upload by then
  whatever the handle, and may have aged out of Temporal, so the caller's own
  stale pending record can still be removed. Abort first asks the workflow (the `uploadDoneReceived`
  query, 3 s limit) whether it has started completing; if so it isn't stopped
  and the abort returns `CONFLICT`, because terminating it mid-completion
  would leave the stored object with no `UploadState` row. A completion
  landing between that answer and the terminate can still be cut short (one
  Temporal round trip). Only a running or successfully completed workflow
  counts; one that failed after starting stored nothing and can be aborted.
  With no worker to answer in time, abort keeps the old behavior. A media abort retried while the
  caller's own record is tombstoned returns success; a retry racing the first
  can start a second delete workflow, which only repeats idempotent steps.
  The same ownership rule gates `createThumbnailUpload` (a thumbnail for the
  caller's own pending mirror only).
- **Bounds.** Title/description/filename/mime are capped and allow-listed;
  `bytes` is capped at the multipart ceiling; the duplicate check takes at most
  100 candidates; thumbnails are JPEG/PNG/WebP only and capped at 20 MB;
  `createUpload` and `createThumbnailUpload` are token-bucket limited per user.
- **YouTube credentials never leave Studio.** The content script derives
  Studio's `SAPISIDHASH` header from the SAPISID cookie and sends it only to
  `studio.youtube.com`; the owner's `download_my_video` link is fetched from an
  extension page. Nothing YouTube-side is sent to Let's Church except the
  video's metadata and bytes.

---

## AI answer ratings

The streaming `search.answer` (search overviews and single-video asks) and
`search.digDeeper` procedures save every answer a viewer is shown to
`ai_answer` (question, answer, cited sources, and the signed-in viewer from the
tRPC session, if any) and return the row's random UUID only in that response's
terminal frame. An answer the viewer abandoned (request aborted) is not saved.
`search.rateAnswer` takes that id plus `LIKE`/`DISLIKE`/null and targets
nothing else: holding the id is the capability for an anonymous answer, and an
answer saved for a signed-in user can only be rated by that user's session.
Unknown ids and owner mismatches both return the same `NOT_FOUND`, so ids can't
be probed. The mutation goes through tRPC's Origin gate; its input is a UUID
and an enum.

---

## MCP server (`/mcp`)

`packages/web/src/mcp/` serves a stateless Streamable HTTP Model Context
Protocol endpoint. Every tool wraps existing procedures via
`appRouter.createCaller(ctx)`. All are read-only except `request_study_guide`,
which starts the same shared, cached generation any anonymous viewer can start
on the media page. Validation, visibility checks, the anonymous search rate
limit and the AI-budget admission therefore all still apply. Because sessions
raise the per-network AI ceiling (below), guide starts from all MCP sessions
together also have their own daily cap (100), inside the site-wide one (300),
so that raised ceiling can't use up the media page's share. Requests without a
session skip that cap but get only the ordinary per-IP quota, like a web
visitor. One abusive client can still use up the sessions' cap for the day. The
context is
**always anonymous** (`session: null`): the endpoint ignores the `lc-session`
cookie, so a cross-site request can't act as a signed-in user and the endpoint
needs no Origin check. Request bodies are capped (`MCP_MAX_BODY_BYTES`, 64 KiB)
and tool inputs are bounded zod schemas in `mcp/tools.ts`. Tools that act for a
user need real OAuth (bearer tokens from the OIDC provider) before they land —
never a client-supplied user id.

**Rate limiting.** Hosted MCP clients funnel many users through a few egress
IPs, so per-IP limits alone would make them share one budget. `initialize`
mints a stateless, HMAC-signed `Mcp-Session-Id` (`mcp/session.ts`, key
domain-separated from `JWT_SECRET`, 24 h TTL; forged/expired ids get 404 so the
client re-initializes). It carries no identity or authority — it only selects
rate-limit buckets: the request's tRPC context gets a `RateLimitSubject`, and
the search, AI-budget and per-tool-call limiters (`clientBuckets` in
`util/rate-limit.ts`) give each session its own bucket **under a shared per-IP
ceiling** of `MCP_SHARED_IP_MULTIPLIER`× the normal budget. Minting more
sessions therefore can't push one network past that ceiling, and the ceiling is
checked first so a session flood is cut off before it allocates buckets.
Requests without a session fall back to the ordinary per-IP buckets. Remaining
gap: a single abusive client behind a shared gateway can still use up that
gateway's ceiling; per-user limits need authenticated (OAuth) MCP clients.

## oEmbed provider (`/oembed`)

`packages/web/src/routes/oembed.ts` answers oEmbed requests for media URLs.
Like `/mcp`, its context is **always anonymous** (`session: null`, never the
`lc-session` cookie): consumers cache the response and show it to everyone who
sees the link, so it must only describe publicly viewable media. It looks media
up through `media.getMediaById`, which applies the visibility rules. The `url`
parameter is never fetched (no SSRF surface): `parseOEmbedMediaUrl` in
`util/oembed.ts` only accepts our own host (or `www.`) and the `/media/<id>` and
`/embed/media/<id>` paths, and parses the id with `IncomingIdSchema`. The `url`
is capped at 2048 characters, and `maxwidth`/`maxheight` must be integers;
sizes are clamped to 4096 px. Every value placed in the returned iframe `html`
goes through `escapeHtml`. Responses may be cached for an hour
(`cache_age` and `Cache-Control`), so after media is made private its title,
author and thumbnail URL can linger in consumers for up to that long. Playback
stops at once: the iframe loads `/embed/media/<id>`, which checks visibility on
every load.

---

## Public API (`/api/v1`)

`packages/web/src/api/` serves the public REST API: scripts, integrations and
(next) the native apps. `docs/api.md` is the guide;
`packages/web/openapi/api.json` is the contract, generated from the router and
kept current by `check:openapi`. It is a tRPC router (`apiRouter`) served over
REST by `trpc-to-openapi`, so the documented schema and the validation that
runs are the same zod schemas. `apiRouter` is separate from `appRouter`: none
of its procedures is reachable through `/trpc`, and no `appRouter` procedure is
reachable through `/api/v1`.

**API keys** (`util/api-key.ts`, table `app_api_key`):

- A key is `lc_` plus 32 random bytes. Only its SHA-256 hash is stored, with
  the first 8 characters kept for display. The full key is returned once, by
  `apiKeys.create`, and can't be shown again; a lost key is replaced, not
  recovered.
- Keys belong to an account. The owner creates and deletes them on the account
  Security page (`apiKeys.list` / `create` / `revoke`, all `authProcedure`, all
  scoped to `ctx.session.appUserId`; someone else's key id answers
  `NOT_FOUND`). An account holds at most 10 usable keys, creation is
  token-bucket limited per user, and a key may be given an expiry.
- A key carries **scopes** (`app_api_key.scopes`, catalog in `api/scopes.ts`,
  at least one) and optionally a **channel list** (`channel_ids`; null means
  every channel its owner can upload to). `apiKeys.create` checks that the
  owner can upload to (or administers) each listed channel. A scope removed
  from the catalog later grants nothing.
- A key is checked on every request: deleting it, its expiry passing, or its
  owner being banned or deleted takes effect on the next call
  (`findApiKeyPrincipal`). There is no cache to wait out.
- `revokeApiKeysForUser` runs wherever the account's other credentials are
  revoked: in `revokeAccountCredentials` (password reset, email sign-in
  takeover), when the account is deleted, and when an admin bans the user.
  Call it from any new place that revokes sessions. A ban must revoke keys
  (not only rely on `bannedAt`), so an unban cannot revive them. Creation and
  account-wide revocation share a per-user advisory lock
  (`lockApiKeysForUser`); `apiKeys.create` also re-checks that the initiating
  session is still alive inside that locked transaction, so a create that
  authenticated before recovery cannot mint a key after sessions and keys
  were revoked.

**OAuth access tokens.** The same header also accepts an access token from
our OIDC provider (`util/oidc`). It must verify (ES256, our issuer, audience,
`token_use: access`) and carry at least one API scope; a sign-in-only token
(`openid profile email`) is refused. The owner is read fresh on every request,
so a ban or deletion applies at once. API scopes are in `SUPPORTED_SCOPES` but
not in any client's default scopes: a client gets them only when its
configuration lists them. Tokens have no channel restriction.

**Authentication** (`api/auth.ts`). The credential travels only in
`Authorization: Bearer`. The endpoint never reads the `lc-session` cookie, so a
cross-site request can't act as a signed-in user and no Origin check is needed.
`handler.server.ts` authenticates before the bridge routes the request or reads
the body: without a working credential, every path answers the same 401 (with
`WWW-Authenticate`) and no body is buffered.

**Authorization (principle 4).** `buildApiContext` builds a tRPC context for the
credential's owner, and each API procedure calls the existing
`dashboard.mirror.*` / `dashboard.channels.*` procedures through
`appRouter.createCaller(ctx)`, the same pattern as `/mcp`. Channel membership,
per-upload ownership, input bounds and per-user limits are therefore the
existing ones, enforced in one place. A credential is narrower than its owner's
session:

- **No site-admin reach.** The context always has `isSiteAdmin: false` and role
  `USER`, so a site admin's key is held to channel membership like any other.
- **Scopes.** Every API procedure is built on `apiProcedure`, which requires
  the scope named in its `meta.scope` and fails closed (500, never reached)
  for a procedure that names none.
- **Channel restriction.** `apiProcedure` also checks any `channelId` in the
  raw input against the key's channel list before the procedure runs; a
  channel outside it answers `NOT_FOUND`, like one the owner can't see.
- **A fixed surface.** Only `apiRouter`'s procedures exist. Account settings,
  key management, channel administration and everything else stay
  unreachable with a credential.

The procedures receive a copy of the request without its `Authorization` and
`Cookie` headers.

**Bounds (principles 1, 6).** Bodies are capped at 1 MiB
(`API_MAX_BODY_BYTES`) and parsed with strict zod schemas (`api/schemas.ts`)
that reject unknown fields. Only failed authentications are charged to a
per-IP budget (a burst of 20, one more every 30 seconds; past it, 429 with
`Retry-After`), so a working credential is never blocked by bad requests from
the same network. Each credential has its own request budget (120 burst, 2/s),
under the procedures' existing per-user upload limits.

**Retries.** Creating an upload, thumbnail, series or speaker accepts an
`idempotencyKey` (`api/idempotency.ts`, table `api_idempotency_record`, unique
per owner + procedure + key, 24 hours). A retry replays the stored result
(re-presigning upload URLs) instead of creating a duplicate; a different body
under the same key is 422. Records hold ids and object keys, never URLs.

**Abandoned uploads.** An upload created with its multipart upload (API or
mirror extension) gets `upload_record.abandon_after` (two days). The hourly
`sweepAbandonedUploadsWorkflow` deletes unfinalized uploads past it through
`deleteUploadWorkflow`, releasing their storage, and drops expired idempotency
records. Dashboard drafts and live broadcasts leave the column null and are
never swept.

**Logging (principle 5).** The handler logs method, path, status and duration.
The credential, the query string and bodies are never logged; key management
logs the key's id only. The API context sets `omitProcedureInputFromLogs` so
procedures invoked through `createCaller` log `[omitted]` instead of redacted
inputs (which would still include descriptions, multipart handles and ETags).
Responses are `Cache-Control: no-store` (they carry presigned upload URLs).
Error bodies are `{ code, message, issues? }`; a 500 always carries a generic
message, never the error's own (it can name tables, hosts or SQL).

---

## Authentication links and password recovery

Email sign-in and password-reset links use separate, purpose-scoped token types.
Only a SHA-256 token hash is stored. Tokens expire after 20 minutes, are
consumed atomically, and can be used once. Issuing a password-reset token
invalidates earlier resets for that email. Email sign-in links remain valid
until one is completed, then the successful link consumes its siblings. This
prevents an unsolicited request from invalidating a link already in the
recipient's inbox.

The sign-in landing page requires a POST action before consuming the token so
email link scanners do not use it accidentally. Email sign-in can create a
passwordless account and verifies the address in the same transaction. An
address attached to an account **unverified** proves nothing about who set that
account up. Registration no longer attaches an address before its inbox
confirms (see below), but accounts registered before that change can still
hold someone else's address unverified. So when email sign-in or a password reset proves control of such an
address, it is treated as a takeover: every prior credential on the account
(password for email sign-in, all web sessions, and all first-party OIDC refresh
tokens and unredeemed authorization codes, and every second factor) is revoked
in the same transaction that marks the address verified, before any new session
is issued. A squatter who
pre-registered someone else's address loses their lets.church sessions and
password the moment the real owner signs in by email or resets the password.
After that transaction commits, `sendBackchannelLogout`
(`src/util/oidc/backchannel-logout.ts`) POSTs a signed `logout_token` (OIDC
Back-Channel Logout 1.0, `typ: logout+jwt`, 2-minute lifetime) to each
first-party client's configured back-channel URI, so relying parties drop their
own sessions too. lets.bible validates it (`/backchannel-logout`) and deletes
only sessions created before the token was issued, so a late or replayed token
can't sign out the account's new owner. Delivery is best effort (logged on
failure); already-issued access tokens (10 minutes) are not revoked. When email
sign-in removes a password, the response says so and the page tells the user
and offers to set a new one.

The `/auth/verify` link (sent for older unverified registrations, and whenever a user changes
their email) verifies only for a visitor **signed in as that account**: a click
proves control of the inbox, not that the clicker set up the account. Anyone
else, including a mail scanner prefetching the link, is sent to log in (and
back) or changes nothing. A stranger who receives a squatter's verification mail
reclaims the address through email sign-in instead, which revokes the squatter.

Changing an account's email never touches its current address. The new one
waits in `AppUserPendingEmail` (one per user, not unique on email, so it can't
block anyone's registration) until its owner clicks the `/auth/verify` link
while signed in as the account, within 7 days. Only then is it swapped in,
verified, under the same advisory lock email sign-in takes. If another account
holds the address by then, the change is dropped and the page says so. Only the
inbox's owner reaches that result: the profile save itself never checks
whether the address is taken and always answers the same way, so it can't be
used to find out which addresses are registered. The verified address is
emailed when the change is requested (so the owner can cancel it and change
their password) and again when it's confirmed
(`src/util/email-change-notice.ts`), so a change made from a stolen session
doesn't go unnoticed. Email sign-in, OIDC claims and donor linking read only
`AppUserEmail`, so a mistyped or stranger's address never gains access to the
account, and the user keeps signing in and recovering through the address they
already have. That also lets a passwordless user confirm on another device:
they sign in by email to their current address (an ordinary sign-in, not a
takeover), and the login page says so for verify links.

Email sign-in refuses banned and deleted accounts before any of this; password
reset refuses deleted accounts only.

Registration creates nothing until the address confirms. The form (username,
argon2 password hash, agreements, newsletter choice) is stored encrypted in a
single-use `REGISTRATION` auth token (24 hours), and the address is emailed
either a link to finish creating the account or, if it already has one, a "you
already have an account" note with sign-in and reset links. The form shows the
same "check your email" result in both cases, and the server does the same
work in both (the token is issued either way), so registration can't be used
to find out which addresses are registered. Usernames are public, so a taken
username is still reported. The finish page creates the account only on a
button press (POST), never on the GET, so mail scanners can't use the link; it
re-checks the address and username under the email sign-in advisory lock,
creates the account with the address already verified, consumes every other
registration link for that address, and signs the user in. Normal registration still requires a password. Passwordless users can set one from
account security, and the password-reset flow works for both account types.
Completing a password reset revokes every existing session, OIDC refresh
token, and unredeemed authorization code.

Sign-in emails include both a visibly styled action and the escaped URL as a
linked copy-and-paste fallback; the plain-text part also includes the URL. This
keeps the credential usable when a mail client drops document-level CSS while
preserving attribute-safe output encoding.

Authentication tokens, passwords, CAPTCHA responses, and import CSV contents
are redacted by the tRPC logging boundary. Redirects stored with sign-in tokens
pass through `safeRedirect` both before storage and before use.

## Password sign-in throttling

`auth.login` (`src/util/login-throttle.ts`) has two layers. **A rate limit,
always:** every attempt spends from a per-network bucket (30, then one per 20
seconds) and gets it back when the password is right, so only failures and
CAPTCHA stops use it up and many people signing in from one network aren't
turned away. There is deliberately no hard per-account cap: it can't tell the
owner from a guesser before the password is checked, so anyone could keep the
owner locked out. **A CAPTCHA, only when
sign-in looks risky:** after 3 failures from the network or against the account
from anywhere (both refill one per 10 minutes), after 100 failures across the
whole site (one per 6 seconds back; this catches credential stuffing from
rotating addresses), or when the request has no client IP. The server answers
with `captchaRequired` and the form then shows hCaptcha; ordinary sign-ins
skip it. A network is an IPv4 address or an IPv6 /64, so one host can't rotate
through its addresses; an IPv4-mapped IPv6 address (`::ffff:192.0.2.1` or
`::ffff:c000:201`) counts as its IPv4 address, however it is written
(`clientNetwork`, shared by every per-IP limit, §6). Each
attempt **reserves** its failure in every budget before the password is
checked and gets it back if it signs in (or stops for a CAPTCHA), so a burst
of concurrent guesses can't all see a full budget.
Accounts are keyed by the identifier as typed, hashed, whether or not it
exists, so the limiter reveals nothing about which accounts do. That makes
"the account" each identifier: the username and each email address get their
own 3 free failures, so an account with a username and two addresses takes up
to 9 per 10 minutes before a CAPTCHA, still within the network and site
budgets. A failed sign-in for an unknown account or one without a password
still runs one argon2 check against a throwaway hash (`checkPasswordLogin`),
so its timing doesn't tell the two apart.

## Two-factor authentication and passkeys

An account has two-factor on when it has a confirmed authenticator app (TOTP)
or at least one passkey (`src/util/two-factor/`). Libraries: `otpauth` for TOTP
and `@simplewebauthn/server` / `@simplewebauthn/browser` for WebAuthn, pinned to
exact versions.

**Sign-in.** A password (`auth.login`) or a verified email link
(`auth.completeEmailSignIn`) is one factor. With two-factor on, neither creates
a session: they set `lc-2fa`, an HttpOnly, 10-minute JWT naming the account
(`src/util/two-factor/pending.ts`), and send the browser to `/auth/two-factor`.
Its HS512 key is derived from `JWT_SECRET` with a purpose label, so it can never
be read as a session JWT or the reverse. It is stateless, so the second step
also refuses it once the account record has changed since it was issued: a
password reset or change ends a sign-in the old password started. The second step accepts a TOTP code, a
passkey assertion restricted to that account's credentials, or a recovery
code. Only then is a session issued (`issueSession`), and the pending cookie is
cleared (every other sign-in path clears it too). Every TOTP attempt, right or
wrong, spends a token from a per-account bucket (10, then one per 10 minutes)
and a per-IP bucket (20, then one per minute), checked before the code. A
six-digit code with a ±1 step window has 3 right answers in a million, so
guessing stays impractical. Someone who knows the password, or holds one of
the account's sessions (through re-authentication), can drain the account
bucket and keep the owner's TOTP codes out for a while; recovery codes
(unguessable) spend only the IP bucket and passkeys aren't throttled, so the
owner always has a way in.

A **passkey sign-in** (the login page's button) needs no password: the
credential must be discoverable and user-verified (PIN or biometric), so
possession plus verification counts as both factors. Its `userHandle` must name
the account that owns the credential. Banned and deleted accounts are refused
on every path.

**Storage.** TOTP secrets are encrypted at rest (AES-256-GCM) with a keyring of
their own, `TWO_FACTOR_ENCRYPTION_KEYS` (`src/util/two-factor/secret-box.ts`,
on `encryptWithKeyring` in `@letschurch/util`), separate from the email
payload key so either can be rotated alone. It is a comma-separated list of
`<key-id>:<32-byte base64url key>`: the first key encrypts, every listed key
decrypts what was written under its id. The authenticated data also names the
owning account, so a ciphertext copied onto another account's row won't
decrypt. **To rotate,** put a new key first and keep the old ones: each secret
is re-encrypted with the new key on its next successful use. Drop an old key
only once no `app_user_totp.secret` still has its `keyId`; a secret whose key
is gone can't be read (logged as `TOTP secret could not be decrypted`), and its
owner has to sign in another way and set the app up again. `lastUsedCounter` records the time step of
the last accepted code; a code at or before it is refused, and the update is
conditional on it, so two requests racing with one code can't both win.
Recovery codes (10, 50 random bits each) are stored as SHA-256 hashes and
marked used, never deleted, when used. Passkeys store the public key, signature
counter (a counter that goes backwards fails verification), and backup flags.
WebAuthn challenges are rows in `webauthn_challenge` bound to a purpose and an
account (or to no account, for passkey sign-in). They expire after 5 minutes
and are deleted by the response that answers them, so a captured assertion
can't be replayed. The RP ID and expected origin come from `WEB_URL`, never
from the request.

**Changes.** A second factor can only be added to an account with a verified
email address: proving an unverified address is a takeover that clears the
factors (below), and change notices only go to a verified address. Changes
that add or remove a way into the account need a **recent authentication**:
adding or removing an authenticator app or passkey, making new recovery codes,
creating an API key (`apiKeys.create`), setting a first password (changing
one proves the current password instead), and changing the email address
(`account.updateProfile`). For these, the session's `authenticatedAt` (set when it is
created, at sign-in) must be under 10 minutes old
(`src/util/two-factor/reauth-window.ts`). Otherwise the procedure returns
`reauthRequired` and the user confirms it's them with a second factor (an
authenticator or recovery code, or a user-verified passkey) or, only while
two-factor is off, their password (`twoFactor.reauth*`,
which reset `authenticatedAt`), or by signing in again, which is the only way
for an account with none of those. Password and code attempts share the
per-account code bucket. Checking the current password in
`account.changePassword` is throttled the same way but on its own account
bucket, so someone guessing sign-in codes with a leaked password can't stop the
owner from changing it. API-key and OIDC contexts carry an `authenticatedAt`
of the epoch, so they never count as fresh. A stolen session therefore can't
add a factor, an API key or a new email address, or remove a factor, without
also knowing a credential. (It can still sign in to a first-party OIDC client,
`/oidc/authorize`, which needs no fresh authentication; those grants end when
the password is reset or two-factor is turned on.) The UI asks through `ReauthModal` (`useReauth`) and retries. Turning on the first factor signs out every other web session
and first-party OIDC grant (with back-channel logout), keeping the current
one, so a session stolen before then can't carry on. API keys stay, since
they are listed and revocable on the same page and a stale session can't
have created one. It also generates recovery
codes, shown once. Removing the last factor drops the recovery codes. Every change, and every sign-in with
a recovery code, emails every verified address on the account
(`src/util/two-factor/notice.ts`) so a change made from a stolen session
doesn't go unnoticed.

**Recovery.** A password reset through a **verified** address keeps the second
factors, so control of the inbox alone can't bypass them. A reset or email
sign-in through an **unverified** address is a takeover (above) and clears
them, so a squatter's authenticator can't lock out the real owner, but only
when the account has no verified address. Otherwise the factors belong to
that address's holder, and the unverified address takes nothing over: email
sign-in through it leaves it unverified, revokes nothing and just asks for the
second factor, and a password reset through it is refused (`completeResetPassword`). An owner who loses every
factor and every recovery code asks an admin, who can **Reset two-factor** on
the admin users page (`dashboard.admin.resetUserTwoFactor`). That removes every
factor and recovery code, signs the account out everywhere and revokes its
API keys in one transaction, then emails every verified address. The admin must have
authenticated recently too, can't reset their own, and the reset is logged
with both ids. Only reset after verifying the request out of band: it removes
the protection the factor gave.

TOTP and recovery codes (`code`) and WebAuthn payloads (`response`) are
redacted by the tRPC logging boundary.

---

## Donations

Payment details go straight to Stripe Checkout and never pass through the
application. The application stores donor identity, amounts, Stripe object IDs,
status, and receipt links.

- Checkout input is schema-validated and amount-bounded. The public endpoint is
  rate limited but has no CAPTCHA: it only opens a Stripe Checkout Session (where
  Stripe screens card testing) and writes no database rows. Donor and checkout
  rows are written only when Stripe reports on the session, from metadata the
  server set on it (`src/donations/checkout-metadata.ts`).
- A signed-in donor can attach a checkout only to an email address already
  verified on that account.
- Guest gifts are attached to an account only after the matching email address
  is verified. This includes the email-change path: `releaseDonorEmailForUser`
  adopts unclaimed donor rows only when the address being released was verified
  on the account; for an unverified address it touches only rows the user
  already owns.
- Stripe webhook signatures are verified against the raw request body. Event IDs
  are stored before processing so retries do not create duplicate ledger rows.
- Stripe webhooks, not browser redirects, set payment and subscription state.
- Donation history, portal sessions, refunds, subscription cancellation, search,
  and exports enforce server-side account or administrator authorization.
- Donation imports are administrator-only, request-size bounded, and do not
  store uploaded CSV contents. Import runs retain counts, filenames, and errors.
- Checkout status responses contain no donor details and expose only the amount,
  frequency, and payment status needed by the confirmation page.
- The public budget on the donate page (`donations.getBudget`) exposes only
  category lines and aggregate monthly totals. Per-plan budget exclusions,
  untracked-gift labels, and plan counts stay administrator-only;
  budget edits are administrator-only and amount-bounded.

Keep Stripe secret keys and webhook signing secrets out of client bundles and
logs. Do not log donor names, email addresses, checkout payloads, or webhook
bodies.
Donation thank-you and admin notification emails go through the encrypted
`sendEmailWorkflow` payload so donor names and addresses stay out of Temporal
history, and the send-email activity does not log recipients for encrypted
payloads.
For encrypted payloads the send-email activity also rethrows SMTP failures
with only PII-free codes (nodemailer, reply, and enhanced status codes; server
replies quote the recipient) and returns no
send result (it echoes recipients), so neither reaches workflow history.
Year-end giving statements (`donation-year-end-statements.ts`) pass only
account and donor ids through workflows; the activity loads the name and
address and sends with the same encrypted payload, so neither reaches history
or logs. A rejected address is logged by its SMTP codes only.
The daily admin donation digest (`donation-admin-digest.ts`) is sent the same
way: its workflow carries only donation ids.

---

## Known limitations

Documented so contributors don't assume coverage that isn't there:

- **Search authorization (Elasticsearch):** aggregate counts can be computed from
  the index before the database authorization filter is applied, which can act as
  an existence oracle for non-public content. Needs index-query / reindex work.
- **DNS rebinding** for outbound fetches (principle 2) can't be fully closed at
  the application layer — depends on egress network policy.

---

## Notifications and web push

See `docs/notifications.md` for the feature.

- **Push endpoints are hostile URLs (principle 2).** The browser tells us where
  to send. `registerPush` accepts only bounded https URLs and correctly sized
  keys, and `sendWebPush` uses the `web-push` library only to build the request
  (`generateRequestDetails`), sending it through `safeFetch` with no redirects.
  Never call the library's own `sendNotification`.
- **Endpoints are capabilities (principle 5).** `endpoint`, `p256dh` and `auth`
  are redacted from tRPC logs, and send failures log only the error's name.
- **Subscriptions follow the session (principle 4).** Delivery joins a live
  `app_session`, so sign-out, password reset, ban and deletion all stop push.
  `refreshPush` only moves a subscription its own user already had.
- **Visibility is re-checked** on every read and delivery by
  `visibleNotification` (`packages/temporal/src/util/notification-store.ts`), the
  SQL counterpart of `canViewMedia`. Change them together.
- **Unsubscribe tokens** (`util/notification-unsubscribe.ts`) are HMAC-signed,
  don't expire, and can only turn one kind's email off for one user. The
  `POST /notifications/unsubscribe` route skips the Origin gate on purpose:
  mail providers call it (RFC 8058), and it ignores the session cookie. A GET
  changes nothing, so link scanners can't unsubscribe anyone. PostHog, which
  records URLs, stays off after arriving on that page until the next full page
  load (`__root.tsx`), and the page drops the token from its history entry.
- **Output (principle 3).** Email HTML escapes every user-written value
  (`escape` in `notification-email.ts`; not `sanitizeForHtml`, which deletes
  text such as "<3"); the service worker opens only same-origin URLs.

---

## Views, search statistics and channel analytics

- **Viewer ids are derived, never accepted (principle 4).** `getViewerHash`
  (`packages/web/src/util/viewer-hash.ts`) hashes the account, or IP address and
  user agent, with a salt that changes daily. `upload_view`, `upload_download`
  and `search_impression` all use it. Don't store an IP address or user agent
  beside it. `channel_subscription_event` stores no user at all.
- **Played time is client-reported, so it is bounded.** `recordViewSeconds`
  drops seconds past the end of the recording (or 24 hours, while its length
  isn't known), takes live seconds only for an upload that is or was a live
  broadcast, and credits at most a minute more of them than have passed since
  the view began. That limits nonsense, not a determined forger.
- **Search results are counted from a signed receipt.** The page reports what it
  shows (`search.recordShown`), but only as a receipt the search itself signed
  (`signSearchReceipt`, one hour), for a logged search with the same query. Each
  video counts once per search in the results, and once in its AI answer, whose
  citations the server records itself after the same check of the search. (Dig
  Deeper isn't a logged search: each of its answers counts.) Don't accept upload
  ids or passages from the client. A receipt has a `use` claim and no `sub`, so it can't pass as a session.
- **Only a referrer's hostname is kept.** The browser sends no path or query
  (`getVisitOrigin`), and `visitOriginSchema` accepts only a bounded hostname, the
  kind of page on this site, and a start time. It is client-reported, so it is a statistic, not evidence.
- **Channel admins see totals, not people.** `dashboard.analytics` requires a
  channel admin (`channelAdminProcedure`), and an upload must belong to that
  channel. `getSite` requires a site admin. Never return a viewer, account or
  hash from these.
- **Search terms can be personal.** A channel sees a term only once at least
  three searchers used it (`MIN_TERM_SEARCHERS`). Signed-in people are counted by
  account. Signed-out people get a new hash each day, and for each network or
  browser, so one of them repeating a search that way three times does pass. Searches a user deleted are left out.

---

## Contributor checklist

When adding or changing an endpoint or a render path, ask:

- [ ] Untrusted input validated and constrained at the boundary (scheme, size,
      shape), allow-list style? (principle 1)
- [ ] Outbound request to a user-influenced URL? → vetted fetch wrapper.
      (principle 2)
- [ ] New storage location or media-fetching service? → its public URL is in
      `IMGPROXY_ALLOWED_SOURCES` with a trailing `/`, and any fetch base comes
      from server config or a signed claim, never request input. (principle 2)
- [ ] User data reaching HTML/attributes/links? → escape for the sink + allow-list
      URL schemes; avoid unsanitized `dangerouslySetInnerHTML`. (principle 3)
- [ ] Returning or mutating a resource by id (or via a user-scoped row)? →
      re-derive authorization from the resource; don't trust client ids.
      (principle 4)
- [ ] Logging? → no secrets or raw input in context. (principle 5)
- [ ] Unbounded array/number from the client? → cap it. (principle 6)
- [ ] User-supplied redirect target? → origin-validate it. (principle 7)
- [ ] New cookie-authenticated POST surface or new non-browser client? → it
      goes through `handleTrpcRequest`'s Origin gate (`isAllowedPostOrigin`);
      don't add a parallel route that skips it.
- [ ] New public API operation? → an `apiProcedure` in `api/router.ts` with
      a `meta.scope` (add a scope to `api/scopes.ts` if none fits) that calls
      an existing procedure through the caller; run `generate:openapi`. Don't
      accept an API credential anywhere else. Revoking an account's sessions
      somewhere new? → also call `revokeApiKeysForUser`.
- [ ] New path that signs someone in (creates an `AppSession`)? → if
      `getTwoFactorStatus` says two-factor is on, set the pending cookie and
      send them to `/auth/two-factor` instead, unless the path is itself two
      factors (a user-verified passkey).
- [ ] New change to how someone signs in (a factor, a credential, who else
      can get in)? → refuse it unless `isRecentlyAuthenticated(ctx.session)`,
      returning `reauthRequired` so the UI's `ReauthModal` can confirm and
      retry.
- [ ] A control like the above already exists? → reuse it, don't fork it.
      (principle 8)
