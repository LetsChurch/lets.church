# Let's Church API

The public REST API at `https://lets.church/api/v1`. It lets a script, an
integration or one of our native apps upload media to a channel and manage
its metadata without the dashboard.

- **Contract:** `packages/web/openapi/api.json` (OpenAPI 3.1), also served at
  `/api/v1/openapi.json`. Generate clients from it. Each operation's scope is
  in its `security` requirement (`bearer: [<scope>]`).
- **Public docs:** `/about/api` (`routes/_main/about/api.tsx`) for developers,
  with an operation list read from the snapshot, and `/about/api/llms.txt`
  (`api/llms-txt.ts`) for AI assistants, with every operation's parameters,
  body and response rendered from the live document. Facts both state (errors,
  limits, examples) live in `api/guide.ts`; update the prose in both when
  behavior they describe changes.
- **Security model:** the "Public API" section of `docs/security.md`.

## How it's built

The API is a tRPC router, `apiRouter` in `packages/web/src/api/router.ts`,
served as REST by [`trpc-to-openapi`](https://github.com/mcampa/trpc-to-openapi).
Each procedure declares its REST path and scope in `meta`, and its zod input
and output schemas generate the OpenAPI document. There is one definition, so
the docs, the validation and the generated clients can't drift apart.

API procedures are thin. Each calls the existing dashboard procedures through
`appRouter.createCaller(ctx)` as the credential's owner, so permission checks,
limits and side effects stay in one place. The API layer adds REST shapes,
scopes, channel restrictions and idempotency.

| File                      | What it does                                                           |
| ------------------------- | ---------------------------------------------------------------------- |
| `api/router.ts`           | The operations                                                         |
| `api/schemas.ts`          | Input and output schemas (named components in the document)            |
| `api/scopes.ts`           | The scope catalog and its categories (used by the key UI and OIDC)     |
| `api/auth.ts`             | Bearer authentication, rate limits, the tRPC context                   |
| `api/procedure.ts`        | `apiProcedure`: scope and channel checks for every operation           |
| `api/idempotency.ts`      | `idempotencyKey` replay                                                |
| `api/handler.server.ts`   | The `/api/v1/*` handler: auth first, then the bridge, sanitized errors |
| `api/document.ts`         | Builds the OpenAPI document                                            |
| `api/openapi-snapshot.ts` | `pnpm generate:openapi` / `pnpm check:openapi`                         |

### Changing the API

1. Add or change a procedure in `api/router.ts` on `apiProcedure`, with
   `meta.scope` and `meta.openapi` (method, path, tags, summary,
   `errorResponses`). A procedure without a scope fails closed.
2. Give it strict input and output schemas in `api/schemas.ts`. Output schemas
   are required; dates go out as ISO strings.
3. Run `pnpm --filter @letschurch/web generate:openapi` and commit
   `openapi/api.json`. CI runs `check:openapi` and fails if the snapshot is
   stale, so every contract change shows up in review.
   Then run `pnpm --filter @letschurch/browser-extension generate:api` so
   the extension's types follow; its `check:api` fails CI otherwise.
4. Changes must stay backward compatible within `/api/v1`. Add optional
   fields and new operations freely. Removing or renaming anything needs a new
   version.

## Authentication

Send one header on every request:

```
Authorization: Bearer <credential>
```

There are two kinds of credential:

- **API keys** (`lc_…`), for scripts and integrations. Create one on the
  account Security page. A key is shown once, has the permissions chosen when
  it was made, can be limited to some channels, and can expire. Deleting a
  key, or a ban on its owner, takes effect on the next request.
- **OAuth access tokens** from our OIDC provider, for first-party native apps.
  The token's `scope` claim must include API scopes. A client receives API
  scopes only if its OIDC client configuration (`util/oidc/clients.ts`) lists
  them. Today that's the mirror browser extension (`lets.church-mirror`).

A credential can never do more than its owner can do in the dashboard, and it
never has site-admin powers.

## Scopes

| Category | Scope            | Allows                                                                   |
| -------- | ---------------- | ------------------------------------------------------------------------ |
| Account  | `account:read`   | `GET /me`: the owner and the channels they can upload to                 |
| Uploads  | `uploads:read`   | Read uploads, processing status and speaker labels                       |
| Uploads  | `uploads:write`  | Create, upload, edit and cancel uploads, thumbnails, speaker attribution |
| Series   | `series:read`    | List a channel's series                                                  |
| Series   | `series:write`   | Create series                                                            |
| Speakers | `speakers:read`  | List a channel's speakers                                                |
| Speakers | `speakers:write` | Create speakers                                                          |

The key form lets the user pick a whole category or individual scopes. A
request without the operation's scope answers 403 and names the missing scope.

## Uploading a file

1. `POST /channels/{channelId}/uploads` with the metadata, `fileName`,
   `mimeType`, `sizeBytes` and an `idempotencyKey`. The response has the
   `upload` and a `multipart` object: `id`, `key`, `partSize` and one
   presigned `partUrls` entry per part.
2. Split the file into `partSize` chunks (the last may be smaller). `PUT` each
   chunk to its URL in order and keep each response's `ETag` header. Part URLs
   expire after 12 hours.
3. `POST …/uploads/{uploadId}/complete` with `multipart: { id, key }` and the
   ETags in part order. Processing (transcoding, then transcription) starts.
4. Poll `GET …/uploads/{uploadId}` for `status`, `transcoding` and
   `transcriptReady`. Once the transcript is ready, attribute speakers with
   `PUT …/primary-speaker` or `PUT …/speaker-labels`. Before then they answer 409.

Importing from another platform? `POST /channels/{channelId}/uploads/find-duplicates`
first checks up to 100 candidates against the channel's uploads (title,
publish date, length, file name) so you can skip ones already there.

To give up, `POST …/uploads/{uploadId}/abort` deletes the upload and its
partial file. An upload whose file never completes is deleted automatically
two days after it was created.

A custom thumbnail works the same way, through `…/thumbnail`,
`…/thumbnail/complete` and `…/thumbnail/abort`. It must be completed before
the media file's `/complete`: after that the upload no longer accepts one.

## Retrying requests

The operations that create something (uploads, thumbnails, series, speakers)
take an optional `idempotencyKey`: a UUID you generate once per operation and
resend unchanged on every retry of that operation.

- A retry with the same key and body returns the original result and doesn't
  create a duplicate. A replayed upload comes back with freshly presigned part
  URLs.
- 409 means the first request with that key is still running. Retry shortly.
- 422 means the key was already used for a different body. That is a client
  bug: use a new key for each operation.
- Keys expire after 24 hours.

Other writes (`PATCH`, `PUT`, complete) are safe to retry as they are. A
retried abort succeeds while the delete is still running and returns 404 once
the upload is gone.

## First-party clients

- **Mirror browser extension** (`packages/browser-extension`): OIDC client
  `lets.church-mirror`. Its request and response types are generated from
  `openapi/api.json` into `src/lib/api.gen.ts` by `pnpm generate:api`
  (`packages/openapi-codegen`, which wraps openapi-typescript with the
  TypeScript 5 it needs), and its `check:api` fails CI when they're stale. So
  an API change that breaks the extension fails its typecheck.

## Errors

Errors are JSON:

```json
{
  "code": "FORBIDDEN",
  "message": "This credential is missing the \"series:write\" scope."
}
```

| Status | When                                                                                                                              |
| ------ | --------------------------------------------------------------------------------------------------------------------------------- |
| 400    | The request failed validation. `issues` lists each problem and its `path`.                                                        |
| 401    | Missing, invalid, deleted or expired credential                                                                                   |
| 403    | The credential lacks the scope, or the owner isn't allowed in the channel                                                         |
| 404    | Not found, or in a channel the credential is not allowed to use                                                                   |
| 409    | Conflicts with the current state: request still running, transcript not ready, or cancelling an upload that was already completed |
| 422    | An `idempotencyKey` reused for a different request                                                                                |
| 429    | Rate limited. Wait the number of seconds in `Retry-After`.                                                                        |
| 500    | Our fault. The message is always generic; the details are in our logs.                                                            |
| 503    | Scheduling a publish failed; the message says whether the rest was saved                                                          |

## Limits

- Each credential: a burst of 120 requests, refilling 2 per second. Creating
  uploads also has the dashboard's per-user limits.
- Failed authentication from one IP address: a burst of 20, then one every 30
  seconds. A working credential is never affected.
- Request bodies: 1 MiB.
- Files: up to 10,000 parts of `partSize` bytes.
