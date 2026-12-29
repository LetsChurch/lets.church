import { completeWebAddress, webAddressError } from '@/util/web-address';

type WebAddressFieldProps = {
  // oxlint-disable-next-line typescript/no-explicit-any -- TanStack Form's generics don't survive a prop; see AddressFields
  form: any;
  name: string;
  label: string;
  placeholder: string;
  description?: string;
};

/** A URL field that adds a missing `https://` and explains a bad address. */
export function WebAddressField({
  form,
  name,
  ...props
}: WebAddressFieldProps) {
  return (
    <form.AppField
      name={name}
      validators={{
        onSubmit: ({
          value,
          fieldApi,
        }: {
          value: string;
          fieldApi: { state: { meta: { isDefaultValue: boolean } } };
        }) =>
          // Don't hold up an edit over a link saved under older rules.
          fieldApi.state.meta.isDefaultValue
            ? undefined
            : webAddressError(value),
      }}
      listeners={{
        onBlur: ({ value }: { value: string }) => {
          const url = completeWebAddress(value);
          if (url !== value) form.setFieldValue(name, url);
        },
      }}
    >
      {/* oxlint-disable-next-line typescript/no-explicit-any -- Field type is determined by the form library */}
      {(field: any) => <field.TextInputField {...props} type="url" />}
    </form.AppField>
  );
}

/** The social and podcast links channels, churches and ministries share. */
export function SocialLinkFields({
  form,
  account,
}: {
  // oxlint-disable-next-line typescript/no-explicit-any -- as above
  form: any;
  /** Stands in for the account name in the placeholders. */
  account: string;
}) {
  const fields = [
    ['facebookUrl', 'Facebook URL', `https://facebook.com/${account}`],
    ['instagramUrl', 'Instagram URL', `https://instagram.com/${account}`],
    ['xUrl', 'X (Twitter) URL', `https://x.com/${account}`],
    ['youtubeUrl', 'YouTube URL', `https://youtube.com/@${account}`],
    ['tiktokUrl', 'TikTok URL', `https://tiktok.com/@${account}`],
    ['linkedinUrl', 'LinkedIn URL', `https://linkedin.com/company/${account}`],
    ['threadsUrl', 'Threads URL', `https://threads.net/@${account}`],
    [
      'applePodcastsUrl',
      'Apple Podcasts URL',
      'https://podcasts.apple.com/...',
    ],
    ['spotifyUrl', 'Spotify URL', 'https://open.spotify.com/...'],
    ['rssUrl', 'RSS Feed URL', `https://${account}.com/feed.xml`],
  ] as const;
  return fields.map(([name, label, placeholder]) => (
    <WebAddressField
      key={name}
      form={form}
      name={name}
      label={label}
      placeholder={placeholder}
    />
  ));
}
