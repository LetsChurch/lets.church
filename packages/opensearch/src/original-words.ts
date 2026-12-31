import {
  type OriginalPassage,
  type OriginalQueryTerm,
  originalIndexKeys,
  originalQueryTerms,
  parseOriginal,
  strongsOf,
} from '@letschurch/util/original-words';
import { endsUnspaced, startsUnspaced } from '@letschurch/util/word-spacing';

import type { OsQuery } from './client';
import { ENGLISH_LOOKALIKES } from './english-lookalikes';

// Greek, Hebrew and Aramaic in media search. A paragraph's `text` has these
// words as they were heard ("halagos"), so each one is also indexed by the ways
// people type it, in `paragraphs.originals`. `paragraphs.originalParts` has the
// paragraph as the transcript shows it, for the snippet. Paragraphs without any
// have neither field.

/** A piece of a paragraph: English, or a phrase in its original language. */
export type OriginalPart = {
  text: string;
  /** What the transcript's text has instead. Only for a phrase. */
  heard?: string;
  /** The index keys of each of its words, or of all of them in one. */
  keys?: string[][];
};

export function indexOriginalPhrase(
  heard: string,
  passage: OriginalPassage,
): OriginalPart {
  const keys = passage.words.map((w) => originalIndexKeys(passage.language, w));
  return {
    text: passage.text,
    heard,
    keys: passage.text.split(' ').length === keys.length ? keys : [keys.flat()],
  };
}

/** An ORIGINAL annotation, and the words of the paragraph it's on. */
export type OriginalAnnotation = {
  startWord: number | null;
  endWord: number | null;
  metadata: unknown;
  words: ReadonlyArray<{ word: string }>;
};

/**
 * A paragraph's text as English and original-language pieces, from its ORIGINAL
 * annotations in order. Null without any it can place.
 */
export function splitOriginals(
  text: string,
  annotations: OriginalAnnotation[],
): OriginalPart[] | null {
  const parts: OriginalPart[] = [];
  let end = 0;
  for (const { startWord, endWord, metadata, words } of annotations) {
    const passage = parseOriginal(metadata);
    if (!passage || startWord === null || endWord === null) continue;
    const spelled = words
      .slice(startWord, endWord)
      .map((w) => w.word)
      .join(' ')
      // Punctuation stays with the English around it, as on the page.
      .replace(/^[^\p{L}\p{N}]+|[^\p{L}\p{M}\p{N}]+$/gu, '');
    // Past the words before it, so a phrase said twice isn't taken for the
    // first one.
    const from = words.slice(0, startWord).reduce((at, { word }) => {
      const found = text.indexOf(word, at);
      return found === -1 ? at : found + word.length;
    }, 0);
    const start = spelled ? text.indexOf(spelled, Math.max(from, end)) : -1;
    if (start === -1) continue;
    if (start > end) parts.push({ text: text.slice(end, start) });
    parts.push(indexOriginalPhrase(spelled, passage));
    end = start + spelled.length;
  }
  if (parts.length === 0) return null;
  if (end < text.length) parts.push({ text: text.slice(end) });
  return parts;
}

/** The paragraph as the transcript shows it. */
export const joinOriginals = (
  parts: OriginalPart[] | null | undefined,
): string | null => parts?.map((part) => part.text).join('') ?? null;

/** The value of `paragraphs.originals`. */
export const originalsField = (parts: OriginalPart[]): string =>
  [...new Set(parts.flatMap((part) => part.keys?.flat() ?? []))].join(' ');

// What OpenSearch's `stop` analyzer leaves out of the English search.
export const STOP_WORDS = new Set(
  'a an and are as at be but by for if in into is it no not of on or such that the their then there these they this to was will with'.split(
    ' ',
  ),
);

/** The words of a search. An English one is never the original by itself. */
const termsOf = (query: string): OriginalQueryTerm[] =>
  originalQueryTerms(query).map((t) => {
    const word = t.term.toLowerCase().replace(/[^\p{L}]+/gu, '');
    return STOP_WORDS.has(word) || ENGLISH_LOOKALIKES.has(word)
      ? { ...t, isOriginal: 'no' }
      : t;
  });
/** Whether it has a word in its own letters, or by Strong's number. */
export const isCertainlyOriginal = (query: string): boolean =>
  originalQueryTerms(query).some((t) => t.isOriginal === 'certain');
const isStopWord = ({ term }: { term: string }) =>
  STOP_WORDS.has(term.toLowerCase().replace(/[^\p{L}]+/gu, ''));

function boostOf(query: string) {
  // Above the text, which reads "G3056" as the letter G.
  const isNumber = ({ term, isOriginal }: OriginalQueryTerm) =>
    isOriginal === 'certain' && strongsOf(term);
  if (originalQueryTerms(query).some(isNumber)) return 10;
  // Level with it: a sermon in Greek has the same letters in its text.
  return isCertainlyOriginal(query) ? 1 : 0.01;
}

/**
 * Matches paragraphs that say a word of the search in its original language.
 * As for the English text, most of the words have to be there, in either form:
 * "John logos" finds λόγος beside "John". Null when no word could be one.
 *
 * A spelling may still be a name or a rarer English word, so a match by one only
 * adds to the end of the results. The best matches of an English search stay the
 * ones in English.
 */
export function originalParagraphQuery(query: string): OsQuery | null {
  const terms = termsOf(query).filter((t) => !isStopWord(t));
  const anchors = terms.filter((t) => t.isOriginal !== 'no');
  if (anchors.length === 0) return null;
  return {
    bool: {
      filter: [
        { terms: { 'paragraphs.originals': anchors.flatMap((t) => t.keys) } },
      ],
      should: terms.map(({ term, keys }) => ({
        dis_max: {
          queries: [
            { match: { 'paragraphs.text': term } },
            { match: { 'paragraphs.textEn': term } },
            ...keys.map((key) => ({ term: { 'paragraphs.originals': key } })),
          ],
        },
      })),
      minimum_should_match: '2<70%',
      boost: boostOf(query),
    },
  };
}

// About as much as OpenSearch shows around a highlight.
const CONTEXT_CHARS = 60;

const englishWords = (text: string) =>
  text.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? [];

/**
 * Whether a paragraph is better shown by its phrase in the original than as it
 * matched: for "John logos" it is, unless it has both of them in English.
 */
export function isAboutOriginal(parts: OriginalPart[], query: string): boolean {
  const said = new Set(parts.flatMap((part) => part.keys?.flat() ?? []));
  const english = new Set(
    parts.flatMap((part) => (part.keys ? [] : englishWords(part.text))),
  );
  let score = 0;
  for (const term of termsOf(query)) {
    if (isStopWord(term)) continue;
    const isSaid = term.keys.some((key) => said.has(key));
    if (isSaid && term.isOriginal === 'certain') return true;
    if (englishWords(term.term).some((word) => english.has(word))) score -= 1;
    else if (isSaid && term.isOriginal === 'likely') score += 1;
    // Neither: it says nothing about which one is meant.
  }
  return score >= 0 && originalSnippet(parts, query, null) !== null;
}

/**
 * The paragraph around the phrase with the most words of the search, in its own
 * letters and marked. Null when no phrase has one. Plain text without `toHtml`.
 */
export function originalSnippet(
  parts: OriginalPart[],
  query: string,
  toHtml: ((text: string) => string) | null,
): string | null {
  const terms = termsOf(query);
  const typed = new Set(terms.flatMap((t) => t.keys));
  const isTyped = (keys: string[]) => keys.some((key) => typed.has(key));
  // "to" is marked in a phrase with another word of the search, never alone.
  const anchors = new Set(
    terms.flatMap((t) => (t.isOriginal === 'no' ? [] : t.keys)),
  );
  const matches = parts.map((part) => {
    const said = new Set(part.keys?.flat());
    return [...anchors].some((key) => said.has(key))
      ? terms.filter((t) => t.keys.some((key) => said.has(key))).length
      : 0;
  });
  const most = Math.max(...matches);
  if (most <= 0) return null;
  // The first of them.
  const at = matches.indexOf(most);

  const show = (part: OriginalPart) => {
    if (!toHtml || !part.keys) return toHtml?.(part.text) ?? part.text;
    const words = part.keys.length > 1 ? part.text.split(' ') : [part.text];
    return words
      .map((word, i) =>
        isTyped(part.keys?.[i] ?? [])
          ? `<mark>${toHtml(word)}</mark>`
          : toHtml(word),
      )
      .join(' ');
  };
  // Whole phrases, and English cut between words.
  const around = (side: OriginalPart[], cut: (text: string) => string) => {
    const shown: string[] = [];
    let room = CONTEXT_CHARS;
    for (const part of side) {
      if (room <= 0) break;
      const text =
        part.keys || part.text.length <= room ? part.text : cut(part.text);
      shown.push(show({ ...part, text }));
      room -= part.text.length;
    }
    return shown;
  };
  // Chinese has no spaces to cut at, except beside the phrase.
  const before = around([...parts.slice(0, at)].reverse(), (text) => {
    const from = Math.max(0, text.length - CONTEXT_CHARS);
    const space = text.indexOf(' ', from);
    return text.slice(
      space === -1 || space > from + CONTEXT_CHARS / 2 ? from : space + 1,
    );
  }).reverse();
  const after = around(parts.slice(at + 1), (text) => {
    const space = text.lastIndexOf(' ', CONTEXT_CHARS);
    return text.slice(0, space < CONTEXT_CHARS / 2 ? CONTEXT_CHARS : space);
  });
  const phrase = parts[at];
  return [...before, phrase ? show(phrase) : '', ...after].join('').trim();
}

/**
 * Matches it between words: not "ho" in "whom", nor "am" in "&amp;". Chinese and
 * Japanese have nothing between theirs.
 */
const wholeWords = (text: string) => {
  const before = startsUnspaced(text) ? '' : '(?<![\\p{L}\\p{M}\\p{N}&])';
  const after = endsUnspaced(text) ? '' : '(?![\\p{L}\\p{M}\\p{N}])';
  return new RegExp(
    `${before}${text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}${after}`,
    'u',
  );
};

/**
 * A snippet of the text as heard, with its phrases in their own letters. One
 * is left alone when it isn't clear where it is: the words come twice, or the
 * snippet cuts or marks them.
 */
export function showOriginals(
  snippet: string,
  parts: OriginalPart[],
  toHtml: ((text: string) => string) | null,
): string {
  const heard = parts.map((part) => part.heard ?? part.text).join('');
  // OpenSearch escapes these two its own way ("sh'ma").
  const escaped = toHtml
    ? snippet
        .replaceAll('&#x27;', toHtml("'"))
        .replaceAll('&#x2F;', toHtml('/'))
    : snippet;
  return parts.reduce((text, part) => {
    if (!part.heard || heard.split(wholeWords(part.heard)).length !== 2) {
      return text;
    }
    const pieces = text.split(wholeWords(toHtml?.(part.heard) ?? part.heard));
    return pieces.length === 2
      ? pieces.join(toHtml?.(part.text) ?? part.text)
      : text;
  }, escaped);
}
