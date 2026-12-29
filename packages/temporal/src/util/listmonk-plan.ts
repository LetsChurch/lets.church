import type { Subscriber } from './listmonk';

export type UsersListAccount = {
  /** The account's verified address, if it has one. */
  email: string | null;
  /** Not deleted or banned. */
  active: boolean;
};

export type UsersListStep =
  | { type: 'create'; email: string }
  | { type: 'set-email'; subscriberId: number; email: string }
  | {
      type: 'set-on-list';
      subscriberId: number;
      status: 'confirmed' | 'unsubscribed';
    }
  | { type: 'remove-from-list'; subscriberId: number }
  | { type: 'link'; subscriberId: number };

function usersListStatus(subscriber: Subscriber, usersListId: number) {
  return subscriber.lists.find((list) => list.id === usersListId)
    ?.subscription_status;
}

export function hasOptedOut(subscriber: Subscriber, usersListId: number) {
  return (
    subscriber.status === 'blocklisted' ||
    usersListStatus(subscriber, usersListId) === 'unsubscribed'
  );
}

/**
 * What it takes to bring listmonk in line with one account (docs/listmonk.md).
 * An active account with a verified address is on the Users list, under that
 * address; any other account isn't. Three things are never undone: an
 * unsubscribe from the list, a blocklisting, and someone deleting themselves
 * from listmonk.
 */
export function planUsersList({
  account,
  linked,
  optedOutBefore,
  byEmail,
  usersListId,
}: {
  account: UsersListAccount;
  /** The subscriber recorded for this account. */
  linked: Subscriber | null;
  /**
   * Nothing in listmonk shows it any more, but the account's person opted out:
   * the recorded subscriber was deleted there, or another account took it over.
   */
  optedOutBefore: boolean;
  /** The subscriber holding the account's address. */
  byEmail: Subscriber | null;
  usersListId: number;
}): UsersListStep[] {
  const statusOf = (subscriber: Subscriber) =>
    usersListStatus(subscriber, usersListId);
  // An unsubscribed row stays: it is the only record of the opt-out.
  const remove = (subscriber: Subscriber | null): UsersListStep[] => {
    const status = subscriber && statusOf(subscriber);
    return status && status !== 'unsubscribed'
      ? [{ type: 'remove-from-list', subscriberId: subscriber.id }]
      : [];
  };

  const { email, active } = account;
  if (!email) return remove(linked);
  const target = byEmail ?? linked;
  if (!target)
    return active && !optedOutBefore ? [{ type: 'create', email }] : [];

  // The address already had its own subscriber, so that one takes over.
  const replaced = linked && linked.id !== target.id ? linked : null;
  const optedOut =
    optedOutBefore || (replaced !== null && hasOptedOut(replaced, usersListId));

  // Coming off the list goes first: listmonk can refuse an address.
  const steps: UsersListStep[] = active || optedOut ? [] : remove(target);
  // Also for an inactive account: left at the old address, its subscriber
  // would go to whoever has that address next.
  if (target.email.toLowerCase() !== email.toLowerCase()) {
    steps.push({ type: 'set-email', subscriberId: target.id, email });
  }

  // Before the link, so that an opt-out isn't lost if the link fails.
  const status = statusOf(target);
  if (optedOut) {
    if (status !== 'unsubscribed') {
      steps.push({
        type: 'set-on-list',
        subscriberId: target.id,
        status: 'unsubscribed',
      });
    }
  } else if (active && !status && target.status !== 'blocklisted') {
    steps.push({
      type: 'set-on-list',
      subscriberId: target.id,
      status: 'confirmed',
    });
  }

  if (linked?.id !== target.id) {
    steps.push({ type: 'link', subscriberId: target.id });
  }
  // Last: the target has any opt-out now, and is linked, so it can't get lost.
  // Left here, it would pass to whoever has the old address next.
  if (replaced && replaced.status !== 'blocklisted' && statusOf(replaced)) {
    steps.push({ type: 'remove-from-list', subscriberId: replaced.id });
  }
  return steps;
}
