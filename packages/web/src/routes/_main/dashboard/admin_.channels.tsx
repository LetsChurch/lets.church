import {
  IconCheck,
  IconFileSearch,
  IconSearch,
  IconShield,
  IconMicrophone,
  IconMicrophoneOff,
  IconShieldOff,
  IconTrash,
  IconUsers,
  IconVideo,
} from '@tabler/icons-react';
import {
  useMutation,
  useQueryClient,
  useSuspenseQuery,
} from '@tanstack/react-query';
import { createFileRoute, Link, redirect } from '@tanstack/react-router';
import { useDeferredValue, useState } from 'react';

import {
  ApprovalResearchModal,
  type ApprovalResearchSubject,
} from '@/components/approval-research-modal';
import { DeleteChannelModal } from '@/components/delete-channel-modal';
import {
  ActionIcon,
  Avatar,
  Badge,
  Table,
  Tabs,
  Text,
  TextInput,
  Title,
  Tooltip,
} from '@/components/ui';
import { notifications } from '@/components/ui/notifications';
import { useDebouncedValue } from '@/hooks/use-debounced-value';
import { useDisclosure } from '@/hooks/use-disclosure';
import { useTRPC } from '@/trpc/react';
import { cn } from '@/util/cn';
import { formatDate } from '@/util/format';

const FILTERS = ['all', 'pending', 'approved'] as const;
type ChannelFilter = (typeof FILTERS)[number];

function parseFilter(search: Record<string, unknown>): ChannelFilter {
  return FILTERS.find((f) => f === search.filter) ?? 'all';
}

export const Route = createFileRoute('/_main/dashboard/admin_/channels')({
  component: ChannelApprovalsPage,
  beforeLoad: async ({ context }) => {
    const hasSession = await context.queryClient.fetchQuery(
      context.trpc.common.hasValidSession.queryOptions(),
    );
    if (!hasSession) {
      throw redirect({ to: '/auth/login' });
    }

    const currentUser = await context.queryClient.fetchQuery(
      context.trpc.common.getCurrentUser.queryOptions(),
    );

    if (currentUser.role !== 'ADMIN') {
      throw redirect({ to: '/dashboard' });
    }
  },
  // No loaderDeps on `filter`: a new deps value makes a new route match, and
  // the router would hold the old screen until its loader finished, so a tab
  // click would look ignored. Without deps the tab change commits at once and
  // the page's useDeferredValue keeps the old results (dimmed) meanwhile.
  loader: async ({ context: { queryClient, trpc }, location }) => {
    // Warm the exact key the page reads first (no search text yet).
    await queryClient.ensureQueryData(
      trpc.dashboard.admin.getAllChannels.queryOptions({
        filter: parseFilter(location.search),
        search: undefined,
      }),
    );
    return {
      backNavigation: {
        label: 'Admin',
        to: '/dashboard/admin',
      },
    };
  },
  validateSearch: (
    search: Record<string, unknown>,
  ): { filter?: ChannelFilter } => ({
    filter: parseFilter(search),
  }),
});

function ChannelApprovalsPage() {
  const trpc = useTRPC();
  const queryClient = useQueryClient();
  const { filter = 'all' } = Route.useSearch();
  const navigate = Route.useNavigate();

  const [searchQuery, setSearchQuery] = useState('');
  const [researchSubject, setResearchSubject] =
    useState<ApprovalResearchSubject | null>(null);
  const [debouncedSearch] = useDebouncedValue(searchQuery, 300);
  const [
    deleteModalOpened,
    { open: openDeleteModal, close: closeDeleteModal },
  ] = useDisclosure(false);
  const [channelToDelete, setChannelToDelete] = useState<{
    id: string;
    name: string;
  } | null>(null);

  // Defer the query input: a new search term or tab is a new query key, and
  // suspending on it would swap the whole page for the Suspense fallback.
  // Deferring keeps the current results on screen until the new ones load.
  const deferredFilter = useDeferredValue(filter);
  const deferredSearch = useDeferredValue(debouncedSearch);
  const isStale =
    deferredFilter !== filter || deferredSearch !== debouncedSearch;

  const { data } = useSuspenseQuery(
    trpc.dashboard.admin.getAllChannels.queryOptions({
      filter: deferredFilter,
      search: deferredSearch || undefined,
    }),
  );

  const { channels, pendingCount, approvedCount } = data;

  const approveChannelMutation = useMutation(
    trpc.dashboard.admin.approveChannel.mutationOptions({
      onSuccess: () => {
        notifications.show({
          title: 'Success',
          message: 'Channel approved successfully',
          color: 'green',
        });
        queryClient.invalidateQueries({
          queryKey: trpc.dashboard.admin.getAllChannels.queryKey(),
        });
      },
      onError: () => {
        notifications.show({
          title: 'Error',
          message: 'Failed to approve channel',
          color: 'red',
        });
      },
    }),
  );

  const moderationExclusionMutation = useMutation(
    trpc.dashboard.admin.moderation.setChannelExclusion.mutationOptions({
      onSuccess: (data, vars) => {
        const dequeued =
          data.dequeued > 0
            ? ` and ${data.dequeued} queued ${data.dequeued === 1 ? 'upload has' : 'uploads have'} left the moderation queue`
            : '';
        notifications.show({
          title: 'Success',
          message: vars.exclude
            ? `New uploads in this channel will skip the moderation screen${dequeued}`
            : 'New uploads in this channel will be screened again',
          color: 'green',
        });
        queryClient.invalidateQueries({
          queryKey: trpc.dashboard.admin.getAllChannels.queryKey(),
        });
        queryClient.invalidateQueries({
          queryKey: trpc.dashboard.admin.moderation.pathKey(),
        });
      },
      onError: (error) => {
        notifications.show({
          title: 'Error',
          message: error.message,
          color: 'red',
        });
      },
    }),
  );

  const alwaysWhisperMutation = useMutation(
    trpc.dashboard.admin.retranscribe.setAlwaysWhisper.mutationOptions({
      onSuccess: (_, vars) => {
        notifications.show({
          title: 'Success',
          message: vars.alwaysWhisper
            ? 'This channel will always be transcribed with Whisper'
            : 'This channel will use Transcribe 2 where it can',
          color: 'green',
        });
        queryClient.invalidateQueries({
          queryKey: trpc.dashboard.admin.getAllChannels.queryKey(),
        });
      },
      onError: (error) => {
        notifications.show({
          title: 'Error',
          message: error.message,
          color: 'red',
        });
      },
    }),
  );

  const deleteChannelMutation = useMutation(
    trpc.dashboard.admin.deleteChannel.mutationOptions({
      onSuccess: () => {
        notifications.show({
          title: 'Deletion Started',
          message:
            'Channel deletion is in progress. This may take several minutes.',
          color: 'blue',
        });
        closeDeleteModal();
        setChannelToDelete(null);
        queryClient.invalidateQueries({
          queryKey: trpc.dashboard.admin.getAllChannels.queryKey(),
        });
      },
      onError: () => {
        notifications.show({
          title: 'Error',
          message: 'Failed to start channel deletion',
          color: 'red',
        });
      },
    }),
  );

  const handleApproveChannel = (channelId: string) => {
    approveChannelMutation.mutate({ channelId });
  };

  const handleDeleteChannel = (channelId: string, channelName: string) => {
    setChannelToDelete({ id: channelId, name: channelName });
    openDeleteModal();
  };

  const confirmDeleteChannel = () => {
    if (channelToDelete) {
      deleteChannelMutation.mutate({
        channelId: channelToDelete.id,
        channelName: channelToDelete.name,
      });
    }
  };

  return (
    <div className="w-full">
      <div className="flex flex-col gap-5">
        <div>
          <Title order={1} className="mb-2.5">
            Channels
          </Title>
          <Text c="dimmed" size="sm">
            Manage all channels on the platform
          </Text>
        </div>

        <TextInput
          placeholder="Search channels by name or slug..."
          leftSection={<IconSearch size={16} />}
          value={searchQuery}
          onChange={(event) => setSearchQuery(event.currentTarget.value)}
        />

        <Tabs
          value={filter}
          onChange={(value) =>
            navigate({
              search: {
                filter: (value as ChannelFilter) || 'all',
              },
            })
          }
        >
          <Tabs.List>
            <Tabs.Tab
              value="all"
              rightSection={
                <Badge size="sm">{pendingCount + approvedCount}</Badge>
              }
            >
              All Channels
            </Tabs.Tab>
            <Tabs.Tab
              value="pending"
              rightSection={
                pendingCount > 0 ? (
                  <Badge size="sm" color="orange">
                    {pendingCount}
                  </Badge>
                ) : null
              }
            >
              Pending
            </Tabs.Tab>
            <Tabs.Tab
              value="approved"
              rightSection={
                <Badge size="sm" color="green">
                  {approvedCount}
                </Badge>
              }
            >
              Approved
            </Tabs.Tab>
          </Tabs.List>

          <Tabs.Panel
            value={filter}
            className={cn('pt-4 transition-opacity', isStale && 'opacity-60')}
            aria-busy={isStale}
          >
            {channels.length === 0 ? (
              <Text c="dimmed" ta="center" className="py-8">
                {deferredSearch
                  ? 'No channels found matching your search.'
                  : deferredFilter === 'pending'
                    ? 'No pending channel approvals.'
                    : deferredFilter === 'approved'
                      ? 'No approved channels.'
                      : 'No channels found.'}
              </Text>
            ) : (
              <Table>
                <Table.Thead>
                  <Table.Tr>
                    <Table.Th>Channel</Table.Th>
                    <Table.Th>Status</Table.Th>
                    <Table.Th>Visibility</Table.Th>
                    <Table.Th>Stats</Table.Th>
                    <Table.Th>Owner</Table.Th>
                    <Table.Th>Created</Table.Th>
                    <Table.Th>Actions</Table.Th>
                  </Table.Tr>
                </Table.Thead>
                <Table.Tbody>
                  {channels.map((channel) => (
                    <Table.Tr key={channel.id}>
                      <Table.Td>
                        <div className="flex flex-wrap items-center justify-start gap-3">
                          <Avatar
                            src={channel.avatarUrl}
                            alt={channel.name}
                            className="size-8"
                          />
                          <div>
                            <Link
                              to="/dashboard/channels/$channelId"
                              params={{ channelId: channel.id }}
                              className={cn(
                                'font-medium',
                                channel.deletedAt
                                  ? 'text-secondary line-through'
                                  : 'text-primary',
                              )}
                            >
                              {channel.name}
                            </Link>
                            <Text
                              size="xs"
                              c="dimmed"
                              className={
                                channel.deletedAt ? 'line-through' : undefined
                              }
                            >
                              @{channel.slug}
                            </Text>
                          </div>
                        </div>
                      </Table.Td>
                      <Table.Td>
                        {channel.deletedAt ? (
                          <Badge color="red" variant="light" size="sm">
                            Deleting
                          </Badge>
                        ) : channel.approvedAt ? (
                          <Badge color="green" variant="light" size="sm">
                            Approved
                          </Badge>
                        ) : (
                          <Badge color="orange" variant="light" size="sm">
                            Pending
                          </Badge>
                        )}
                        {channel.excludeFromModeration ? (
                          <Badge
                            color="gray"
                            variant="light"
                            size="sm"
                            className="ml-1.5"
                          >
                            Not moderated
                          </Badge>
                        ) : null}
                        {channel.alwaysWhisper ? (
                          <Badge
                            color="gray"
                            variant="light"
                            size="sm"
                            className="ml-1.5"
                          >
                            Always Whisper
                          </Badge>
                        ) : null}
                      </Table.Td>
                      <Table.Td>
                        <Badge
                          color={
                            channel.visibility === 'PUBLIC' ? 'blue' : 'gray'
                          }
                          variant="light"
                          size="sm"
                        >
                          {channel.visibility}
                        </Badge>
                      </Table.Td>
                      <Table.Td>
                        <div className="flex flex-wrap items-center justify-start gap-4">
                          <div className="flex flex-wrap items-center justify-start gap-[4px]">
                            <IconVideo size={14} />
                            <Text size="xs">
                              {channel._count.uploadRecords}
                            </Text>
                          </div>
                          <div className="flex flex-wrap items-center justify-start gap-[4px]">
                            <IconUsers size={14} />
                            <Text size="xs">{channel._count.subscribers}</Text>
                          </div>
                        </div>
                      </Table.Td>
                      <Table.Td>
                        {channel.memberships[0]?.appUser ? (
                          <div>
                            <Text size="sm" fw={500}>
                              {channel.memberships[0].appUser.fullName}
                            </Text>
                            {channel.memberships[0].appUser.emails[0] && (
                              <Text size="xs" c="dimmed">
                                {channel.memberships[0].appUser.emails[0].email}
                              </Text>
                            )}
                          </div>
                        ) : (
                          <Text size="sm" c="dimmed">
                            No owner
                          </Text>
                        )}
                      </Table.Td>
                      <Table.Td>
                        <Text size="sm" c="dimmed">
                          {formatDate(channel.createdAt)}
                        </Text>
                      </Table.Td>
                      <Table.Td>
                        <div className="flex flex-wrap items-center justify-start gap-2.5">
                          <Tooltip label="Approval research">
                            <ActionIcon
                              color="blue"
                              variant="light"
                              size="sm"
                              onClick={() =>
                                setResearchSubject({
                                  kind: 'channel',
                                  id: channel.id,
                                  name: channel.name,
                                })
                              }
                              aria-label={`Approval research for ${channel.name}`}
                            >
                              <IconFileSearch size={14} />
                            </ActionIcon>
                          </Tooltip>
                          {!channel.approvedAt ? (
                            <ActionIcon
                              color="green"
                              variant="light"
                              size="sm"
                              onClick={() => handleApproveChannel(channel.id)}
                              loading={
                                approveChannelMutation.isPending &&
                                approveChannelMutation.variables?.channelId ===
                                  channel.id
                              }
                              aria-label="Approve channel"
                            >
                              <IconCheck size={14} />
                            </ActionIcon>
                          ) : null}
                          <Tooltip
                            label={
                              channel.excludeFromModeration
                                ? 'Screen new uploads again'
                                : 'Exclude from the moderation screen'
                            }
                          >
                            <ActionIcon
                              color="gray"
                              variant="light"
                              size="sm"
                              onClick={() =>
                                moderationExclusionMutation.mutate({
                                  channelId: channel.id,
                                  exclude: !channel.excludeFromModeration,
                                })
                              }
                              loading={
                                moderationExclusionMutation.isPending &&
                                moderationExclusionMutation.variables
                                  ?.channelId === channel.id
                              }
                              aria-label={
                                channel.excludeFromModeration
                                  ? 'Screen new uploads again'
                                  : 'Exclude from the moderation screen'
                              }
                            >
                              {channel.excludeFromModeration ? (
                                <IconShield size={14} />
                              ) : (
                                <IconShieldOff size={14} />
                              )}
                            </ActionIcon>
                          </Tooltip>
                          <Tooltip
                            label={
                              channel.alwaysWhisper
                                ? 'Use Transcribe 2 where it can'
                                : 'Always transcribe with Whisper'
                            }
                          >
                            <ActionIcon
                              color="gray"
                              variant="light"
                              size="sm"
                              onClick={() =>
                                alwaysWhisperMutation.mutate({
                                  channelId: channel.id,
                                  alwaysWhisper: !channel.alwaysWhisper,
                                })
                              }
                              loading={
                                alwaysWhisperMutation.isPending &&
                                alwaysWhisperMutation.variables?.channelId ===
                                  channel.id
                              }
                              aria-label={
                                channel.alwaysWhisper
                                  ? 'Use Transcribe 2 where it can'
                                  : 'Always transcribe with Whisper'
                              }
                            >
                              {channel.alwaysWhisper ? (
                                <IconMicrophone size={14} />
                              ) : (
                                <IconMicrophoneOff size={14} />
                              )}
                            </ActionIcon>
                          </Tooltip>
                          <ActionIcon
                            color="red"
                            variant="light"
                            size="sm"
                            onClick={() =>
                              handleDeleteChannel(channel.id, channel.name)
                            }
                            loading={
                              deleteChannelMutation.isPending &&
                              deleteChannelMutation.variables?.channelId ===
                                channel.id
                            }
                            aria-label="Delete channel"
                          >
                            <IconTrash size={14} />
                          </ActionIcon>
                        </div>
                      </Table.Td>
                    </Table.Tr>
                  ))}
                </Table.Tbody>
              </Table>
            )}
          </Tabs.Panel>
        </Tabs>
      </div>

      <ApprovalResearchModal
        subject={researchSubject}
        onClose={() => setResearchSubject(null)}
      />

      {channelToDelete ? (
        <DeleteChannelModal
          opened={deleteModalOpened}
          onClose={closeDeleteModal}
          onConfirm={confirmDeleteChannel}
          channelName={channelToDelete.name}
          isDeleting={deleteChannelMutation.isPending}
        />
      ) : null}
    </div>
  );
}
