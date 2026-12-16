import { setNotificationChannels } from '@letschurch/temporal/util/notification-store';
import { verifyUnsubscribeToken } from '@letschurch/temporal/util/notification-unsubscribe';
import { useMutation } from '@tanstack/react-query';
import { createFileRoute, Link } from '@tanstack/react-router';
import { useEffect, useState } from 'react';
import { z } from 'zod';

import { Anchor, Button, Text, Title } from '@/components/ui';
import { useTRPC } from '@/trpc/react';

export const Route = createFileRoute('/_main/notifications/unsubscribe')({
  validateSearch: z.object({ token: z.string().max(200).catch('') }),
  component: UnsubscribePage,
  head: () => ({
    meta: [
      { title: "Unsubscribe · Let's Church" },
      { name: 'robots', content: 'noindex, nofollow' },
      // The URL holds the unsubscribe token.
      { name: 'referrer', content: 'no-referrer' },
    ],
  }),
  server: {
    handlers: {
      // RFC 8058 one-click: the mail provider POSTs the email's
      // List-Unsubscribe URL. People opening the link get the page below,
      // because link scanners also follow links and must not unsubscribe anyone.
      POST: async ({ request }) => {
        const token = new URL(request.url).searchParams.get('token') ?? '';
        const claim = verifyUnsubscribeToken(token);
        if (!claim) return new Response('Invalid link', { status: 400 });
        await setNotificationChannels(claim.appUserId, claim.kind, {
          email: false,
        });
        return new Response('Unsubscribed');
      },
    },
  },
});

function UnsubscribePage() {
  const search = Route.useSearch();
  // Keep the token here and out of the history entry: PostHog is off for now
  // (__root.tsx), but not if they go on, reload, and then come Back.
  const [token] = useState(search.token);
  useEffect(() => {
    window.history.replaceState(
      window.history.state,
      '',
      window.location.pathname,
    );
  }, []);
  const trpc = useTRPC();
  const unsubscribe = useMutation(
    trpc.notifications.unsubscribeEmail.mutationOptions(),
  );

  return (
    <div className="mx-auto flex max-w-[520px] flex-col items-center gap-5 px-4 py-20 text-center">
      <Title order={1}>
        {unsubscribe.isSuccess ? 'Unsubscribed' : 'Unsubscribe'}
      </Title>
      {unsubscribe.isSuccess ? (
        <Text role="status">
          You won't get “{unsubscribe.data.label}” emails any more.
        </Text>
      ) : (
        <>
          <Text>Stop getting this kind of notification by email?</Text>
          <Button
            loading={unsubscribe.isPending}
            onClick={() => unsubscribe.mutate({ token })}
          >
            Unsubscribe
          </Button>
          {unsubscribe.isError ? (
            <p role="alert" className="text-sm text-red-600 dark:text-red-400">
              {unsubscribe.error.message}
            </p>
          ) : null}
        </>
      )}
      <Anchor component={Link} to="/dashboard/account/notifications">
        All notification settings
      </Anchor>
    </div>
  );
}
