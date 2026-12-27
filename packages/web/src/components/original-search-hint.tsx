import { Popover } from '@base-ui/react/popover';
import { IconInfoCircle } from '@tabler/icons-react';
import { useMemo, useState } from 'react';

import {
  directionOf,
  LANGUAGE_NAMES,
  SCRIPT_CLASS,
} from '@/components/original-language';
import {
  indexOriginals,
  type TranscriptParagraph,
} from '@/components/transcript-paragraphs';
import { cn } from '@/util/cn';
import { searchExample } from '@/util/original-search';

const listed = new Intl.ListFormat('en', { type: 'conjunction' });

/**
 * In the search bar of a transcript that has Greek, Hebrew or Aramaic: how to
 * search for it, with a word from this transcript to try. Nothing for others.
 */
export function OriginalSearchHint({
  paragraphs,
  onSearch,
}: {
  paragraphs: TranscriptParagraph[];
  onSearch: (query: string) => void;
}) {
  const [isOpen, setIsOpen] = useState(false);
  const { languages, example } = useMemo(() => {
    const passages = paragraphs.flatMap((p) =>
      [...indexOriginals(p).values()].map((o) => o.passage),
    );
    return {
      languages: [...new Set(passages.map((p) => p.language))],
      example: searchExample(passages),
    };
  }, [paragraphs]);
  const [language] = example ? [example.language] : languages;
  if (!language) return null;

  const names = listed.format(languages.map((l) => LANGUAGE_NAMES[l]));
  const rows = [
    ...(example
      ? [
          { label: 'Its own letters', query: example.letters, isScript: true },
          { label: 'English spelling', query: example.spelling },
          { label: 'Meaning', query: example.meaning },
          { label: 'Strong’s number', query: example.strongs },
        ]
      : []),
    { label: 'Language', query: LANGUAGE_NAMES[language] },
  ];

  return (
    <Popover.Root open={isOpen} onOpenChange={setIsOpen}>
      <Popover.Trigger
        openOnHover
        delay={150}
        closeDelay={100}
        aria-label={`How to search for ${names}`}
        className="text-primary/60 hover:text-primary focus-visible:ring-brand/45 rounded p-1 outline-none focus-visible:ring-2"
      >
        <IconInfoCircle size={16} aria-hidden="true" />
      </Popover.Trigger>
      <Popover.Portal>
        <Popover.Positioner
          side="bottom"
          align="end"
          sideOffset={6}
          collisionPadding={8}
          className="z-50"
        >
          <Popover.Popup
            initialFocus={false}
            className="border-fancy-pants text-primary flex w-max max-w-[min(18rem,var(--available-width))] flex-col gap-2 rounded-lg bg-white p-3 text-xs shadow-xl outline-none dark:bg-zinc-900"
          >
            <Popover.Title className="text-sm font-medium">
              Search in {names}
            </Popover.Title>
            <Popover.Description className="text-primary/80">
              This transcript has {names} in it. Find it by any of these:
            </Popover.Description>
            <ul>
              {rows.map(({ label, query, isScript }) => (
                <li key={label} className="border-primary/10 border-t">
                  <button
                    type="button"
                    onClick={() => {
                      setIsOpen(false);
                      onSearch(query);
                    }}
                    className="hover:bg-primary/10 focus-visible:ring-brand/45 flex w-full items-baseline justify-between gap-6 rounded px-1 py-1.5 text-left outline-none focus-visible:ring-2"
                  >
                    <span className="text-primary/60">{label}</span>
                    <span
                      lang={isScript ? language : undefined}
                      dir={isScript ? directionOf(language) : undefined}
                      className={cn(
                        'font-medium',
                        isScript && ['text-base', SCRIPT_CLASS],
                      )}
                    >
                      {query}
                    </span>
                  </button>
                </li>
              ))}
            </ul>
          </Popover.Popup>
        </Popover.Positioner>
      </Popover.Portal>
    </Popover.Root>
  );
}
