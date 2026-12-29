import {
  APPROVAL_STATUS_LABELS,
  APPROVAL_VERDICT_LABELS,
  type ApprovalReport,
} from '@letschurch/temporal/util/approval-report';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Link } from '@tanstack/react-router';
import type { ReactNode } from 'react';

import { LcModal, ModalHeader } from '@/components/lc-modal';
import { Badge, Button, Text, Title } from '@/components/ui';
import { showFailure } from '@/components/ui/notifications';
import { useTRPC } from '@/trpc/react';
import { formatDate } from '@/util/format';
import { safeHttpHref } from '@/util/safe-url';

export type ApprovalResearchSubject = {
  kind: 'channel' | 'organization';
  id: string;
  name: string;
};

const VERDICT_COLORS = {
  LOOKS_GOOD: 'green',
  NEEDS_REVIEW: 'orange',
  CONCERNS: 'red',
} as const satisfies Record<ApprovalReport['verdict'], string>;

const POLL_MS = 5_000;

export function ApprovalResearchModal({
  subject,
  onClose,
}: {
  subject: ApprovalResearchSubject | null;
  onClose: () => void;
}) {
  return (
    <LcModal.Root
      open={subject !== null}
      onOpenChange={(open) => {
        if (!open) onClose();
      }}
    >
      <LcModal.Portal>
        <LcModal.Backdrop />
        <LcModal.Popup size="xl">
          <ModalHeader title={`Approval research: ${subject?.name ?? ''}`} />
          {subject ? <Research key={subject.id} subject={subject} /> : null}
        </LcModal.Popup>
      </LcModal.Portal>
    </LcModal.Root>
  );
}

function Research({ subject }: { subject: ApprovalResearchSubject }) {
  const trpc = useTRPC();
  const queryClient = useQueryClient();
  const input = { kind: subject.kind, id: subject.id };
  const { data, isError } = useQuery(
    trpc.dashboard.admin.approvals.get.queryOptions(input, {
      refetchInterval: ({ state }) =>
        state.data?.status === 'PENDING' ? POLL_MS : false,
    }),
  );
  const run = useMutation(
    trpc.dashboard.admin.approvals.research.mutationOptions({
      onSuccess: () =>
        queryClient.invalidateQueries({
          queryKey: trpc.dashboard.admin.approvals.get.queryKey(input),
        }),
      onError: (error) => showFailure({ message: error.message }),
    }),
  );

  if (!data) {
    return (
      <Text size="sm" c="dimmed" role="status">
        {isError ? 'Could not load the research.' : 'Loading…'}
      </Text>
    );
  }
  const { report, checks, status, screened } = data;
  const running = status === 'PENDING';

  return (
    <div className="flex flex-col gap-5">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div role="status" className="flex flex-wrap items-center gap-2">
          {report ? (
            <Badge color={VERDICT_COLORS[report.verdict]} variant="light">
              {APPROVAL_VERDICT_LABELS[report.verdict]}
            </Badge>
          ) : null}
          <Text size="sm" c="dimmed">
            {running
              ? 'Researching…'
              : status === 'FAILED'
                ? 'The last research did not finish.'
                : status === null
                  ? 'Not researched yet.'
                  : data.researchedAt
                    ? `Researched ${formatDate(data.researchedAt)}`
                    : ''}
          </Text>
        </div>
        <Button
          size="xs"
          variant="outline"
          loading={run.isPending}
          onClick={() => run.mutate(input)}
        >
          {report ? 'Research Again' : 'Run Research'}
        </Button>
      </div>

      <Section title="Submitted">
        {data.submittedLinks.length > 0 ? (
          <Sources urls={data.submittedLinks} />
        ) : (
          <Text size="sm" c="dimmed">
            No links.
          </Text>
        )}
        {data.reviewerNotes ? (
          <Text size="sm" className="break-words whitespace-pre-wrap">
            {data.reviewerNotes}
          </Text>
        ) : (
          <Text size="sm" c="dimmed">
            No notes for reviewers.
          </Text>
        )}
      </Section>

      {report ? (
        <>
          <Section title="Summary">
            <Text size="sm">{report.summary}</Text>
            <Text size="xs" c="dimmed">
              Written by AI from public web pages. Check the sources before
              relying on it.
            </Text>
          </Section>

          {report.concerns.length > 0 || (screened?.length ?? 0) > 0 ? (
            <Section title="Concerns">
              {report.concerns.map((concern) => (
                <Finding key={concern.detail} {...concern} />
              ))}
              {screened?.map((flag) => (
                <Text key={flag.id} size="sm">
                  Page screen: {flag.label} (
                  {Math.round(flag.probability * 100)}%)
                </Text>
              ))}
            </Section>
          ) : null}

          {screened ? null : (
            <Text size="sm" c="dimmed">
              The second check of the pages (Jev) did not run.
            </Text>
          )}

          <Section
            title="Is It a Real Ministry?"
            status={APPROVAL_STATUS_LABELS[report.ministry.status]}
          >
            <Finding {...report.ministry} />
          </Section>

          <Section
            title="Is the Creator Connected to It?"
            status={APPROVAL_STATUS_LABELS[report.submitter.status]}
          >
            {checks?.emailMatchesWebsite ? (
              <Text size="sm">
                Their verified email is at the submitted website’s domain.
              </Text>
            ) : null}
            <Finding {...report.submitter} />
          </Section>

          <Section title="Beliefs">
            <Finding {...report.beliefs} />
          </Section>

          {report.leaders.length > 0 ? (
            <Section title="Leaders">
              {report.leaders.map((leader) => (
                <Finding
                  key={`${leader.name}-${leader.role}`}
                  detail={`${leader.name}: ${leader.role}`}
                  sourceUrls={leader.sourceUrls}
                />
              ))}
            </Section>
          ) : null}

          {report.links.length > 0 ? (
            <Section title="Website and Accounts">
              {report.links.map((link) => (
                <Finding
                  key={link.url}
                  detail={`${link.label} (${
                    { YES: 'theirs', UNSURE: 'unsure', NO: 'not theirs' }[
                      link.belongs
                    ]
                  }): ${link.note}`}
                  sourceUrls={[link.url]}
                />
              ))}
            </Section>
          ) : null}

          {report.couldNotCheck.length > 0 ? (
            <Section title="Couldn’t Check">
              {report.couldNotCheck.map((item) => (
                <Text key={item} size="sm">
                  {item}
                </Text>
              ))}
            </Section>
          ) : null}
        </>
      ) : null}

      {checks && checks.similar.length > 0 ? (
        <Section title="Already on Let’s Church">
          {checks.similar.map((match) => (
            <Text key={match.id} size="sm">
              {match.kind === 'channel' ? (
                <Link
                  to="/dashboard/channels/$channelId"
                  params={{ channelId: match.id }}
                  className="underline"
                >
                  {match.name}
                </Link>
              ) : match.kind === 'church' ? (
                <Link
                  to="/dashboard/churches/$churchId"
                  params={{ churchId: match.id }}
                  className="underline"
                >
                  {match.name}
                </Link>
              ) : (
                <Link
                  to="/dashboard/organizations/$orgId"
                  params={{ orgId: match.id }}
                  className="underline"
                >
                  {match.name}
                </Link>
              )}{' '}
              ({match.kind}, {match.approved ? 'approved' : 'pending'})
            </Text>
          ))}
        </Section>
      ) : null}
    </div>
  );
}

function Section({
  title,
  status,
  children,
}: {
  title: string;
  status?: string;
  children: ReactNode;
}) {
  return (
    <section className="flex flex-col gap-2">
      <div className="flex flex-wrap items-center gap-2">
        <Title order={3} className="text-base">
          {title}
        </Title>
        {status ? (
          <Badge size="sm" color="gray" variant="light">
            {status}
          </Badge>
        ) : null}
      </div>
      {children}
    </section>
  );
}

function Finding({
  detail,
  sourceUrls,
}: {
  detail: string;
  sourceUrls: string[];
}) {
  return (
    <div className="flex flex-col gap-0.5">
      <Text size="sm">{detail}</Text>
      <Sources urls={sourceUrls} />
    </div>
  );
}

function Sources({ urls }: { urls: string[] }) {
  const links = urls.flatMap((url) => safeHttpHref(url) ?? []);
  if (links.length === 0) {
    return (
      <Text size="xs" c="dimmed">
        No source.
      </Text>
    );
  }
  return (
    <ul className="flex flex-col">
      {links.map((href) => (
        <li key={href}>
          <a
            href={href}
            target="_blank"
            rel="noopener noreferrer nofollow"
            className="text-secondary text-xs break-all underline"
          >
            {href}
          </a>
        </li>
      ))}
    </ul>
  );
}
