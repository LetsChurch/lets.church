# Notifications

Signed-in users hear about things on the site (the header bell), by email and by
web push. They choose per kind and channel at `/dashboard/account/notifications`.

| Kind                | Who                                              | Email by default       |
| ------------------- | ------------------------------------------------ | ---------------------- |
| `NEW_UPLOAD`        | A channel's followers                            | No (opt-in, one daily digest at 8:00 Eastern) |
| `COMMENT_REPLY`     | The author of the comment replied to             | Yes                    |
| `UPLOAD_COMMENT`    | The uploader, while still a member of the channel | Yes                   |
| `PROCESSING_FAILED` | The channel's admins                             | Yes                    |

On-site and push are on by default for every kind; push also needs a browser the
user turned it on in. Security, donation and account emails aren't notifications
and can't be turned off here. Defaults and wording live in
`packages/temporal/src/util/notifications.ts`, shared by the web app and worker.

## How it works

A `notification` row is both the on-site notification and the delivery queue:
`email_due_at` and `push_due_at` are set while that message is still owed. The
`process-notifications` schedule runs `processNotificationsWorkflow` every
minute, which announces new uploads, then sends due push, then due email. Runs
never overlap. Rows are deleted after 90 days.

Text is not stored. It is rendered from the linked rows, and every read and
delivery applies `visibleNotification`, so a notification disappears when its
media goes private or its comment is hidden.

### New uploads

`announceNewUploads` looks for uploads with `announcement = 'PENDING'` that are
public, transcoded, in an approved channel, and not flagged by moderation. It
checks state rather than hooking each way to publish, so direct uploads, edits,
schedules, imports and the API are all covered, and each upload is announced
once.

- **Screened and saved first:** an upload waits until moderation has screened it
  as it now reads (the screen after processing, since an edit's can run
  before the transcript is stored; then one for each later edit, or an admin's
  review) and
  until someone has saved its details. A dashboard upload starts with a title
  guessed from its file name and `awaitingDetails` set; any save clears it,
  as does publishing from the uploads list.
  Imports, the API and live streams come with a title and don't wait for a save.
  After 24 hours from when it became public and playable (`announceableSince`),
  or was last transcribed or edited, it's announced
  anyway. A flagged upload waits for an admin however long that takes.
- **Back catalogs** aren't announced: an upload dated more than 14 days before
  it was added is marked `SUPPRESSED`. So is everything that existed before this
  feature, and an import whose source gives no date (`dateUnknown`).
- **Never your own:** people who share a channel hear about each other's
  uploads, not their own.
- **Grouping:** a follower gets one notification per channel per digest day.
  Later uploads add to it ("3 new uploads from …") without another push.
  The row lists the uploads, and reading it counts only those still public and
  not flagged. Unfollowing the channel stops any email or push still due.

### Comments and failures

`media.createComment` calls `notifyAboutComment`. Email and push wait two
minutes for the moderation screen, and are not sent for a flagged comment.
Upload and import failures keep their existing emails, now only to admins who
want them, plus on-site and push.

### Web push

`public/push-sw.js` only shows and opens notifications; it has no fetch handler
and caches nothing. Push is offered after a follow or a comment, never on page
load, and once per browser.

A `push_subscription` belongs to the session that registered it. Signing out,
revoking the session or its expiry stops push to that browser. `refreshPush`
moves it to the user's new session, but never to a different user.

On iPhone and iPad, push works only after adding the site to the Home Screen;
the settings page says so. The native iOS app will need APNs: `platform` has an
`IOS` value for it, but nothing sends to it yet.

## Configuration

| Variable            | Where                  |
| ------------------- | ---------------------- |
| `VAPID_PUBLIC_KEY`  | web, background worker |
| `VAPID_PRIVATE_KEY` | background worker only |

Generate a pair with
`pnpm --filter @letschurch/temporal exec web-push generate-vapid-keys`. Without
them everything else works and push isn't offered. `docker-compose.yml` has a
development pair; never use it in production. Replacing the pair stops push to
each browser until its next visit, when it subscribes again.

Unsubscribe links are signed with a key derived from
`PASSWORDLESS_EMAIL_ENCRYPTION_KEY`; rotating that breaks links in emails already
sent.

## Tests

Unit tests run in CI. The database tests need a database:

```sh
docker exec -e RUN_DATABASE_INTEGRATION_TESTS=1 letschurch_dev-web-1 sh -c \
  'cd /usr/src/app/packages/temporal && pnpm exec vitest run notifications.integration'
```

Stop the background worker first, or its sweep competes for the test's uploads.
