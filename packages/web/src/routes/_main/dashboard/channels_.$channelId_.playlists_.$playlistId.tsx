import { Combobox } from '@base-ui/react/combobox';
import {
  IconEdit,
  IconEye,
  IconGripVertical,
  IconLink,
  IconPlus,
  IconTrash,
  IconX,
} from '@tabler/icons-react';
import {
  useMutation,
  useMutationState,
  useQuery,
  useQueryClient,
  useSuspenseQuery,
} from '@tanstack/react-query';
import { createFileRoute, redirect } from '@tanstack/react-router';
import { useState } from 'react';
import { useDebounce } from 'use-debounce';

import { HeaderActions } from '@/components/dashboard/header-actions';
import { LcModal, ModalHeader } from '@/components/lc-modal';
import { SortableItem, SortableList } from '@/components/sortable-list';
import {
  ActionIcon,
  Badge,
  Button,
  InputWrapper,
  Text,
  Title,
} from '@/components/ui';
import { modals } from '@/components/ui/confirm-modal';
import { useAppForm } from '@/components/ui/form';
import { controlClasses } from '@/components/ui/input';
import { notifications } from '@/components/ui/notifications';
import { useDisclosure } from '@/hooks/use-disclosure';
import { idTranslator } from '@/schemas/common';
import { useTRPC } from '@/trpc/react';
import { cn } from '@/util/cn';
import { formatDate } from '@/util/format';
import { isChannelRoutable } from '@/util/media-visibility-rules';
import {
  type PlaylistPickerItem,
  playlistPickerState,
} from '@/util/playlist-upload-picker';

export const Route = createFileRoute(
  '/_main/dashboard/channels_/$channelId_/playlists_/$playlistId',
)({
  component: PlaylistDetailsPage,
  beforeLoad: async ({ context }) => {
    const hasSession = await context.queryClient.fetchQuery(
      context.trpc.common.hasValidSession.queryOptions(),
    );
    if (!hasSession) {
      throw redirect({ to: '/auth/login' });
    }
  },
  loader: async ({ context: { queryClient, trpc }, params }) => {
    await queryClient.ensureQueryData(
      trpc.dashboard.channels.getPlaylistDetails.queryOptions({
        channelId: params.channelId,
        playlistId: params.playlistId,
      }),
    );

    return {
      backNavigation: {
        label: 'Playlists',
        to: '/dashboard/channels/$channelId/playlists',
        params: { channelId: params.channelId },
      },
    };
  },
});

function PlaylistDetailsPage() {
  const params = Route.useParams();
  const trpc = useTRPC();
  const queryClient = useQueryClient();
  const [editOpened, { open: openEdit, close: closeEdit }] =
    useDisclosure(false);
  const [pickerOpen, setPickerOpen] = useState(false);
  const [searchValue, setSearchValue] = useState('');
  const [debouncedSearchValue] = useDebounce(searchValue, 200);

  const { data: playlist } = useSuspenseQuery(
    trpc.dashboard.channels.getPlaylistDetails.queryOptions({
      channelId: params.channelId,
      playlistId: params.playlistId,
    }),
  );

  // With no search term the picker lists the channel's newest uploads not yet
  // in the playlist, so it can be browsed before typing; typing narrows it
  // server-side by title. Fetched only while the picker is open.
  const { data: candidates, isError: candidatesFailed } = useQuery({
    ...trpc.dashboard.channels.getPlaylistUploadCandidates.queryOptions({
      channelId: params.channelId,
      playlistId: params.playlistId,
      search: debouncedSearchValue.trim() || undefined,
    }),
    enabled: pickerOpen,
    // Show an error after one retry rather than "Loading…" for the default
    // three with backoff.
    retry: 1,
  });

  // Refresh the picker after the playlist's uploads change. (Every other page,
  // like the playlists list and its counts, is marked stale by the query
  // client after any mutation.)
  const refreshPicker = () =>
    queryClient.invalidateQueries({
      queryKey: trpc.dashboard.channels.getPlaylistUploadCandidates.queryKey({
        channelId: params.channelId,
        playlistId: params.playlistId,
      }),
    });

  const [items, setItems] = useState(playlist.uploads);

  const updatePlaylistMutation = useMutation(
    trpc.dashboard.channels.updatePlaylist.mutationOptions({
      onSuccess: async () => {
        notifications.show({
          title: 'Success',
          message: 'Playlist updated successfully',
          color: 'green',
        });

        closeEdit();

        void refreshPicker();
        await queryClient.invalidateQueries({
          queryKey: trpc.dashboard.channels.getPlaylistDetails.queryKey({
            channelId: params.channelId,
            playlistId: params.playlistId,
          }),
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

  const addToPlaylistMutation = useMutation(
    trpc.dashboard.channels.addToPlaylist.mutationOptions({
      onSuccess: async () => {
        notifications.show({
          title: 'Success',
          message: 'Upload added to playlist',
          color: 'green',
        });

        void refreshPicker();

        // Invalidate and refetch the playlist details
        await queryClient.invalidateQueries({
          queryKey: trpc.dashboard.channels.getPlaylistDetails.queryKey({
            channelId: params.channelId,
            playlistId: params.playlistId,
          }),
        });

        // Refetch the playlist data to update local state
        const updatedPlaylist = await queryClient.fetchQuery(
          trpc.dashboard.channels.getPlaylistDetails.queryOptions({
            channelId: params.channelId,
            playlistId: params.playlistId,
          }),
        );

        // Update the items state with the new playlist data
        setItems(updatedPlaylist.uploads);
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

  const removeFromPlaylistMutation = useMutation(
    trpc.dashboard.channels.removeFromPlaylist.mutationOptions({
      onSuccess: async () => {
        notifications.show({
          title: 'Success',
          message: 'Upload removed from playlist',
          color: 'green',
        });

        void refreshPicker();

        // Invalidate and refetch the playlist details
        await queryClient.invalidateQueries({
          queryKey: trpc.dashboard.channels.getPlaylistDetails.queryKey({
            channelId: params.channelId,
            playlistId: params.playlistId,
          }),
        });

        // Refetch the playlist data to update local state
        const updatedPlaylist = await queryClient.fetchQuery(
          trpc.dashboard.channels.getPlaylistDetails.queryOptions({
            channelId: params.channelId,
            playlistId: params.playlistId,
          }),
        );

        // Update the items state with the new playlist data
        setItems(updatedPlaylist.uploads);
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

  const reorderPlaylistMutation = useMutation(
    trpc.dashboard.channels.reorderPlaylist.mutationOptions({
      onSuccess: async () => {
        notifications.show({
          title: 'Success',
          message: 'Playlist reordered successfully',
          color: 'green',
        });

        // Invalidate and refetch the playlist details
        await queryClient.invalidateQueries({
          queryKey: trpc.dashboard.channels.getPlaylistDetails.queryKey({
            channelId: params.channelId,
            playlistId: params.playlistId,
          }),
        });

        // Refetch the playlist data to update local state
        const updatedPlaylist = await queryClient.fetchQuery(
          trpc.dashboard.channels.getPlaylistDetails.queryOptions({
            channelId: params.channelId,
            playlistId: params.playlistId,
          }),
        );

        // Update the items state with the new playlist data
        setItems(updatedPlaylist.uploads);
      },
      onError: (error) => {
        notifications.show({
          title: 'Error',
          message: error.message,
          color: 'red',
        });
        // Reset order on error
        setItems(playlist.uploads);
      },
    }),
  );

  const editForm = useAppForm({
    defaultValues: {
      title: playlist.title,
      type: playlist.type,
      visibility: playlist.visibility,
    },
    onSubmit: async ({ value }) => {
      updatePlaylistMutation.mutate({
        channelId: params.channelId,
        playlistId: params.playlistId,
        ...value,
      });
    },
  });

  const handleRemoveFromPlaylist = async (uploadId: string) => {
    modals.openConfirmModal({
      title: 'Remove upload from playlist',
      children:
        'Are you sure you want to remove this upload from the playlist?',
      labels: { confirm: 'Remove', cancel: 'Cancel' },
      confirmProps: { color: 'red' },
      onConfirm: () => {
        removeFromPlaylistMutation.mutate({
          channelId: params.channelId,
          playlistId: params.playlistId,
          uploadId,
        });
      },
    });
  };

  const handleReorder = (newItems: typeof items) => {
    setItems(newItems);

    // Update the order in the database
    reorderPlaylistMutation.mutate({
      channelId: params.channelId,
      playlistId: params.playlistId,
      uploadIds: newItems.map((item) => item.upload.id),
    });
  };

  const handleAddToPlaylist = async (uploadId: string) => {
    addToPlaylistMutation.mutate({
      channelId: params.channelId,
      playlistId: params.playlistId,
      uploadId,
    });
  };

  // Every add still in flight for this playlist (`variables` on the mutation
  // only holds the latest). A mutation stays pending until its onSuccess,
  // which updates `items`, has finished.
  const pendingAddIds = useMutationState({
    filters: {
      mutationKey: trpc.dashboard.channels.addToPlaylist.mutationKey(),
      status: 'pending',
    },
    select: (mutation) =>
      mutation.state.variables as { playlistId: string; uploadId: string },
  })
    .filter((vars) => vars.playlistId === params.playlistId)
    .map((vars) => vars.uploadId);

  const picker = playlistPickerState({
    searchValue,
    debouncedSearchValue,
    candidates,
    // Include uploads whose add is still in flight, so none can be picked twice.
    inPlaylist: [...items.map((item) => item.upload.id), ...pendingAddIds],
    failed: candidatesFailed,
  });

  const shortId = idTranslator.fromUUID(playlist.id);
  const isSeries = playlist.type === 'SERIES';
  const typeLabel = isSeries ? 'Series' : 'Playlist';
  const isPubliclyViewable =
    !playlist.channel || isChannelRoutable(playlist.channel);

  const handleCopyPlaylistLink = async () => {
    const path = isSeries ? 'series' : 'playlist';
    const url = `${window.location.origin}/${path}/${shortId}`;

    try {
      await navigator.clipboard.writeText(url);
      notifications.show({
        title: 'Success',
        message: `${typeLabel} link copied to clipboard`,
        color: 'green',
      });
    } catch (_error) {
      notifications.show({
        title: 'Error',
        message: 'Failed to copy link to clipboard',
        color: 'red',
      });
    }
  };

  return (
    <div className="flex flex-col gap-5">
      <div className="flex flex-wrap items-center justify-between gap-4">
        <div className="flex flex-col gap-2.5">
          <div className="flex flex-wrap items-center justify-start gap-3">
            <Title order={2}>{playlist.title}</Title>
            <Badge color={playlist.type === 'PLAYLIST' ? 'blue' : 'green'}>
              {playlist.type}
            </Badge>
            <Badge
              color={playlist.visibility === 'PUBLIC' ? 'green' : 'yellow'}
            >
              {playlist.visibility}
            </Badge>
          </div>
          <Text size="sm" c="dimmed">
            {playlist.uploads.length} uploads • Created{' '}
            {formatDate(playlist.createdAt)}
          </Text>
        </div>
        <HeaderActions
          menuLabel="More playlist actions"
          actions={[
            {
              key: 'edit',
              label: 'Edit',
              icon: <IconEdit size={16} />,
              onClick: openEdit,
            },
            isPubliclyViewable && {
              key: 'view',
              label: 'View',
              menuLabel: `View public ${typeLabel.toLowerCase()}`,
              icon: <IconEye size={16} />,
              variant: 'default',
              link: isSeries
                ? { to: '/series/$seriesId', params: { seriesId: shortId } }
                : {
                    to: '/playlist/$playlistId',
                    params: { playlistId: shortId },
                  },
            },
            {
              key: 'copy-link',
              label: 'Copy Link',
              icon: <IconLink size={16} />,
              variant: 'default',
              onClick: handleCopyPlaylistLink,
            },
          ]}
        />
      </div>

      <InputWrapper label="Add Upload to Playlist">
        {/* Resolve the picked upload by its id (via the item object), not by its
            title — many uploads share a title (e.g. "Untitled"), so a
            label-based lookup would add the wrong one. */}
        <Combobox.Root
          items={picker.items}
          value={null}
          onOpenChange={setPickerOpen}
          inputValue={searchValue}
          onInputValueChange={(value: string) => setSearchValue(value)}
          onValueChange={(item: PlaylistPickerItem | null) => {
            if (item) {
              handleAddToPlaylist(item.value);
              // Clear after the current event loop so the input resets for the
              // next search rather than showing the just-added upload.
              setTimeout(() => setSearchValue(''), 0);
            }
          }}
          itemToStringLabel={(item: PlaylistPickerItem) => item.label}
          // Items are already filtered server-side by
          // `getPlaylistUploadCandidates`; disable Base UI's built-in client
          // filter so it doesn't filter them a second time.
          filter={null}
        >
          <div className="relative">
            <span className="text-muted pointer-events-none absolute inset-y-0 left-0 flex items-center pl-3">
              <IconPlus size={16} />
            </span>
            <Combobox.Input
              placeholder="Pick or search uploads to add..."
              // The server rejects longer searches.
              maxLength={200}
              className={cn(controlClasses(false), 'pr-9 pl-9')}
            />
            <Combobox.Clear
              aria-label="Clear"
              className="text-muted hover:text-primary absolute inset-y-0 right-0 flex items-center pr-3 transition-colors"
            >
              <IconX size={16} />
            </Combobox.Clear>
          </div>
          <Combobox.Portal>
            <Combobox.Positioner sideOffset={4} className="z-50">
              <Combobox.Popup className="border-fancy-pants max-h-64 w-[var(--anchor-width)] overflow-y-auto rounded-lg bg-white p-1 shadow-lg dark:bg-zinc-900">
                <Combobox.Empty className="text-secondary px-3 py-2 text-sm empty:hidden">
                  {picker.emptyMessage}
                </Combobox.Empty>
                <Combobox.List>
                  {(item: PlaylistPickerItem) => (
                    <Combobox.Item
                      key={item.value}
                      value={item}
                      // Series are exclusive: an upload in another series is
                      // listed, but says where it is and can't be picked.
                      disabled={Boolean(item.disabledReason)}
                      className="text-primary data-[highlighted]:bg-brand/10 flex cursor-default items-baseline justify-between gap-3 rounded px-3 py-1.5 text-sm data-[disabled]:opacity-60"
                    >
                      <span className="min-w-0 truncate">{item.label}</span>
                      <span className="text-secondary shrink-0 text-xs">
                        {item.disabledReason ?? formatDate(item.createdAt)}
                      </span>
                    </Combobox.Item>
                  )}
                </Combobox.List>
                {picker.moreHint && (
                  <div className="text-secondary border-t border-zinc-200 px-3 pt-2 pb-1 text-xs dark:border-zinc-800">
                    {picker.moreHint}
                  </div>
                )}
              </Combobox.Popup>
            </Combobox.Positioner>
          </Combobox.Portal>
        </Combobox.Root>
      </InputWrapper>

      {items.length === 0 ? (
        <Text ta="center" c="dimmed" className="py-8">
          No uploads in this playlist yet. Add some uploads to get started.
        </Text>
      ) : (
        <SortableList
          items={items}
          getId={(item) => item.upload.id}
          onReorder={handleReorder}
          className="flex flex-col gap-4"
        >
          {(item) => (
            <SortableItem key={item.upload.id} id={item.upload.id}>
              {({ setNodeRef, style, attributes, listeners }) => (
                <div
                  ref={setNodeRef}
                  className="border-fancy-pants overflow-hidden rounded-xl bg-white p-5 dark:bg-zinc-900"
                  style={style}
                >
                  <div className="flex flex-wrap items-center justify-start gap-4">
                    <ActionIcon
                      variant="subtle"
                      color="gray"
                      {...attributes}
                      {...listeners}
                    >
                      <IconGripVertical size={16} />
                    </ActionIcon>

                    <div style={{ flex: 1 }} className="flex flex-col gap-2.5">
                      <Text fw={500}>{item.upload.title || 'Untitled'}</Text>
                      {item.upload.description && (
                        <Text size="sm" c="dimmed" lineClamp={2}>
                          {item.upload.description}
                        </Text>
                      )}
                      <div className="flex flex-wrap items-center justify-start gap-4">
                        <Badge size="xs" color="gray">
                          {item.upload.visibility}
                        </Badge>
                        <Text size="xs" c="dimmed">
                          {formatDate(item.upload.createdAt)}
                        </Text>
                        {item.upload.lengthSeconds && (
                          <Text size="xs" c="dimmed">
                            {Math.floor(item.upload.lengthSeconds / 60)}:
                            {Math.floor(item.upload.lengthSeconds % 60)
                              .toString()
                              .padStart(2, '0')}
                          </Text>
                        )}
                      </div>
                    </div>

                    <ActionIcon
                      color="red"
                      variant="light"
                      onClick={() => handleRemoveFromPlaylist(item.upload.id)}
                      loading={removeFromPlaylistMutation.isPending}
                    >
                      <IconTrash size={16} />
                    </ActionIcon>
                  </div>
                </div>
              )}
            </SortableItem>
          )}
        </SortableList>
      )}

      {/* Edit Playlist Modal */}
      <LcModal.Root
        open={editOpened}
        onOpenChange={(o) => {
          if (!o) closeEdit();
        }}
      >
        <LcModal.Portal>
          <LcModal.Backdrop />
          <LcModal.Popup size="md">
            <ModalHeader title="Edit Playlist" />
            <form
              onSubmit={(e) => {
                e.preventDefault();
                e.stopPropagation();
                editForm.handleSubmit();
              }}
            >
              <div className="flex flex-col gap-4">
                <editForm.AppField name="title">
                  {(field) => (
                    <field.TextInputField
                      label="Title"
                      placeholder="Enter playlist title"
                      required
                    />
                  )}
                </editForm.AppField>
                <editForm.AppField name="type">
                  {(field) => (
                    <field.SelectField
                      label="Type"
                      data={[
                        { value: 'PLAYLIST', label: 'Playlist' },
                        { value: 'SERIES', label: 'Series' },
                      ]}
                    />
                  )}
                </editForm.AppField>
                <editForm.AppField name="visibility">
                  {(field) => (
                    <field.SelectField
                      label="Visibility"
                      description="Unlisted lists are available to anyone with the link but do not appear on your channel."
                      data={[
                        { value: 'PUBLIC', label: 'Public' },
                        { value: 'UNLISTED', label: 'Unlisted' },
                      ]}
                    />
                  )}
                </editForm.AppField>
                <div className="mt-4 flex flex-wrap items-center justify-end gap-4">
                  <Button variant="subtle" onClick={closeEdit}>
                    Cancel
                  </Button>
                  <editForm.Subscribe selector={(state) => state.isValid}>
                    {(isValid) => (
                      <Button
                        type="submit"
                        loading={updatePlaylistMutation.isPending}
                        disabled={!isValid}
                      >
                        Save Changes
                      </Button>
                    )}
                  </editForm.Subscribe>
                </div>
              </div>
            </form>
          </LcModal.Popup>
        </LcModal.Portal>
      </LcModal.Root>
    </div>
  );
}
