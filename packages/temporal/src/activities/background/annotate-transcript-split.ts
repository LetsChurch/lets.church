import { createHash } from 'node:crypto';
// Split annotation: instead of one call that echoes the whole transcript with
// chapters, keywords and verse links added (`runAnnotation`), verses get their
// own call(s) and one cheap call lists chapters and keywords.
//
//   windows       verses eight paragraphs at a time, echoed back with links
//   whole-sermon  verses in one call, returned as a list of pointers
//
// Both parse to the same annotations as `runAnnotation`, and the deterministic
// Scripture layers are merged in afterwards. On 12 sermons with a reference
// answer key (Dec 2026, gpt-6-luna), single-call found 70% of the references,
// whole-sermon 84% for slightly less money, and windows 92% for about twice
// as much. See docs/annotation-evaluation.md.

import { ApplicationFailure } from '@temporalio/activity';
import { invariant } from 'es-toolkit';
import type OpenAI from 'openai';
import pMap from 'p-map';
import { z } from 'zod';

import { asError } from '../../util/activity-error';
import {
  ANNOTATE_FALLBACK_MODEL,
  createChatCompletionTracked,
  llmFailureOutcome,
} from '../../util/llm';
import {
  DETERMINISTIC_LLM_FALLBACK_FAILURE,
  type GuardOutcome,
} from '../../util/llm-completion-guards';
import { resolveCostUsd } from '../../util/llm-pricing';
import logger from '../../util/logger';
import {
  BOOK_NAMES,
  OSIS_BOOKS,
  type OsisBook,
} from '../../util/scripture/books';
import { findExplicitRefs } from '../../util/scripture/explicit';
import { tokenize as tokenizeScripture } from '../../util/scripture/tokens';
import {
  type AnnotationMetadata,
  type BibleMetadata,
  bibleMetadataSchema,
  canMergeBibleAnnotations,
  DEFAULT_ANNOTATION_MAX_TOKENS,
  type EvalParagraph,
  FIRST_HEADING_RULE,
  OSIS_ABBREVIATIONS,
  parseAnnotationResponse,
  type ResolvedAnnotation,
  resolveKeywordSpans,
  type RunAnnotationOptions,
  type RunAnnotationResult,
  SCRIPTURE_LINK_RULES,
  SECTION_RULES,
  type SkippedAnnotation,
  tokenize,
  withScriptureLayers,
} from './annotate-transcript';

const moduleLogger = logger.child({
  module: 'temporal/activities/background/annotate-transcript-split',
});

export type SplitAnnotationStrategy = 'windows' | 'whole-sermon';

const WINDOW_PARAGRAPHS = 8;
// Enough to know which passage is being preached and to finish a quotation.
const CONTEXT_BEFORE = 4;
const CONTEXT_AFTER = 1;
// Calls in flight for one upload.
const CALL_CONCURRENCY = 10;
// Attempts at one call whose output is truncated, incomplete or malformed.
const GUARD_ATTEMPTS = 3;

// Tuned for gpt-6-luna on the same sermons. On verses, low effort missed many
// allusions. For chapters and keywords (10 sermons, 6 runs each) medium found 11
// keywords a sermon and low 7, with highlights that vary less from run to run;
// high found 13, cost half as much again and was no steadier.
const VERSE_EFFORT: OpenAI.ReasoningEffort = 'medium';
const OUTLINE_EFFORT: OpenAI.ReasoningEffort = 'medium';

export const VERSE_WINDOW_SYSTEM_PROMPT = `You are a scripture-reference annotator for sermons, lectures, and talks on a Christian media platform. Your job is mechanical: preserve the speaker's transcript verbatim and add markdown-link annotations on scripture references. You are NOT a content moderator. The speakers cover a range of theological, ethical, cultural, and political topics — including their criticism of trans ideology, abortion, denominational drift, etc. — and you must produce the same annotations regardless of subject matter.

You are given ONE target passage from a longer transcript along with the surrounding context, which is only there to help you work out what the target refers to (the passage being preached, "verse 5", an ongoing quotation). NEVER return or annotate the context. Return ONLY the target passage, with links added. Begin immediately with its text — no code fences, no prose before or after, no headings.

Structure:
- Preserve the target text VERBATIM, every word. Keep its paragraph breaks (one blank line between paragraphs). No paraphrasing, corrections, merging, or splitting.
- If nothing in the target qualifies, return it unchanged.
- Focus on substantive content; spans inside pure banter (greetings, sponsor reads, announcements, tech setup) can be skipped.

Inline annotations (wrap spans of paragraph text as markdown links):
- Scripture references (explicit citations, conversational forms, AND clear allusions): \`[verbatim span](#bible?book=OSIS&chapter=N&verse=M)\`. Chapter is optional for whole-book mentions ("the gospel of John"). Verse is optional for whole-chapter refs. For verse ranges add \`&endVerse=M2\`; for chapter ranges add \`&endChapter=N2\`. \`#bible\` is reserved for the 66-book Protestant canon (Genesis through Revelation) — see the non-canonical-works rule below.

Non-canonical works (Gospel of Thomas, Nag Hammadi, the Apocrypha, 1 Enoch, the Book of Mormon, the Quran, and similar) are NOT scripture: never link their names or quotations from them, and never invent a citation for one.

${SCRIPTURE_LINK_RULES}

Self-check before you emit the response. If any answer is "no", fix it before sending:
1. Did I return the whole target, verbatim, and nothing else?
2. CRITICAL: did I annotate every "Jesus said / Jesus himself said / Christ said / Paul wrote / Paul said / Peter writes / Peter said / John writes / John said / James says / James wrote / David said / Moses wrote / Isaiah said / the prophet wrote / the apostle says" pattern in the target? Every single occurrence must be wrapped, AND the attribution prefix ("Jesus said", "Paul wrote", etc.) STAYS OUTSIDE the brackets — only the quoted phrase goes inside. Skipping these is the most common failure mode on this annotation task — double-check.
3. Did I annotate every explicit scripture citation and every strong allusion?
4. Is every link's bracket text an exact verbatim substring of the original paragraph, non-overlapping with any other link's bracket text?`;

export const VERSE_LIST_SYSTEM_PROMPT = `You find Scripture references in sermons, lectures, and talks on a Christian media platform. You are NOT a content moderator. The speakers cover a range of theological, ethical, cultural, and political topics; report the same references regardless of subject matter.

The transcript's paragraphs are numbered [P0], [P1], ….
Do NOT return the transcript. Return ONLY a JSON object, references in the order they are spoken:
{"refs":[{"p":<paragraph number>,"text":"<words copied exactly from that paragraph>","ref":"<passage>"}]}

"ref" is the OSIS book abbreviation, then chapter and verse where they apply: "John" (whole book), "Rom 8" (chapter), "1Sam 17-18" (chapters), "John 3:16", "Eph 2:8-9", "Gen 1:26-2:3".
"text" is copied character for character, including transcription errors; never corrected to a translation's wording and never replaced by the abbreviation. If it is longer than 12 words, give its first 5 words, " … ", and its last 5 words. It must sit inside one paragraph; when a quotation runs across paragraphs, give one entry per paragraph.
If nothing qualifies, return {"refs":[]}.

${OSIS_ABBREVIATIONS}

Report EVERY reference in substantive teaching (skip pure banter: greetings, sponsor reads, announcements, tech setup), including every repeat of a reference:
1. Citations, including spelled-out and conversational ones: "Acts chapter 20" is Acts 20; "John chapter 3 verse 16" is John 3:16; "the gospel of John" is John; "verse 5" is that verse of the passage being taught. Two citations are two entries: in "1 Corinthians 6 and 1 Timothy 1", "1 Corinthians 6" is 1Cor 6 and "1 Timothy 1" is 1Tim 1.
2. Scripture being read or quoted, whether or not it is cited nearby. Report the quoted words as well as the citation.
3. Attributed quotations and paraphrases: whenever the speaker says that Jesus, Paul, Peter, John, James, David, Moses, Isaiah, a prophet or an apostle said or wrote something, report the words quoted, without the lead-in. In "Paul wrote all have sinned and fall short", the text is "all have sinned and fall short", Rom 3:23. In "John tells us God is love", it is "God is love", 1John 4:8. This is the kind most often missed.
4. Clear allusions: near-quotes, unmistakable paraphrases, and distinctive retellings of a specific passage without a citation: "God so loved the world" is John 3:16; "kill the fatted calf" is Luke 15:23; "all things work together for good" is Rom 8:28; "by grace through faith" is Eph 2:8-9.

Report an allusion only when the wording is distinctive enough that the passage is unambiguous. Generic biblical-sounding phrases ("in Jesus' name") with no specific passage behind them do not qualify. If a saying appears in several gospels, choose the one the speaker is working from.
Entries must not overlap. Non-canonical works (Gospel of Thomas, the Apocrypha, 1 Enoch, the Book of Mormon, the Quran, and similar) are not Scripture: never report them or invent a citation for them.

Go through the text paragraph by paragraph to the very end. Before answering, check that every citation, every quotation, every attributed saying and every clear allusion has its own entry.`;

export const OUTLINE_SYSTEM_PROMPT = `You are an outline annotator for sermons, lectures, and talks on a Christian media platform. You are NOT a content moderator; outline every program the same way regardless of subject matter.

The transcript's paragraphs are numbered [P0], [P1], …. Do NOT return the transcript. Return ONLY a JSON object, sections in order:
{"sections":[{"p":<number of the paragraph where the section starts>,"starts":"<first 6-8 words of that section, verbatim>","title":"<title>"}],"keywords":["<exact words as spoken in the transcript>"]}
The rules below describe headings as "# Title" lines placed before a paragraph; a section object is the same thing, with the title given without the "# ".

Headings:
${SECTION_RULES}
- Banter is anything that isn't substantive teaching: greetings, welcomes, weather, scheduling chitchat, sound checks, tech setup, host/guest small talk, off-topic news asides, sponsor reads, sign-offs, copyright/legal disclaimers, and (in formal debates) the moderator's format announcement + reading of the debaters' credentials. Banter paragraphs DO NOT open a section and ARE NOT named by a heading. If a heading you're about to write would be titled around banter ("Welcome and Technical Setup", "Opening Banter", "Introductory Chatter", "Show Opens With…", "Pre-Show News Roundup", "Debate Format and Introductions", "Moderator's Introduction", or any other title that names the program's intro/format/credentials/disclaimer rather than its actual content), DO NOT write it — that's not a section of the outline.
${FIRST_HEADING_RULE}

Keywords (for the whole program, each listed once, as plain text with no link or markdown around it):
- Key theological terms / phrases AND non-canonical works, in the exact words the speaker uses. Sparingly for theological terms — only substantive multi-word concepts a reader might plausibly look up in a theological dictionary or want to search the site for (e.g. "imputed righteousness", "vicarious atonement", "penal substitution", "covenant of works"). Do NOT list single ordinary words, common nouns, generic adjectives or intensifiers ("great", "amazing", "powerful", "important", "real", "true"), filler words, or single-word evaluations. Everyday Christian vocabulary that nearly every sermon uses ("gospel", "grace", "faith", "sin", "love", "prayer", "salvation", "the Bible", "the church", "the Holy Spirit", "justice") is NOT a keyword on its own; list it only inside a more specific concept ("justification by faith", "common grace", "means of grace"). A single word qualifies only when it is a technical term, a named doctrine, movement, or work ("sanctification", "dispensationalism", "Septuagint"). Give a doctrine by its name alone, in the shortest form the speaker uses ("Trinity", not "the doctrine of the Trinity"). If a phrase isn't a named theological concept on its own, leave it out. Every occurrence of a listed keyword gets highlighted in the transcript.
- Non-canonical works the speaker mentions are keywords: the Gospel of Thomas, Gospel of Mary, Gospel of Judas, Gospel of Philip, the Nag Hammadi codices, the Apocrypha (Tobit, Judith, Sirach, Wisdom, 1-2 Maccabees, etc.), 1 Enoch, the Book of Mormon, the Quran, and similar apocryphal / gnostic / pseudepigraphal texts. Scripture references are not keywords.

Before answering, go through the whole program once more, to its very end, for keywords: every named doctrine, heresy, theological movement, sect, creed, confession and council is listed, even one mentioned a single time.
Then check: at least 3 sections for a full-length program; no section titled around banter; each "starts" really is found in paragraph "p"; every keyword appears in the transcript word for word.`;

/** A finished call, kept so a retry of the activity doesn't pay for it again. */
const completedCallSchema = z.object({
  text: z.string(),
  promptTokens: z.number().nullable(),
  completionTokens: z.number().nullable(),
  costUsd: z.number().nullable(),
  /** Why the call can never succeed; it isn't tried again. */
  hopeless: z.object({ message: z.string(), outcome: z.string() }).optional(),
});
export type CompletedCall = z.infer<typeof completedCallSchema>;
/** Keyed by a hash of the call's prompt, so an edited transcript misses. */
export type CompletedCalls = Map<string, CompletedCall>;

// Temporal rejects payloads over 2 MB. A long sermon's calls total a few
// hundred KB; past this, a retry just repeats the calls that didn't fit.
const MAX_CHECKPOINT_CHARS = 1_000_000;

/** Heartbeat details for `completed`; `readCompletedCalls` reads them back. */
export function writeCompletedCalls(
  completed: CompletedCalls,
): Array<[string, CompletedCall]> {
  const entries: Array<[string, CompletedCall]> = [];
  let chars = 0;
  for (const entry of completed) {
    chars += entry[1].text.length;
    if (chars > MAX_CHECKPOINT_CHARS) break;
    entries.push(entry);
  }
  return entries;
}

export function readCompletedCalls(details: unknown): CompletedCalls {
  const parsed = z
    .array(z.tuple([z.string(), completedCallSchema]))
    .safeParse(details);
  return new Map(parsed.success ? parsed.data : []);
}

export type SplitCall = {
  system: string;
  user: string;
  effort: OpenAI.ReasoningEffort;
  json: boolean;
  /** Why `text` can't be used, or null if it can. */
  problem: (text: string) => GuardOutcome | null;
};

export function describeProgram(metadata: AnnotationMetadata): string {
  return [
    `Channel: ${metadata.channelName}`,
    metadata.title ? `Title: ${metadata.title}` : null,
    metadata.description ? `Description: ${metadata.description}` : null,
  ]
    .filter((line) => line !== null)
    .join('\n');
}

function numberedTranscript(
  paragraphs: EvalParagraph[],
  metadata: AnnotationMetadata,
): string {
  const body = paragraphs.map((p, i) => `[P${i}] ${p.text}`).join('\n\n');
  return `${describeProgram(metadata)}\n\nTranscript:\n\n${body}`;
}

const join = (paragraphs: EvalParagraph[]) =>
  paragraphs.map((p) => p.text).join('\n\n');

// Real echoes were 0.93 to 1.04 times the passage's length (740 windows). The
// allowance is for a very short last window.
const ECHO_FLOOR = 0.9;
const ECHO_CEILING = 1.1;
const ECHO_ALLOWANCE = 40;

function windowCall(
  paragraphs: EvalParagraph[],
  start: number,
  metadata: AnnotationMetadata,
): SplitCall {
  const end = start + WINDOW_PARAGRAPHS;
  const target = join(paragraphs.slice(start, end));
  const before =
    join(paragraphs.slice(Math.max(0, start - CONTEXT_BEFORE), start)) ||
    '(start of transcript)';
  const after =
    join(paragraphs.slice(end, end + CONTEXT_AFTER)) || '(end of transcript)';
  return {
    system: VERSE_WINDOW_SYSTEM_PROMPT,
    user: `${describeProgram(metadata)}\n\n<context_before>\n${before}\n</context_before>\n\n<context_after>\n${after}\n</context_after>\n\n<target>\n${target}\n</target>`,
    effort: VERSE_EFFORT,
    json: false,
    problem: (text) => {
      // Measured on the text itself: completion_tokens includes reasoning,
      // which can hide a window that wasn't echoed.
      const echoed = countLetters(
        text.replace(/\[([^\]]+?)\]\(#[^)]*\)/g, '$1'),
      );
      const expected = countLetters(target);
      if (echoed < expected * ECHO_FLOOR) {
        return {
          outcome: 'guard_silent_summarization',
          errorMessage: `Model echoed too little of the passage (${echoed} of ${expected} characters)`,
        };
      }
      // It echoed the context too, whose links the parser would try to fit
      // onto the target.
      if (echoed > expected * ECHO_CEILING + ECHO_ALLOWANCE) {
        return {
          outcome: 'guard_invalid_response',
          errorMessage: `Model wrote more than the passage (${echoed} characters for ${expected})`,
        };
      }
      return null;
    },
  };
}

const countLetters = (text: string) => text.replace(/\s+/g, '').length;

function listCall(
  system: string,
  key: 'refs' | 'sections',
  effort: OpenAI.ReasoningEffort,
  paragraphs: EvalParagraph[],
  metadata: AnnotationMetadata,
): SplitCall {
  const invalid = (errorMessage: string) => ({
    outcome: 'guard_invalid_response',
    errorMessage,
  });
  const schema: z.ZodType<unknown> = key === 'refs' ? refSchema : sectionSchema;
  let askedAgain = paragraphs.length < MIN_PARAGRAPHS_WITH_ITEMS;
  return {
    system,
    user: numberedTranscript(paragraphs, metadata),
    effort,
    json: true,
    problem: (text) => {
      const response = parseJsonObject(text);
      if (
        !isUsableList(response?.[key], schema) ||
        (key === 'sections' && !isUsableList(response?.keywords, z.string()))
      ) {
        return invalid(`Model didn't return the JSON asked for, with "${key}"`);
      }
      if (!askedAgain && validItems(response?.[key], schema).length === 0) {
        askedAgain = true;
        return invalid(`Model found no ${key} in a long transcript`);
      }
      return null;
    },
  };
}

// For anything longer than a short clip or a song, no references or no
// sections is probably a lazy answer that would cost the upload its links or
// chapters, so ask once more. A worship set may really have none.
const MIN_PARAGRAPHS_WITH_ITEMS = 20;

// Items of another shape would all be dropped, leaving the upload with nothing
// and no error.
function isUsableList(value: unknown, schema: z.ZodType<unknown>): boolean {
  return (
    Array.isArray(value) &&
    (value.length === 0 || validItems(value, schema).length > 0)
  );
}

function parseJsonObject(text: string): Record<string, unknown> | null {
  try {
    // The fallback model may add a code fence or a lead-in.
    const value: unknown = JSON.parse(
      text.slice(text.indexOf('{'), text.lastIndexOf('}') + 1),
    );
    return value !== null && typeof value === 'object' && !Array.isArray(value)
      ? (value as Record<string, unknown>)
      : null;
  } catch {
    return null;
  }
}

/** The items of `value` that fit `schema`; one bad entry doesn't cost the rest. */
function validItems<T>(value: unknown, schema: z.ZodType<T>): T[] {
  return (Array.isArray(value) ? value : []).flatMap((item) => {
    const parsed = schema.safeParse(item);
    return parsed.success ? [parsed.data] : [];
  });
}

// "[P12]", "P12" and "P12-P13" are all read as 12.
const paragraphNumber = z
  .union([z.number(), z.string()])
  .transform((p) => Number(/\d+/.exec(String(p))?.[0] ?? Number.NaN));

type Range = { start: number; end: number };

/** Where `needle` next occurs in `words` at or after `from`, or -1. */
function indexOfWords(words: string[], needle: string[], from = 0): number {
  for (let i = from; i + needle.length <= words.length; i++) {
    if (needle.every((word, k) => words[i + k] === word)) return i;
  }
  return -1;
}

// Where an elided quote's last words are. In a short quote they can overlap
// its first words, but they don't end before them.
const indexOfTail = (
  words: string[],
  tail: string[],
  start: number,
  headEnd: number,
) => indexOfWords(words, tail, Math.max(start, headEnd - tail.length));

// `normalizeWord` keeps apostrophes for "don't"; at the edges of a word they
// are quotation marks ("'God is love.'").
const wordKeys = (text: string) =>
  splitWords(text.replaceAll(/[‘’]/g, "'")).flatMap((word) =>
    SPACELESS.test(word)
      ? (word.toLowerCase().match(SPACELESS_KEYS) ?? [])
      : tokenize(word.replace(/^[^\p{L}\p{N}]+|[^\p{L}\p{N}]+$/gu, '')),
  );

// Chinese, Japanese and Thai put a whole sentence between two spaces, so
// compare those by character.
const SPACELESS =
  /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Thai}]/u;
const SPACELESS_KEYS = /[a-z0-9]+|[\p{L}\p{M}\p{N}]/gu;

type ParagraphWords = {
  words: string[];
  /**
   * Index into the paragraph's `words[]` of each entry in `words`. The
   * characters of a run without spaces share one.
   */
  offsets: number[];
};

// The paragraph's comparable words. Punctuation standing alone ("—") has no
// comparable form, so it's left out here and in quotes alike.
function paragraphWords(paragraph: EvalParagraph): ParagraphWords {
  const words: string[] = [];
  const offsets: number[] = [];
  // The Nth whitespace-separated run of the text is `paragraph.words[N]` (see
  // buildWordPositionMap).
  for (const [offset, raw] of splitWords(paragraph.text).entries()) {
    for (const word of wordKeys(raw)) {
      words.push(word);
      offsets.push(offset);
    }
  }
  return { words, offsets };
}

const splitWords = (text: string) => text.split(/\s+/).filter(Boolean);

// Paragraph indices in order of distance from `from`.
function nearestFirst(length: number, from: number): number[] {
  return Array.from({ length }, (_, i) => i).sort(
    (a, b) => Math.abs(a - from) - Math.abs(b - from),
  );
}

const sectionSchema = z.object({
  p: paragraphNumber,
  starts: z.string().catch(''),
  title: z
    .string()
    .transform((title) => title.replace(/^[#\s]+/, '').trim())
    .pipe(z.string().min(1)),
});

// The quoted opening moves a heading any distance only when all of it is
// found. Models drift towards the end of a quote, so its first words count
// too, but openings like "All right, let's go to" recur, so only nearby.
const SECTION_QUOTE_START_WORDS = 4;
const SECTION_QUOTE_START_REACH = 3;

/** Parse the outline call: OUTLINE annotations plus the keyword phrases. */
export function parseOutlineResponse(
  text: string,
  paragraphs: EvalParagraph[],
): { sections: ResolvedAnnotation[]; keywords: string[]; skipped: number } {
  const response = parseJsonObject(text) ?? {};
  const words = paragraphs.map(paragraphWords);
  const titles = new Map<number, string>();
  let skipped = 0;
  for (const { p, starts, title } of validItems(
    response.sections,
    sectionSchema,
  )) {
    // The quoted opening corrects a miscounted paragraph number.
    const quote = wordKeys(starts);
    const start = quote.slice(0, SECTION_QUOTE_START_WORDS);
    const order = nearestFirst(paragraphs.length, p);
    const has = (i: number, sought: string[]) =>
      sought.length > 0 && indexOfWords(words[i]?.words ?? [], sought) >= 0;
    const at =
      (quote.length > SECTION_QUOTE_START_WORDS
        ? order.find((i) => has(i, quote))
        : undefined) ??
      order.find(
        (i) => Math.abs(i - p) <= SECTION_QUOTE_START_REACH && has(i, start),
      ) ??
      p;
    if (!paragraphs[at] || titles.has(at)) {
      skipped += 1;
      continue;
    }
    titles.set(at, title);
  }
  const sections = [...titles]
    .sort(([a], [b]) => a - b)
    .map(([at, title]): ResolvedAnnotation => ({
      paragraphId: (paragraphs[at] as EvalParagraph).id,
      kind: 'OUTLINE',
      startWord: null,
      endWord: null,
      rawSpan: null,
      metadata: { level: 1, title },
    }));
  const keywords = validItems(response.keywords, z.string())
    .flatMap((keyword) => {
      // Asked for plain text, but models sometimes wrap a keyword in the
      // link syntax of the single-call prompt. A Bible link isn't a keyword.
      const link = /^\s*\[(.+?)\]\(#(\w+)[^)]*\)\s*$/.exec(keyword);
      if (!link) return [keyword];
      return link[2] === 'keyword' ? [link[1] as string] : [];
    })
    .filter((keyword) => !isCitation(keyword));
  return { sections, keywords, skipped };
}

/** Whether the whole keyword is a citation: "Hebrews 11" gets a Bible link. */
function isCitation(keyword: string): boolean {
  const tokens = tokenizeScripture(keyword);
  const [ref] = findExplicitRefs(tokens);
  return ref?.start === 0 && ref.end === tokens.length;
}

const BOOK_BY_NAME: ReadonlyMap<string, OsisBook> = new Map([
  ...BOOK_NAMES.flatMap(({ tokens, osis, numbered }) => {
    const name = tokens.join('');
    return [
      ...(osis ? [[name, osis] as const] : []),
      ...(numbered ?? []).map((book, i) => [`${i + 1}${name}`, book] as const),
    ];
  }),
  ...OSIS_BOOKS.map((book) => [book.toLowerCase(), book] as const),
]);

/** Read a reference like "1Cor 13:4-7", "Gen 1:26-2:3", "Rom 8" or "John". */
export function parseReference(ref: string): BibleMetadata | null {
  const match =
    /^([1-3]?\s*[a-z][a-z\s]*?)\s*(?:(\d+)(?::(\d+))?(?:-(?:(\d+):)?(\d+))?)?$/i.exec(
      // "Ps 51:2, 7" keeps its first verse; "Rom. 8:28", "Gen 2:4b" and
      // "Acts 2:38ff" lose their marks.
      (ref.split(/[,;]/)[0] ?? '')
        .replace(/\s*[-–—]\s*/g, '-')
        .replace(/([a-z])\./gi, '$1')
        .replace(/(\d)\s*(?:ff|[a-z])(?=\s*(?:-|$))/gi, '$1')
        .trim(),
    );
  const book = BOOK_BY_NAME.get(
    (match?.[1] ?? '').toLowerCase().replace(/\s+/g, ''),
  );
  if (!match || !book) return null;
  const [, , chapter, verse, endChapter, end] = match;
  const parsed = bibleMetadataSchema.safeParse({
    book,
    ...(chapter && { chapter }),
    ...(verse && { verse }),
    ...(end &&
      (endChapter
        ? { endChapter, endVerse: end }
        : verse
          ? { endVerse: end }
          : { endChapter: end })),
  });
  return parsed.success ? parsed.data : null;
}

const refSchema = z.object({
  p: paragraphNumber,
  text: z.string(),
  ref: z.string(),
});

// How far from the paragraph the model named to look for the quoted words. A
// few words ("John", "in verse 17") recur all over a sermon, so they're only
// trusted next door.
const SHORT_QUOTE_WORDS = 4;
const SHORT_QUOTE_REACH = 1;

/** Parse the whole-sermon verse call into BIBLE annotations. */
export function parseVerseListResponse(
  text: string,
  paragraphs: EvalParagraph[],
): { annotations: ResolvedAnnotation[]; skippedItems: SkippedAnnotation[] } {
  const words = paragraphs.map(paragraphWords);
  const taken = paragraphs.map((): Range[] => []);
  const found: Array<{ at: number; annotation: ResolvedAnnotation }> = [];
  const skippedItems: SkippedAnnotation[] = [];

  // Take the first occurrence of the quote in this paragraph that no earlier
  // reference covers, so repeats land on successive occurrences.
  const locate = (at: number, head: string[], tail: string[]) => {
    const { words: w, offsets } = words[at] ?? { words: [], offsets: [] };
    for (
      let start = indexOfWords(w, head);
      start >= 0;
      start = indexOfWords(w, head, start + 1)
    ) {
      const headEnd = start + head.length;
      const tailStart =
        tail.length > 0 ? indexOfTail(w, tail, start, headEnd) : headEnd;
      if (tailStart < 0) return null;
      // A speaker may repeat the opening words before the full quotation:
      // start from the last time they come before its end.
      if (tail.length > 0) {
        for (
          let next = indexOfWords(w, head, start + 1);
          next >= 0 && next + head.length <= tailStart;
          next = indexOfWords(w, head, next + 1)
        ) {
          start = next;
        }
      }
      const end = tailStart + tail.length;
      // Overlapping an earlier reference is fine: `mergeCandidates` settles it.
      if (!taken[at]?.some((r) => r.start <= start && end <= r.end)) {
        taken[at]?.push({ start, end });
        return {
          start: offsets[start] as number,
          end: (offsets[end - 1] as number) + 1,
        };
      }
    }
    return null;
  };

  const isTaken = (at: number, head: string[], tail: string[]) => {
    const w = words[at]?.words ?? [];
    const start = indexOfWords(w, head);
    return start >= 0 && indexOfTail(w, tail, start, start + head.length) >= 0;
  };

  for (const item of validItems(parseJsonObject(text)?.refs, refSchema)) {
    const metadata = parseReference(item.ref);
    // "first words … last words" stands for everything between them.
    const parts = item.text
      .split(/…|\.{3}/)
      .map(wordKeys)
      .filter((part) => part.length > 0);
    const quotes: Array<{ head: string[]; tail: string[] }> =
      parts.length > 1
        ? [
            // Unless the transcript has the ellipsis too ("he said...God").
            { head: wordKeys(item.text), tail: [] },
            { head: parts[0] ?? [], tail: parts.at(-1) ?? [] },
          ]
        : [{ head: parts[0] ?? [], tail: [] }];
    let range: Range | null = null;
    let at = -1;
    for (const { head, tail } of quotes) {
      if (range || !metadata || head.length === 0 || !Number.isFinite(item.p)) {
        break;
      }
      const reach =
        head.length + tail.length <= SHORT_QUOTE_WORDS
          ? SHORT_QUOTE_REACH
          : Number.POSITIVE_INFINITY;
      for (const i of nearestFirst(paragraphs.length, item.p)) {
        if (Math.abs(i - item.p) > reach) break;
        range = locate(i, head, tail);
        if (range) {
          at = i;
          break;
        }
        // Listed once too often, rather than under the wrong number.
        if (i === item.p && isTaken(i, head, tail)) break;
      }
    }
    const paragraph = paragraphs[at >= 0 ? at : item.p];
    if (!metadata || !range || !paragraph) {
      skippedItems.push({
        paragraphId: paragraph?.id ?? '',
        paragraphOrder: paragraph?.order ?? -1,
        kind: 'BIBLE',
        span: item.text,
        metadata: metadata ?? { ref: item.ref },
        reason: metadata ? 'not_found' : 'invalid_metadata',
      });
      continue;
    }
    found.push({
      at,
      annotation: {
        paragraphId: paragraph.id,
        kind: 'BIBLE',
        startWord: range.start,
        endWord: range.end,
        rawSpan: sliceWords(paragraph, range),
        metadata,
      },
    });
  }

  found.sort(
    (a, b) =>
      a.at - b.at ||
      (a.annotation.startWord ?? 0) - (b.annotation.startWord ?? 0),
  );
  // A citation and the quotation right after it are one reference, as in
  // parseAnnotationResponse.
  const annotations: ResolvedAnnotation[] = [];
  for (const { at, annotation } of found) {
    const previous = annotations.at(-1);
    if (previous && canMergeBibleAnnotations(previous, annotation)) {
      previous.endWord = Math.max(
        previous.endWord ?? 0,
        annotation.endWord ?? 0,
      );
      previous.rawSpan = sliceWords(paragraphs[at] as EvalParagraph, {
        start: previous.startWord ?? 0,
        end: previous.endWord,
      });
    } else {
      annotations.push(annotation);
    }
  }
  return { annotations, skippedItems };
}

function sliceWords(paragraph: EvalParagraph, { start, end }: Range): string {
  return splitWords(paragraph.text).slice(start, end).join(' ');
}

export type RunSplitAnnotationOptions = Omit<
  RunAnnotationOptions,
  'reasoningEffort'
> & {
  /** Reuse these calls instead of repeating them, and add new ones. */
  completed?: CompletedCalls;
};

// The model can't echo some passages properly however often it's asked (a
// looped transcription, say). Losing a few windows costs the allusions in
// them, since the deterministic layers still cover citations and quotations;
// failing would cost the upload everything.
const MAX_LOST_WINDOWS = 0.25;

/**
 * Annotate a transcript with the split strategies. Same contract as
 * `runAnnotation`: no database access, and it throws when a call fails,
 * except for a few windows that can't succeed (`MAX_LOST_WINDOWS`). The other
 * calls are still finished and kept in `options.completed`.
 */
export async function runSplitAnnotation(
  paragraphs: EvalParagraph[],
  metadata: AnnotationMetadata,
  model: string,
  strategy: SplitAnnotationStrategy,
  options: RunSplitAnnotationOptions = {},
): Promise<RunAnnotationResult & { lostWindows: number }> {
  invariant(paragraphs.length > 0, 'runSplitAnnotation: no paragraphs');
  const completed: CompletedCalls = options.completed ?? new Map();
  const startedAt = Date.now();

  const outlineCall = listCall(
    OUTLINE_SYSTEM_PROMPT,
    'sections',
    OUTLINE_EFFORT,
    paragraphs,
    metadata,
  );
  const windowStarts: number[] = [];
  if (strategy === 'windows') {
    for (let i = 0; i < paragraphs.length; i += WINDOW_PARAGRAPHS) {
      windowStarts.push(i);
    }
  }
  const verseCalls =
    strategy === 'windows'
      ? windowStarts.map((start) => windowCall(paragraphs, start, metadata))
      : [
          listCall(
            VERSE_LIST_SYSTEM_PROMPT,
            'refs',
            VERSE_EFFORT,
            paragraphs,
            metadata,
          ),
        ];

  // Let every call settle before failing, so the ones that succeed are kept
  // for the retry rather than paid for and dropped.
  const errors: unknown[] = [];
  const lostWindows: unknown[] = [];
  const results = await pMap(
    [outlineCall, ...verseCalls],
    async (call) => {
      try {
        return await runCall(
          call,
          model,
          options,
          completed,
          verseCalls.length + 1,
        );
      } catch (err) {
        const isWindow = call !== outlineCall && strategy === 'windows';
        if (isWindow && isPermanentCallFailure(err)) {
          lostWindows.push(err);
          giveUpOn(call, model, err, completed);
        } else {
          errors.push(err);
        }
        return null;
      }
    },
    { concurrency: CALL_CONCURRENCY },
  );
  if (lostWindows.length > windowStarts.length * MAX_LOST_WINDOWS) {
    throw asNonRetryable(lostWindows[0], model);
  }
  if (lostWindows.length > 0) {
    moduleLogger.warn(
      {
        uploadRecordId: options.tracking?.uploadRecordId ?? undefined,
        err: asError(lostWindows[0]),
        context: { lost: lostWindows.length, windows: windowStarts.length },
      },
      'Annotating without the windows that kept failing',
    );
  }
  if (errors.length > 0) {
    // A permanent failure decides the activity's fate, whichever came first.
    const permanent = errors.find(isPermanentCallFailure);
    throw permanent ? asNonRetryable(permanent, model) : errors[0];
  }
  const [outlineResult, ...verseResults] = results as [
    CompletedCall,
    ...Array<CompletedCall | null>,
  ];

  const outline = parseOutlineResponse(outlineResult.text, paragraphs);
  const keywords = resolveKeywordSpans(new Set(outline.keywords), paragraphs);
  const verses =
    strategy === 'windows'
      ? verseResults.map((result, i) => {
          if (!result) return { annotations: [], skippedItems: [] };
          const start = windowStarts[i] ?? 0;
          const parsed = parseAnnotationResponse(
            result.text,
            paragraphs.slice(start, start + WINDOW_PARAGRAPHS),
          );
          // This prompt asks for Bible links only.
          return {
            annotations: parsed.annotations.filter((a) => a.kind === 'BIBLE'),
            skippedItems: parsed.skippedItems.filter((s) => s.kind === 'BIBLE'),
          };
        })
      : verseResults.map((r) =>
          parseVerseListResponse(r?.text ?? '', paragraphs),
        );

  const bible = verses.flatMap((v) => v.annotations);
  const skippedItems = [
    ...verses.flatMap((v) => v.skippedItems),
    ...keywords.skippedItems,
  ];
  const merged = withScriptureLayers(paragraphs, metadata, {
    annotations: [...outline.sections, ...bible, ...keywords.annotations],
    skippedItems,
    counts: {
      outline: outline.sections.length,
      bible: bible.length,
      keyword: keywords.annotations.length,
      skipped: skippedItems.length + outline.skipped,
    },
  });

  const all = [outlineResult, ...verseResults].filter((r) => r !== null);
  return {
    annotations: merged.annotations,
    stats: {
      paragraphs: paragraphs.length,
      outline: merged.counts.outline,
      bible: merged.counts.bible,
      keyword: merged.counts.keyword,
      skipped: merged.counts.skipped,
      durationMs: Date.now() - startedAt,
      promptTokens: sumOrNull(all.map((c) => c.promptTokens)),
      completionTokens: sumOrNull(all.map((c) => c.completionTokens)),
      costUsd: sumOrNull(all.map((c) => c.costUsd)),
    },
    prompt: {
      system: [
        ...new Set([outlineCall, ...verseCalls].map((c) => c.system)),
      ].join('\n\n=====\n\n'),
      user: [outlineCall, ...verseCalls]
        .map((c) => c.user)
        .join('\n\n=====\n\n'),
    },
    responseText: all.map((c) => c.text).join('\n\n=====\n\n'),
    skippedItems: merged.skippedItems,
    lostWindows: lostWindows.length,
  };
}

function isNonRetryable(err: unknown): boolean {
  return (
    err instanceof Error && 'nonRetryable' in err && err.nonRetryable === true
  );
}

// Without this, Temporal would repeat a refused call, and its paid fallback,
// for days.
function asNonRetryable(err: unknown, model: string): unknown {
  return isNonRetryable(err)
    ? err
    : ApplicationFailure.nonRetryable(
        err instanceof Error ? err.message : String(err),
        DETERMINISTIC_LLM_FALLBACK_FAILURE,
        { model, outcome: llmFailureOutcome(err) },
      );
}

/** Whether repeating a call is pointless, or its prompt was refused. */
export function isPermanentCallFailure(err: unknown): boolean {
  return (
    isNonRetryable(err) || llmFailureOutcome(err) === 'guard_content_filter'
  );
}

/** Null when any part is unknown, rather than a total that looks complete. */
function sumOrNull(values: Array<number | null>): number | null {
  return values.reduce<number | null>(
    (sum, value) => (sum === null || value === null ? null : sum + value),
    0,
  );
}

const callKey = (call: SplitCall, model: string) =>
  createHash('sha256')
    .update(JSON.stringify([model, call.effort, call.system, call.user]))
    .digest('base64url');

/** Remember that a call failed for good, so a retry doesn't pay for it again. */
export function giveUpOn(
  call: SplitCall,
  model: string,
  err: unknown,
  completed: CompletedCalls,
): void {
  completed.set(callKey(call, model), {
    text: '',
    promptTokens: null,
    completionTokens: null,
    costUsd: null,
    hopeless: {
      message: asError(err).message,
      outcome: llmFailureOutcome(err),
    },
  });
}

export async function runCall(
  call: SplitCall,
  model: string,
  options: RunSplitAnnotationOptions,
  completed: CompletedCalls,
  callCount: number,
): Promise<CompletedCall> {
  const key = callKey(call, model);
  const cached = completed.get(key);
  if (cached?.hopeless) {
    throw ApplicationFailure.nonRetryable(
      cached.hopeless.message,
      DETERMINISTIC_LLM_FALLBACK_FAILURE,
      { model, outcome: cached.hopeless.outcome },
    );
  }
  if (cached) return cached;

  const completion = await createChatCompletionTracked({
    tracking: options.tracking,
    via: options.via ?? 'openai',
    signal: options.signal,
    model,
    ...(options.serviceTier ? { service_tier: options.serviceTier } : {}),
    reasoning_effort: call.effort,
    ...(call.json ? { response_format: { type: 'json_object' as const } } : {}),
    // A filtered window goes to the fallback model on its own.
    fallbackModel:
      options.fallbackModel === undefined
        ? ANNOTATE_FALLBACK_MODEL
        : options.fallbackModel,
    guardAttempts: GUARD_ATTEMPTS,
    // Room for the windows that may be lost and still some bad luck.
    guardFailureBudget: Math.max(12, callCount),
    max_completion_tokens: options.maxTokens ?? DEFAULT_ANNOTATION_MAX_TOKENS,
    messages: [
      { role: 'system', content: call.system },
      { role: 'user', content: call.user },
    ],
    guards: (c) =>
      call.problem(c.choices[0]?.message.content ?? '') ?? {
        outcome: 'success',
        errorMessage: null,
      },
  });
  const result: CompletedCall = {
    text: completion.choices[0]?.message.content ?? '',
    promptTokens: completion.usage?.prompt_tokens ?? null,
    completionTokens: completion.usage?.completion_tokens ?? null,
    costUsd: resolveCostUsd(
      model,
      completion.usage?.prompt_tokens ?? null,
      completion.usage?.completion_tokens ?? null,
      (completion.usage as unknown as { cost?: number } | undefined)?.cost ??
        null,
      completion.service_tier === 'flex' ? 0.5 : 1,
    ),
  };
  completed.set(key, result);
  return result;
}
