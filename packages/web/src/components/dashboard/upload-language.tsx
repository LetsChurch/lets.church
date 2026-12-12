import { useMutation, useQueryClient } from '@tanstack/react-query';

import { Select } from '@/components/ui';
import { modals } from '@/components/ui/confirm-modal';
import { showFailure, showSuccess } from '@/components/ui/notifications';
import { useTRPC } from '@/trpc/react';
import {
  isSpokenLanguage,
  type SpokenLanguage,
  spokenLanguageName,
  spokenLanguageOptions,
} from '@/util/spoken-languages';

// The select's value for "no override".
const DETECT = 'detect';

/**
 * The language an upload is spoken in: Whisper's detection, or one an editor
 * sets because detection got it wrong. Setting a language other than the
 * transcript's transcribes the upload again in it, so that asks first.
 */
export function UploadLanguage({
  channelId,
  uploadId,
  transcriptLanguage,
  languageOverride,
  channelDefaultLanguage,
  transcribed,
  hasAudio,
}: {
  channelId: string;
  uploadId: string;
  transcriptLanguage: string | null;
  languageOverride: string | null;
  channelDefaultLanguage: string | null;
  transcribed: boolean;
  hasAudio: boolean;
}) {
  const trpc = useTRPC();
  const queryClient = useQueryClient();
  const mutation = useMutation(
    trpc.dashboard.channels.setUploadLanguage.mutationOptions({
      onSuccess: async ({ retranscribing }) => {
        showSuccess({
          message: retranscribing
            ? 'Language saved. The upload is being transcribed again in it.'
            : 'Language saved.',
        });
        await queryClient.invalidateQueries({
          queryKey: trpc.dashboard.channels.getUploadRecord.queryKey({
            channelId,
            uploadId,
          }),
        });
      },
      onError: (error) => {
        showFailure({ message: error.message || 'Failed to save language' });
      },
    }),
  );

  const detected = transcriptLanguage?.toLowerCase() ?? null;
  // Before transcription Whisper hasn't had its say yet; the channel default
  // only stands in once it's done without detecting anything.
  const detectLabel = detected
    ? `Detected: ${spokenLanguageName(detected)}`
    : transcribed && channelDefaultLanguage
      ? `Channel default: ${spokenLanguageName(channelDefaultLanguage)}`
      : 'Detect automatically';
  const data = [
    { value: DETECT, label: detectLabel },
    ...spokenLanguageOptions(),
  ];

  const save = (language: SpokenLanguage | null) =>
    mutation.mutate({ channelId, uploadId, language });

  const onChange = (value: string) => {
    const language = isSpokenLanguage(value) ? value : null;
    if (language === (languageOverride ?? null)) return;
    if (language !== null && language !== detected && transcribed && hasAudio) {
      modals.openConfirmModal({
        title: 'Transcribe again?',
        children: `The transcript is in ${
          detected ? spokenLanguageName(detected) : 'another language'
        }. Setting ${spokenLanguageName(language)} transcribes the upload again in it, replacing the transcript and what was made from it, such as its chapters and summary.`,
        labels: { confirm: 'Transcribe again', cancel: 'Cancel' },
        onConfirm: () => save(language),
      });
      return;
    }
    save(language);
  };

  return (
    <Select
      label="Spoken language"
      description="Change it if the language was detected wrong."
      data={data}
      value={languageOverride ?? DETECT}
      disabled={mutation.isPending}
      onChange={onChange}
    />
  );
}
