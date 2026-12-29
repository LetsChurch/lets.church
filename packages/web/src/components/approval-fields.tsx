import { useId } from 'react';

import { Text, Title } from '@/components/ui';
import { MAX_REVIEWER_NOTES } from '@/schemas/dashboard/approval';

import { SocialLinkFields, WebAddressField } from './social-link-fields';

/**
 * What helps an admin approve a new channel or church: its website, social
 * links, and a private note. All optional.
 */
export function ApprovalFields({
  form,
  subject,
}: {
  // oxlint-disable-next-line typescript/no-explicit-any -- TanStack Form's generics don't survive a prop; see AddressFields
  form: any;
  subject: 'channel' | 'church';
}) {
  const headingId = useId();
  const account = `your${subject}`;
  return (
    <section aria-labelledby={headingId} className="flex flex-col gap-4">
      <div className="mt-4 flex flex-col gap-1.5">
        <Title order={3} id={headingId}>
          Speed Up Your Approval
        </Title>
        <Text size="sm" c="dimmed">
          We review every new {subject} before it goes public. Adding your
          website, social media links, and notes for our reviewers will help us
          approve yours faster. Your links will appear on your {subject}’s page.
        </Text>
      </div>

      <WebAddressField
        form={form}
        name="websiteUrl"
        label="Website URL"
        placeholder={`https://www.${account}.org`}
      />

      <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
        <SocialLinkFields form={form} account={account} />
      </div>

      <form.AppField
        name="reviewerNotes"
        validators={{
          onSubmit: ({ value }: { value: string }) =>
            value.trim().length > MAX_REVIEWER_NOTES
              ? `Use at most ${MAX_REVIEWER_NOTES} characters`
              : undefined,
        }}
      >
        {/* oxlint-disable-next-line typescript/no-explicit-any -- Field type is determined by the form library */}
        {(field: any) => (
          <field.TextareaField
            label="Notes for Reviewers"
            description="Tell us your role and anything that would help us confirm who you are. This isn’t shown publicly."
            placeholder={
              subject === 'church'
                ? 'I’m the media director at the church. Our pastor, John Smith, is listed on our website.'
                : 'I’m the media director at First Baptist Church, and this channel is for our sermons.'
            }
            minRows={3}
            maxRows={8}
            autosize
          />
        )}
      </form.AppField>
    </section>
  );
}
