import type { ReactNode } from 'react';

import Header from './header';

type Channel = {
  id: string;
  name: string;
  slug: string;
  avatarUrl?: string | null;
};

type MainLayoutProps = {
  children: ReactNode;
  headerChildren?: ReactNode;
  defaultSearchValue?: string;
  searchPlaceholder?: string;
  channelSlug?: string;
  containerClassName?: string;
  availableChannels?: Channel[];
  backgroundImageUrl?: string | null;
};

export default function MainLayout({
  children,
  headerChildren,
  defaultSearchValue,
  searchPlaceholder,
  channelSlug,
  containerClassName = 'pb-8 sm:px-16',
  availableChannels = [],
  backgroundImageUrl,
}: MainLayoutProps) {
  return (
    // overflow-x-clip: content that deliberately bleeds sideways (the media
    // carousels) mustn't make <main> horizontally scrollable. clip, unlike
    // hidden, isn't a scroll container, so sticky children keep working.
    <div className="min-h-screen overflow-x-clip bg-white dark:bg-zinc-950">
      <Header
        defaultSearchValue={defaultSearchValue}
        searchPlaceholder={searchPlaceholder}
        channelSlug={channelSlug}
        availableChannels={availableChannels}
        backgroundImageUrl={backgroundImageUrl}
      >
        {headerChildren}
      </Header>
      <div className={`isolate ${containerClassName}`}>{children}</div>
    </div>
  );
}
