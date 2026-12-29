import {
  IconCheck,
  IconFileSearch,
  IconMapPin,
  IconRefresh,
  IconTrash,
  IconUsers,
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
import { DeleteOrganizationModal } from '@/components/delete-organization-modal';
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

const FILTERS = [
  'all',
  'pending',
  'approved',
  'churches',
  'ministries',
] as const;
type OrganizationFilter = (typeof FILTERS)[number];

function parseFilter(search: Record<string, unknown>): OrganizationFilter {
  return FILTERS.find((f) => f === search.filter) ?? 'all';
}

export const Route = createFileRoute('/_main/dashboard/admin_/organizations')({
  component: OrganizationsAdminPage,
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
      trpc.dashboard.admin.getAllOrganizations.queryOptions({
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
  ): { filter?: OrganizationFilter } => ({
    filter: parseFilter(search),
  }),
});

function getGeocodingStatus(
  addresses: Array<{ latitude: number | null; longitude: number | null }>,
) {
  if (addresses.length === 0) {
    return { status: 'no-address', label: 'No Address', color: 'gray' };
  }

  const geocodedCount = addresses.filter(
    (addr) => addr.latitude && addr.longitude,
  ).length;

  if (geocodedCount === addresses.length) {
    return { status: 'complete', label: 'Geocoded', color: 'green' };
  }

  if (geocodedCount > 0) {
    return {
      status: 'partial',
      label: `${geocodedCount}/${addresses.length}`,
      color: 'yellow',
    };
  }

  return { status: 'none', label: 'Not Geocoded', color: 'red' };
}

function OrganizationsAdminPage() {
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
  const [organizationToDelete, setOrganizationToDelete] = useState<{
    id: string;
    name: string;
    type: 'CHURCH' | 'MINISTRY';
  } | null>(null);

  // Defer the query input: a new search term or tab is a new query key, and
  // suspending on it would swap the whole page for the Suspense fallback.
  // Deferring keeps the current results on screen until the new ones load.
  const deferredFilter = useDeferredValue(filter);
  const deferredSearch = useDeferredValue(debouncedSearch);
  const isStale =
    deferredFilter !== filter || deferredSearch !== debouncedSearch;

  const { data } = useSuspenseQuery(
    trpc.dashboard.admin.getAllOrganizations.queryOptions({
      filter: deferredFilter,
      search: deferredSearch || undefined,
    }),
  );

  const {
    organizations,
    pendingCount,
    approvedCount,
    churchCount,
    ministryCount,
  } = data;

  const approveOrganizationMutation = useMutation(
    trpc.dashboard.admin.approveOrganization.mutationOptions({
      onSuccess: () => {
        notifications.show({
          title: 'Success',
          message: 'Organization approved successfully',
          color: 'green',
        });
        queryClient.invalidateQueries({
          queryKey: trpc.dashboard.admin.getAllOrganizations.queryKey(),
        });
      },
      onError: () => {
        notifications.show({
          title: 'Error',
          message: 'Failed to approve organization',
          color: 'red',
        });
      },
    }),
  );

  const deleteOrganizationMutation = useMutation(
    trpc.dashboard.admin.deleteOrganization.mutationOptions({
      onSuccess: () => {
        notifications.show({
          title: 'Success',
          message: 'Organization deleted successfully',
          color: 'green',
        });
        closeDeleteModal();
        setOrganizationToDelete(null);
        queryClient.invalidateQueries({
          queryKey: trpc.dashboard.admin.getAllOrganizations.queryKey(),
        });
      },
      onError: () => {
        notifications.show({
          title: 'Error',
          message: 'Failed to delete organization',
          color: 'red',
        });
      },
    }),
  );

  const retryGeocodingMutation = useMutation(
    trpc.dashboard.admin.retryGeocoding.mutationOptions({
      onSuccess: () => {
        notifications.show({
          title: 'Geocoding Started',
          message: 'Geocoding workflow has been started',
          color: 'blue',
        });
        queryClient.invalidateQueries({
          queryKey: trpc.dashboard.admin.getAllOrganizations.queryKey(),
        });
      },
      onError: (error) => {
        notifications.show({
          title: 'Error',
          message: error.message || 'Failed to start geocoding',
          color: 'red',
        });
      },
    }),
  );

  const handleApproveOrganization = (organizationId: string) => {
    approveOrganizationMutation.mutate({ organizationId });
  };

  const handleDeleteOrganization = (
    organizationId: string,
    organizationName: string,
    organizationType: 'CHURCH' | 'MINISTRY',
  ) => {
    setOrganizationToDelete({
      id: organizationId,
      name: organizationName,
      type: organizationType,
    });
    openDeleteModal();
  };

  const confirmDeleteOrganization = () => {
    if (organizationToDelete) {
      deleteOrganizationMutation.mutate({
        organizationId: organizationToDelete.id,
      });
    }
  };

  const handleRetryGeocoding = (organizationId: string) => {
    retryGeocodingMutation.mutate({ organizationId });
  };

  return (
    <div className="w-full">
      <div className="flex flex-col gap-5">
        <div>
          <Title order={1} className="mb-2.5">
            Organizations
          </Title>
          <Text c="dimmed" size="sm">
            Manage all organizations on the platform
          </Text>
        </div>

        <TextInput
          placeholder="Search organizations by name or slug..."
          leftSection={<IconMapPin size={16} />}
          value={searchQuery}
          onChange={(event) => setSearchQuery(event.currentTarget.value)}
        />

        <Tabs
          value={filter}
          onChange={(value) =>
            navigate({
              search: {
                filter:
                  (value as
                    | 'all'
                    | 'pending'
                    | 'approved'
                    | 'churches'
                    | 'ministries') || 'all',
              },
            })
          }
        >
          <Tabs.List>
            <Tabs.Tab
              value="all"
              rightSection={
                <Badge size="sm">{churchCount + ministryCount}</Badge>
              }
            >
              All Organizations
            </Tabs.Tab>
            <Tabs.Tab
              value="churches"
              rightSection={
                <Badge size="sm" color="blue">
                  {churchCount}
                </Badge>
              }
            >
              Churches
            </Tabs.Tab>
            <Tabs.Tab
              value="ministries"
              rightSection={
                <Badge size="sm" color="purple">
                  {ministryCount}
                </Badge>
              }
            >
              Ministries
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
            {organizations.length === 0 ? (
              <Text c="dimmed" ta="center" className="py-8">
                {deferredSearch
                  ? 'No organizations found matching your search.'
                  : deferredFilter === 'pending'
                    ? 'No pending organization approvals.'
                    : deferredFilter === 'approved'
                      ? 'No approved organizations.'
                      : deferredFilter === 'churches'
                        ? 'No churches found.'
                        : deferredFilter === 'ministries'
                          ? 'No ministries found.'
                          : 'No organizations found.'}
              </Text>
            ) : (
              <Table>
                <Table.Thead>
                  <Table.Tr>
                    <Table.Th>Organization</Table.Th>
                    <Table.Th>Type</Table.Th>
                    <Table.Th>Status</Table.Th>
                    <Table.Th>Geocoding</Table.Th>
                    <Table.Th>Stats</Table.Th>
                    <Table.Th>Admin</Table.Th>
                    <Table.Th>Created</Table.Th>
                    <Table.Th>Actions</Table.Th>
                  </Table.Tr>
                </Table.Thead>
                <Table.Tbody>
                  {organizations.map((org) => {
                    const geocodingStatus = getGeocodingStatus(org.addresses);

                    return (
                      <Table.Tr key={org.id}>
                        <Table.Td>
                          <div className="flex flex-wrap items-center justify-start gap-3">
                            <Avatar
                              src={org.avatarUrl}
                              alt={org.name}
                              className="size-8"
                            />
                            <div>
                              {org.type === 'CHURCH' ? (
                                <Link
                                  to="/dashboard/churches/$churchId"
                                  params={{ churchId: org.id }}
                                  className="text-primary font-medium hover:underline"
                                >
                                  {org.name}
                                </Link>
                              ) : (
                                <Link
                                  to="/dashboard/organizations/$orgId"
                                  params={{ orgId: org.id }}
                                  className="text-primary font-medium hover:underline"
                                >
                                  {org.name}
                                </Link>
                              )}
                              <Text size="xs" c="dimmed">
                                @{org.slug}
                              </Text>
                            </div>
                          </div>
                        </Table.Td>
                        <Table.Td>
                          <Badge
                            color={org.type === 'CHURCH' ? 'blue' : 'purple'}
                            variant="light"
                            size="sm"
                          >
                            {org.type === 'CHURCH' ? 'Church' : 'Ministry'}
                          </Badge>
                        </Table.Td>
                        <Table.Td>
                          {org.approvedAt ? (
                            <Badge color="green" variant="light" size="sm">
                              Approved
                            </Badge>
                          ) : (
                            <Badge color="orange" variant="light" size="sm">
                              Pending
                            </Badge>
                          )}
                        </Table.Td>
                        <Table.Td>
                          <Tooltip
                            label={
                              geocodingStatus.status === 'no-address'
                                ? 'No addresses configured'
                                : geocodingStatus.status === 'complete'
                                  ? 'All addresses geocoded'
                                  : geocodingStatus.status === 'partial'
                                    ? 'Some addresses geocoded'
                                    : 'No addresses geocoded'
                            }
                          >
                            <Badge
                              color={geocodingStatus.color}
                              variant="light"
                              size="sm"
                            >
                              {geocodingStatus.label}
                            </Badge>
                          </Tooltip>
                        </Table.Td>
                        <Table.Td>
                          <div className="flex flex-wrap items-center justify-start gap-4">
                            <div className="flex flex-wrap items-center justify-start gap-[4px]">
                              <IconMapPin size={14} />
                              <Text size="xs">
                                {org._count.channelAssociations}
                              </Text>
                            </div>
                            <div className="flex flex-wrap items-center justify-start gap-[4px]">
                              <IconUsers size={14} />
                              <Text size="xs">{org._count.memberships}</Text>
                            </div>
                          </div>
                        </Table.Td>
                        <Table.Td>
                          {org.memberships[0]?.appUser ? (
                            <div>
                              <Text size="sm" fw={500}>
                                {org.memberships[0].appUser.fullName}
                              </Text>
                              {org.memberships[0].appUser.emails[0] ? (
                                <Text size="xs" c="dimmed">
                                  {org.memberships[0].appUser.emails[0].email}
                                </Text>
                              ) : null}
                            </div>
                          ) : (
                            <Text size="sm" c="dimmed">
                              No admin
                            </Text>
                          )}
                        </Table.Td>
                        <Table.Td>
                          <Text size="sm" c="dimmed">
                            {formatDate(org.createdAt)}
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
                                    kind: 'organization',
                                    id: org.id,
                                    name: org.name,
                                  })
                                }
                                aria-label={`Approval research for ${org.name}`}
                              >
                                <IconFileSearch size={14} />
                              </ActionIcon>
                            </Tooltip>
                            {!org.approvedAt ? (
                              <Tooltip label="Approve organization">
                                <ActionIcon
                                  color="green"
                                  variant="light"
                                  size="sm"
                                  onClick={() =>
                                    handleApproveOrganization(org.id)
                                  }
                                  loading={
                                    approveOrganizationMutation.isPending &&
                                    approveOrganizationMutation.variables
                                      ?.organizationId === org.id
                                  }
                                  aria-label="Approve organization"
                                >
                                  <IconCheck size={14} />
                                </ActionIcon>
                              </Tooltip>
                            ) : null}
                            {org.addresses.length > 0 ? (
                              <Tooltip label="Retry geocoding">
                                <ActionIcon
                                  color="blue"
                                  variant="light"
                                  size="sm"
                                  onClick={() => handleRetryGeocoding(org.id)}
                                  loading={
                                    retryGeocodingMutation.isPending &&
                                    retryGeocodingMutation.variables
                                      ?.organizationId === org.id
                                  }
                                  aria-label="Retry geocoding"
                                >
                                  <IconRefresh size={14} />
                                </ActionIcon>
                              </Tooltip>
                            ) : null}
                            <Tooltip label="Delete organization">
                              <ActionIcon
                                color="red"
                                variant="light"
                                size="sm"
                                onClick={() =>
                                  handleDeleteOrganization(
                                    org.id,
                                    org.name,
                                    org.type,
                                  )
                                }
                                loading={
                                  deleteOrganizationMutation.isPending &&
                                  deleteOrganizationMutation.variables
                                    ?.organizationId === org.id
                                }
                                aria-label="Delete organization"
                              >
                                <IconTrash size={14} />
                              </ActionIcon>
                            </Tooltip>
                          </div>
                        </Table.Td>
                      </Table.Tr>
                    );
                  })}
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

      {organizationToDelete ? (
        <DeleteOrganizationModal
          opened={deleteModalOpened}
          onClose={closeDeleteModal}
          onConfirm={confirmDeleteOrganization}
          organizationName={organizationToDelete.name}
          organizationType={organizationToDelete.type}
          isDeleting={deleteOrganizationMutation.isPending}
        />
      ) : null}
    </div>
  );
}
