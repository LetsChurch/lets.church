import {
  AppUser,
  AppUserEmail,
  AppUserListmonkSubscriber,
  db,
  type TransactionClient,
} from '@letschurch/db';
import { and, desc, eq, isNotNull, sql } from 'drizzle-orm';

import { asError } from '../../util/activity-error';
import { withHeartbeat } from '../../util/heartbeat';
import {
  type Listmonk,
  ListmonkError,
  listmonkFromEnv,
  type Subscriber,
} from '../../util/listmonk';
import {
  hasOptedOut,
  planUsersList,
  type UsersListAccount,
  type UsersListStep,
} from '../../util/listmonk-plan';
import logger from '../../util/logger';

const moduleLogger = logger.child({
  module: 'temporal/activities/background/sync-listmonk-users',
});

type StepType = UsersListStep['type'];
type StepCounts = Partial<Record<StepType, number>>;

/**
 * Run a read, plan and apply with no other sync in between. The per-account
 * workflow keeps an account's own syncs in order, but the nightly run and a sync
 * that moves another account's subscriber are outside it. One lock for all:
 * syncs are few and short, and they can touch each other's subscribers. All
 * reads go through `tx`, so a waiting sync holds one connection, not two. The
 * wait is short because it takes one of the worker's few activity slots: with
 * listmonk hanging, waiting syncs would otherwise hold up every other job.
 */
function exclusively<T>(run: (tx: TransactionClient) => Promise<T>) {
  return db.transaction(async (tx) => {
    await tx.execute(sql`set local lock_timeout = '5s'`);
    await tx.execute(
      sql`select pg_advisory_xact_lock(hashtextextended('listmonk-users', 0))`,
    );
    return run(tx);
  });
}

/** Accounts with their verified address (the latest, if there are several). */
async function loadAccounts(
  client: Pick<TransactionClient, 'select'>,
  appUserId?: string,
) {
  const rows = await client
    .select({
      id: AppUser.id,
      deletedAt: AppUser.deletedAt,
      bannedAt: AppUser.bannedAt,
      email: AppUserEmail.email,
      subscriberId: AppUserListmonkSubscriber.subscriberId,
    })
    .from(AppUser)
    .leftJoin(
      AppUserEmail,
      and(
        eq(AppUserEmail.appUserId, AppUser.id),
        isNotNull(AppUserEmail.verifiedAt),
      ),
    )
    .leftJoin(
      AppUserListmonkSubscriber,
      eq(AppUserListmonkSubscriber.appUserId, AppUser.id),
    )
    .where(appUserId ? eq(AppUser.id, appUserId) : undefined)
    .orderBy(desc(AppUserEmail.verifiedAt), AppUserEmail.id);

  const accounts = new Map<
    string,
    UsersListAccount & { subscriberId: number | null }
  >();
  for (const row of rows) {
    if (accounts.has(row.id)) continue;
    accounts.set(row.id, {
      email: row.email,
      active: !row.deletedAt && !row.bannedAt,
      subscriberId: row.subscriberId,
    });
  }
  return accounts;
}

/**
 * Committed on its own, not with the lock's transaction: listmonk's side can't
 * be rolled back, so if a later step fails the link has to stay with it.
 */
async function link(appUserId: string, subscriberId: number) {
  await db.transaction(async (tx) => {
    await tx
      .delete(AppUserListmonkSubscriber)
      .where(eq(AppUserListmonkSubscriber.subscriberId, subscriberId));
    await tx
      .insert(AppUserListmonkSubscriber)
      .values({ appUserId, subscriberId })
      .onConflictDoUpdate({
        target: AppUserListmonkSubscriber.appUserId,
        set: { subscriberId },
      });
  });
}

async function apply(
  listmonk: Listmonk,
  appUserId: string,
  step: UsersListStep,
) {
  switch (step.type) {
    case 'create':
      return link(appUserId, (await listmonk.create(step.email)).id);
    case 'set-email':
      return listmonk.setEmail(step.subscriberId, step.email);
    case 'set-on-list':
      return listmonk.setOnUsersList(step.subscriberId, step.status);
    case 'remove-from-list':
      return listmonk.removeFromUsersList(step.subscriberId);
    case 'link':
      return link(appUserId, step.subscriberId);
  }
}

async function linkedAccount(tx: TransactionClient, subscriberId: number) {
  const row = await tx.query.AppUserListmonkSubscriber.findFirst({
    where: (t, { eq }) => eq(t.subscriberId, subscriberId),
    columns: { appUserId: true },
  });
  return row?.appUserId ?? null;
}

async function syncAccount(
  tx: TransactionClient,
  listmonk: Listmonk,
  appUserId: string,
  visited = new Set<string>(),
): Promise<UsersListStep[]> {
  visited.add(appUserId);
  const load = async () => {
    const account = (await loadAccounts(tx, appUserId)).get(appUserId);
    const byEmail = account?.email
      ? await listmonk.findByEmail(account.email)
      : null;
    return { account, byEmail };
  };
  let { account, byEmail } = await load();
  let linked = account?.subscriberId
    ? await listmonk.get(account.subscriberId)
    : null;
  let optedOutBefore = Boolean(account?.subscriberId && !linked);
  if (byEmail && byEmail.id !== account?.subscriberId) {
    // Another account's subscriber still has this address: that account changed
    // its own and hasn't been synced. Move it first, or this account would take
    // over its subscriber.
    const holder = await linkedAccount(tx, byEmail.id);
    if (holder && holder !== appUserId && !visited.has(holder)) {
      await syncAccount(tx, listmonk, holder, visited);
      ({ account, byEmail } = await load());
      if (linked && account?.subscriberId !== linked.id) {
        // The two accounts swapped addresses, and the other one took over this
        // one's subscriber.
        optedOutBefore = hasOptedOut(linked, listmonk.usersListId);
        linked = null;
      }
    }
  }
  if (!account) return [];

  const steps = planUsersList({
    account,
    linked,
    optedOutBefore,
    byEmail,
    usersListId: listmonk.usersListId,
  });
  for (const step of steps) await apply(listmonk, appUserId, step);
  return steps;
}

/** Bring the Users list in line with one account, as the database has it now. */
export async function syncListmonkUser(appUserId: string) {
  const listmonk = listmonkFromEnv();
  if (!listmonk) {
    moduleLogger.info('listmonk Users list is not configured, skipping');
    return;
  }
  const steps = await exclusively((tx) => syncAccount(tx, listmonk, appUserId));
  moduleLogger.info(
    { appUserId, context: { steps: steps.map((step) => step.type) } },
    'Synced account to the listmonk Users list',
  );
}

/** Then it's listmonk that is failing, not one account. */
const MAX_FAILURES_IN_A_ROW = 5;

/**
 * More strangers than this on the list looks like the wrong database or list,
 * not missed deletions.
 */
export function maxStrangers(members: number) {
  return Math.max(10, Math.floor(members / 10));
}

/**
 * The nightly backup: find accounts the events missed and sync them, and take
 * off the list anyone who has no account. Everything is planned from one
 * snapshot, then decided again from current data before it is changed, because
 * accounts keep changing meanwhile.
 */
export const reconcileListmonkUsers = withHeartbeat(async () => {
  const listmonk = listmonkFromEnv();
  if (!listmonk) {
    moduleLogger.info('listmonk Users list is not configured, skipping');
    return null;
  }

  const accounts = await loadAccounts(db);
  const subscribers = await listmonk.all();
  const byId = new Map(subscribers.map((s) => [s.id, s]));
  const byEmail = new Map(subscribers.map((s) => [s.email.toLowerCase(), s]));

  // Each would be taken as someone who deleted themselves, and never added
  // again. Inactive accounts don't count: their subscribers can be on no list,
  // which listmonk's own clean-up of orphans deletes.
  const recorded = [...accounts.values()].flatMap(
    ({ active, subscriberId }) => (active && subscriberId) || [],
  );
  const missing = recorded.filter((id) => !byId.has(id)).length;
  // Half, because real self-deletions add up over the years.
  if (missing > 10 && missing > recorded.length / 2) {
    throw new Error(
      `listmonk has no subscriber for ${missing} of ${recorded.length} linked accounts; changed nothing (see docs/listmonk.md)`,
    );
  }

  const counts: StepCounts = {};
  let failed = 0;
  let failedInARow = 0;
  const attempt = async (
    who: { appUserId: string } | { context: { subscriberId: number } },
    run: () => Promise<void>,
  ) => {
    try {
      await run();
      failedInARow = 0;
    } catch (error) {
      // The account's row was deleted meanwhile.
      if (
        'appUserId' in who &&
        (await loadAccounts(db, who.appUserId)).size === 0
      ) {
        return;
      }
      failed += 1;
      moduleLogger.error(
        { ...who, err: asError(error) },
        'Could not sync with the listmonk Users list',
      );
      if (error instanceof ListmonkError && error.refused) return;
      failedInARow += 1;
      if (failedInARow === MAX_FAILURES_IN_A_ROW) {
        throw new Error('listmonk keeps failing; stopped the nightly run');
      }
    }
  };
  const known = new Set<number>();
  for (const [appUserId, account] of accounts) {
    const linked = byId.get(account.subscriberId ?? -1) ?? null;
    const holder = byEmail.get(account.email?.toLowerCase() ?? '') ?? null;
    if (linked) known.add(linked.id);
    if (holder) known.add(holder.id);
    const plan = planUsersList({
      account,
      linked,
      optedOutBefore: account.subscriberId !== null && !linked,
      byEmail: holder,
      usersListId: listmonk.usersListId,
    });
    if (plan.length === 0) continue;
    await attempt({ appUserId }, async () => {
      const steps = await exclusively((tx) =>
        syncAccount(tx, listmonk, appUserId),
      );
      for (const { type } of steps) counts[type] = (counts[type] ?? 0) + 1;
    });
  }

  const onList = (subscriber: Subscriber) =>
    subscriber.lists.some(
      (list) =>
        list.id === listmonk.usersListId &&
        list.subscription_status !== 'unsubscribed',
    );
  const members = subscribers.filter(onList);
  const strangers = members.filter((s) => !known.has(s.id));
  let strangersRemoved = 0;
  if (strangers.length > maxStrangers(members.length)) {
    moduleLogger.error(
      { context: { strangers: strangers.length, members: members.length } },
      'Too many people on the listmonk Users list have no account; removed none',
    );
  } else {
    for (const { id } of strangers) {
      await attempt({ context: { subscriberId: id } }, () =>
        exclusively(async (tx) => {
          const current = await listmonk.get(id);
          if (!current || !onList(current)) return;
          if (await linkedAccount(tx, id)) return;
          const holder = await tx.query.AppUserEmail.findFirst({
            where: (t, { eq }) => eq(t.email, current.email),
            columns: { appUserId: true },
          });
          // An account can have a second verified address, but it's on the list
          // under one.
          const account =
            holder &&
            (await loadAccounts(tx, holder.appUserId)).get(holder.appUserId);
          if (account?.email?.toLowerCase() === current.email.toLowerCase()) {
            return;
          }
          await listmonk.removeFromUsersList(id);
          strangersRemoved += 1;
        }),
      );
    }
  }

  // Linking changes nothing in listmonk. Anything else is an account whose
  // event was missed: look for a code path that doesn't call syncListmonkUser.
  const { link: linkedCount = 0, ...corrections } = counts;
  const corrected =
    Object.values(corrections).reduce((sum, n) => sum + n, 0) +
    strangersRemoved;
  const summary = {
    accounts: accounts.size,
    linked: linkedCount,
    corrected,
    corrections,
    strangersRemoved,
    failed,
  };
  moduleLogger[corrected > 0 ? 'warn' : 'info'](
    { context: summary },
    'Reconciled the listmonk Users list',
  );
  if (failed > 0) {
    throw new Error(`${failed} people could not be synced to listmonk`);
  }
  return summary;
});
