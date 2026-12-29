# listmonk's Users list

listmonk sends the newsletter and notices to account holders. The newsletter is
opt-in. The private **Users** list is for service notices, such as a change to
the privacy policy, and it follows the accounts in our database:

- An account that isn't deleted or banned and has a verified address is on the
  list, under that address (the last one verified, if it has several).
- Any other account isn't. Deleting or banning an account doesn't touch its
  newsletter subscription.
- An unsubscribe from the list and a blocklisting are never undone. Neither is a
  deletion: listmonk lets people delete themselves (`privacy.allow_wipe`), so an
  account whose recorded subscriber is gone isn't added again.

## How it stays in sync

Each account's subscriber is recorded in `app_user_listmonk_subscriber`, so a
changed address moves the same subscriber, with its newsletter subscription and
opt-outs.

1. **On each change.** Code that verifies or changes an address, or deletes,
   bans or unbans an account, calls `syncListmonkUser(appUserId)`
   (`packages/web/src/util/listmonk-sync.ts`) after it commits. The workflow
   reads the account's current state, so it can run any number of times.
2. **Nightly, as a backup.** `reconcileListmonkUsersWorkflow` compares every
   account with listmonk, syncs those that differ, and takes people without an
   account off the list. `corrected` in its log should be 0 (it warns
   otherwise): anything else points to a code path that doesn't call
   `syncListmonkUser`. If more than a tenth of the list (and more than 10 people)
   has no account, it logs an error and removes none of them. If more than half
   of the recorded subscribers are missing from listmonk, it fails and changes
   nothing.

If listmonk is ever rebuilt with new subscriber ids, empty
`app_user_listmonk_subscriber` first; the recorded ids would look like
deletions, or point at other people.

The rules are in `packages/temporal/src/util/listmonk-plan.ts`.

## Setup

The background worker needs `LISTMONK_INTERNAL_URL`, `LISTMONK_API_USER`,
`LISTMONK_API_TOKEN` and `LISTMONK_USERS_LIST_ID`, and skips the sync without
them. The API user needs `subscribers:get_all`, `subscribers:manage`,
`subscribers:sql_query` and `lists:manage_all`. The last one matters: without it
listmonk silently leaves out the lists the user can't manage, and an address
change then drops the person's subscriptions and opt-outs. In development the list id is unset: create a
private, single opt-in list in listmonk and put its id in `.envrc.local`.

## Rollout

An opt-out follows an account to a new address only once the account is linked.
So right after the first deploy, link them all instead of waiting for the night:
trigger the `reconcile-listmonk-users` schedule in the Temporal UI, and check that
its log says `failed: 0`.

Don't use listmonk's clean-up of orphaned subscribers without a reason: banned
and deleted accounts can be on no list, and one that is unbanned after its
subscriber was cleaned up counts as someone who deleted themselves. Deleting its
row in `app_user_listmonk_subscriber` lets it back on the list.

## Known limits

- An unsubscribe link in a mailing sent to an address the account has since left
  may not count, if the new address already had its own subscriber.
- If two accounts swap addresses before either is synced, an opt-out of one can
  end up on both. If that sync also fails half way, the opt-out can be lost.

## listmonk's API (checked on 5.1)

- `PUT /api/subscribers/:id` replaces the whole record. Lists that are left out
  are dropped, with their opt-outs.
- The same call sends the newsletter's confirmation email again if the person
  never confirmed. We only make it when an address changes, so the email goes to
  the new address.
- Creating a subscriber on a single opt-in list, and `PUT /api/subscribers/lists`,
  send nothing.
- Error messages can contain email addresses, so we don't log them.
