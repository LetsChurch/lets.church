# Notifications

Signed-in users hear about things on the site (the header bell), by email and by
web push. They choose per kind and channel at `/dashboard/account/notifications`.

| Kind                | Who                                              | Email by default       |
| ------------------- | ------------------------------------------------ | ---------------------- |
| `NEW_UPLOAD`        | A channel's followers                            | No (opt-in, one daily digest at 8:00 Eastern) |
| `COMMENT_REPLY`     | The author of the comment replied to             | Yes                    |
| `UPLOAD_COMMENT`    | The uploader, while still a member of the channel | Yes                   |
| `PROCESSING_FAILED` | The channel's admins                             | Yes                    |
| `SERIES_SUGGESTED`  | The channel's admins, for new imported uploads Jev matched to a series | Yes (no push by default) |

On-site is on by default for every kind, and push for every kind but
`SERIES_SUGGESTED`; push also needs a browser the
user turned it on in. Security, donation and account emails aren't notifications
and can't be turned off here. Defaults and wording live in
`packages/temporal/src/util/notifications.ts`, shared by the web app and worker.

## How it works

A `notification` row is both the on-site notification and the delivery queue:
`email_due_at` and `push_due_at` are set while that message is still owed.
Everything is driven by events; nothing polls. The workflows are in
`workflows/background/notifications.ts`:

- `announceUploadWorkflow`, one per upload, tells followers once the upload is
  ready. Finishing its media starts it, and every other event that could make
  the upload ready wakes it (signal-with-start). It checks the upload's current
  state each time, so the order of events doesn't matter. It ends when the
  upload is announced, or is too old to be (the cutoff below).
- `announceChannelWorkflow` does that for a channel whose uploads may all have
  become announceable at once, in one pass over its followers, then wakes each
  upload's own workflow.
- `deliverNotificationsWorkflow`, a single run, sends push and email. It sleeps
  until the next one is due (a comment's two minutes, the morning digest, a
  retry), is woken when a notification is created, and exits when nothing is
  owed. There is only one run, so an email isn't sent twice.

`processNotificationsWorkflow` is left from when a schedule did this every
minute: its last run hands over to the workflows above and deletes the schedule.

Announcing uploads and claiming or settling deliveries each change many rows, so
they take turns through `withNotificationQueue`, a database lock.

Signals are sent after the database write. The Temporal client retries a failed
call, and an activity that dies in between is retried, but there is no sweep to
catch a signal that is lost all the same: that upload waits for its next event,
or the end of its workflow's current wait. **Code that changes whether an upload can be announced must wake its
announcer**: `wakeAnnouncers` or `announceChannelUploads` in web
(`util/notification-wake.ts`), `wakeAnnouncer` in the worker (a workflow step of
its own if a retry of the write would skip it). Code that creates notifications
calls `wakeDelivery`.

| Event                                              | Wakes it from                    |
| -------------------------------------------------- | -------------------------------- |
| Transcoding finished, transcription finished or failed | `updateUploadRecord` activity    |
| Moderation screen finished                         | `screenUploadModeration` activity |
| Scheduled publish                                  | `scheduledPublishUploadWorkflow` |
| Details saved, visibility changed                  | `channels.ts` (`announceChannelWorkflow` for more than 10 at once) |
| Moderation review                                  | `admin-moderation.ts`            |
| Channel approved, made public, or left unscreened  | `announceChannelWorkflow` |

Rows are deleted after 90 days.

Text is not stored. It is rendered from the linked rows, and every read and
delivery applies `visibleNotification`, so a notification disappears when its
media goes private or its comment is hidden.

### New uploads

An upload is announced when it has `announcement = 'PENDING'` and is public,
transcoded, in an approved channel, and not flagged by moderation. Each upload is
announced once.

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
  anyway. A flagged upload waits for an admin, until the cutoff.
- **Recent only:** an upload that still can't be announced (private, flagged, in
  an unapproved channel) 30 days after it was added, or after the date it was
  published or is scheduled for, is marked `SUPPRESSED` and never is.
- **Back catalogs** aren't announced: an upload dated more than 14 days before
  it was added is marked `SUPPRESSED`. So is everything that existed before this
  feature, and an import whose source gives no date (`dateUnknown`).
- **Never your own:** people who share a channel hear about each other's
  uploads, not their own.
- **Grouping:** a follower gets one notification per channel per digest day.
  Later uploads add to it ("3 new uploads from …") without another push. The
  push waits a minute, so uploads published together are counted in it.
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

Stop the background worker first, or its workflows compete for the test's uploads.
