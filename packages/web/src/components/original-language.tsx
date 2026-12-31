import { Popover } from '@base-ui/react/popover';
import type {
  OriginalLanguage,
  OriginalPassage,
} from '@letschurch/util/original-words';
import { joinWords } from '@letschurch/util/word-spacing';
import {
  createContext,
  Fragment,
  type ReactNode,
  useContext,
  useMemo,
  useState,
} from 'react';

import { usePlaybackPosition } from '@/stores/player';
import { cn } from '@/util/cn';
import { originalWordTimes } from '@/util/original-word-times';

export const LANGUAGE_NAMES: Record<OriginalLanguage, string> = {
  el: 'Greek',
  he: 'Hebrew',
  arc: 'Aramaic',
};

type Details = OriginalPassage & { heard: string };
type HeardWord = { word: string; start: number; end: number };
type Handle = ReturnType<typeof Popover.createHandle<Details>>;

const HandleContext = createContext<Handle | null>(null);

export const directionOf = (language: OriginalLanguage) =>
  language === 'el' ? 'ltr' : 'rtl';

// The page's own font has no Hebrew, and its Greek lacks breathings.
export const SCRIPT_CLASS =
  'font-[SBL_BibLit,SBL_Hebrew,Gentium_Plus,Times_New_Roman,Noto_Serif_Hebrew,Noto_Serif,serif]';

/** One popup for every passage in a transcript, which can have hundreds. */
export function OriginalLanguageProvider({
  children,
}: {
  children: ReactNode;
}) {
  const [handle] = useState(() => Popover.createHandle<Details>());
  return (
    <HandleContext.Provider value={handle}>
      {children}
      <Popover.Root handle={handle}>
        {({ payload }) => (
          <Popover.Portal>
            <Popover.Positioner
              side="top"
              sideOffset={6}
              collisionPadding={8}
              className="z-50"
            >
              <Popover.Popup
                initialFocus={false}
                className="border-fancy-pants text-primary flex max-h-[min(24rem,var(--available-height))] w-max max-w-[min(22rem,var(--available-width))] flex-col gap-2 overflow-auto rounded-lg bg-white p-3 text-xs shadow-xl outline-none dark:bg-zinc-900"
              >
                {payload ? <PassageDetails {...payload} /> : null}
              </Popover.Popup>
            </Popover.Positioner>
          </Popover.Portal>
        )}
      </Popover.Root>
    </HandleContext.Provider>
  );
}

function PassageDetails({ language, text, words, heard }: Details) {
  return (
    <>
      <Popover.Title
        render={<div />}
        className="flex flex-col gap-0.5 font-normal"
      >
        <span className="text-primary/60">{LANGUAGE_NAMES[language]}</span>
        <span
          lang={language}
          dir={directionOf(language)}
          className={cn('text-xl leading-snug', SCRIPT_CLASS)}
        >
          {text}
        </span>
        <span className="text-primary/80 italic">
          {words.map((w) => w.transliteration).join(' ')}
        </span>
      </Popover.Title>
      <table className="w-full border-collapse text-left">
        <caption className="sr-only">Word by word</caption>
        <thead className="sr-only">
          <tr>
            <th scope="col">Word</th>
            <th scope="col">Meaning</th>
            <th scope="col">Strong’s number</th>
          </tr>
        </thead>
        <tbody>
          {words.map((w, i) => (
            // oxlint-disable-next-line react/no-array-index-key -- a word can come twice; the list never changes
            <tr key={i} className="border-primary/10 border-t align-baseline">
              <td
                lang={language}
                dir={directionOf(language)}
                className={cn('py-1 pr-3 text-base', SCRIPT_CLASS)}
              >
                {w.word}
              </td>
              <td className="py-1 pr-3">{w.meaning}</td>
              <td className="text-primary/60 py-1 text-right tabular-nums">
                {w.strongs}
              </td>
            </tr>
          ))}
        </tbody>
      </table>
      <Popover.Description className="text-primary/60">
        Transcribed as “{heard}”. Matched automatically, so it may be wrong.
      </Popover.Description>
      <p className="text-primary/60">
        Word data:{' '}
        <a
          href="https://www.stepbible.org"
          target="_blank"
          rel="noopener noreferrer"
          className="underline"
        >
          STEP Bible
        </a>{' '}
        (CC BY 4.0)
      </p>
    </>
  );
}

/**
 * A passage while it plays, with the word being said highlighted. Only this one
 * follows the player's time, so the rest of the transcript doesn't render again.
 */
function PlayingPassage({
  passage: { text, words },
  heard,
}: {
  passage: OriginalPassage;
  heard: readonly HeardWord[];
}) {
  const parts = text.split(' ');
  const starts = useMemo(
    () =>
      originalWordTimes(
        words.map((w) => w.transliteration),
        heard,
      ),
    [words, heard],
  );
  // Without a time for each word, all of it.
  const isTimed = parts.length === starts.length;
  const current = usePlaybackPosition((time) =>
    Math.max(
      0,
      starts.findLastIndex((start) => start <= time),
    ),
  );
  return (isTimed ? parts : [text]).map((part, i) => (
    // oxlint-disable-next-line react/no-array-index-key -- a word can come twice; the list never changes
    <Fragment key={i}>
      {i > 0 ? ' ' : null}
      <span
        className={cn(
          'rounded',
          (!isTimed || i === current) &&
            'bg-brand/20 text-brand dark:bg-primary/20 dark:text-primary',
        )}
      >
        {part}
      </span>
    </Fragment>
  ));
}

/**
 * What was said in Greek, Hebrew or Aramaic, in its own letters, in place of
 * the words the transcript has. Hovering, focusing and Enter, or a tap, tell
 * about all of it; a click also plays it.
 */
export function OriginalPhrase({
  passage,
  heard,
  isActive,
  isMatched,
  onSeek,
}: {
  passage: OriginalPassage;
  heard: readonly HeardWord[];
  isActive: boolean;
  isMatched: boolean;
  onSeek: () => void;
}) {
  const handle = useContext(HandleContext);
  // Punctuation stays with the English sentence around it.
  const all = joinWords(heard.map((w) => w.word));
  const before = /^[^\p{L}\p{N}]+/u.exec(all)?.[0] ?? '';
  const after = /[^\p{L}\p{M}\p{N}]+$/u.exec(all)?.[0] ?? '';
  const spelled = all.slice(before.length, all.length - after.length);
  return (
    <>
      {before}
      <Popover.Trigger
        handle={handle ?? undefined}
        payload={{ ...passage, heard: spelled }}
        openOnHover
        delay={150}
        closeDelay={100}
        onClick={onSeek}
        // Not a <button>, which can't wrap: some are a verse long.
        nativeButton={false}
        render={<span />}
        className={cn(
          'cursor-pointer rounded text-[1.1em] underline decoration-dotted decoration-1 underline-offset-4 outline-none focus-visible:ring-2 focus-visible:ring-brand/45',
          SCRIPT_CLASS,
          isMatched ? 'text-primary bg-orange-400/40' : 'hover:bg-primary/10',
        )}
      >
        <span lang={passage.language} dir={directionOf(passage.language)}>
          {isActive && !isMatched ? (
            <PlayingPassage passage={passage} heard={heard} />
          ) : (
            passage.text
          )}
        </span>
      </Popover.Trigger>
      {after}
    </>
  );
}
