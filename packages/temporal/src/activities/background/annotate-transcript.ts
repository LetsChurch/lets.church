import {
  Annotation,
  Channel,
  db,
  TranscriptParagraph,
  UploadRecord,
} from '@letschurch/db';
import { diffChars } from 'diff';
import { asc, count, eq, inArray } from 'drizzle-orm';
import { invariant } from 'es-toolkit';
import type OpenAI from 'openai';
import { z } from 'zod';

import { whileHeartbeating } from '../../util/heartbeat';
import {
  ANNOTATE_FALLBACK_MODEL,
  ANNOTATE_MODEL,
  ANNOTATE_REASONING_EFFORT,
  createChatCompletionTracked,
} from '../../util/llm';
import {
  ANNOTATION_COMPLETION_FLOOR,
  ANNOTATION_CHARS_PER_TOKEN,
  getAnnotationCompletenessGuard,
} from '../../util/llm-completion-guards';
import { resolveCostUsd } from '../../util/llm-pricing';
import logger from '../../util/logger';
import { augmentBibleAnnotations } from '../../util/scripture';
import { OSIS_BOOKS } from '../../util/scripture/books';
import { invalidateStudyGuide, lockUploadAnnotations } from './annotation-lock';

const moduleLogger = logger.child({
  module: 'temporal/activities/background/annotate-transcript',
});

// One LLM call generates all three annotation kinds. The model returns
// the transcript back as a markdown document with:
//   - `# Heading` lines preceding paragraphs that open a section
//   - inline `[span](#bible?book=…&chapter=…&verse=…)` for scripture refs
//   - inline `[span](#keyword)` for notable terms / key phrases
// We pull headings out as OUTLINE annotations (attached to the paragraph
// they precede) and the inline links as BIBLE / KEYWORD annotations with
// word-level offsets into paragraph.words[]. Word offsets (not char) keep
// us robust against minor text drift when the model lightly edits the
// paragraph as it goes — at worst we lose an annotation, never cut a word.
//
// Earlier iterations tried a sparse-JSON output format where the model
// returned `{paragraphs: [{order, headings, annotatedText}]}`. In
// practice the model hallucinated paragraph `order` numbers — emitting
// valid-looking annotations but assigning them to random paragraphs
// tens of indices off. Echoing the full transcript back as markdown
// and resolving positions on our end with a char-diff (see
// `buildModelToOriginalMap`) avoids that failure mode entirely.

// Bible URL query params (`#bible?book=…[&chapter=…][&verse=…][&endVerse=…][&endChapter=…]`).
// Book-only refs (whole-book mentions like "the gospel of John") are
// valid and emitted by the prompt's own examples; chapter is optional.
// Verse / endChapter / endVerse only meaningful when chapter is set —
// not enforced in the schema; downstream consumers should null-check.
//
// `book` is a closed enum of the 66 Protestant-canon OSIS abbreviations
// the prompt enumerates. Validating here means the activity rejects
// rows where the LLM emitted a typo'd or apocryphal book id (those land
// as `skipped_items` in the eval surface rather than as malformed
// annotation rows in the DB). The frontend renderer can then trust
// `metadata.book` is one of these values without a defensive lookup.
export const bibleMetadataSchema = z.object({
  book: z.enum(OSIS_BOOKS),
  chapter: z.coerce.number().int().positive().optional(),
  verse: z.coerce.number().int().positive().optional(),
  endChapter: z.coerce.number().int().positive().optional(),
  endVerse: z.coerce.number().int().positive().optional(),
});
export type BibleMetadata = z.infer<typeof bibleMetadataSchema>;

// Citation text and its immediately following quotation are one local
// reference event, even when the model links them separately. Two intervening
// words covers natural joins such as "says" and "says that" without collapsing
// later repetitions of the same passage.
const MAX_SAME_REFERENCE_GAP_WORDS = 2;

function isSameBibleReference(
  left: BibleMetadata,
  right: BibleMetadata,
): boolean {
  return (
    left.book === right.book &&
    left.chapter === right.chapter &&
    left.verse === right.verse &&
    left.endChapter === right.endChapter &&
    left.endVerse === right.endVerse
  );
}

export function canMergeBibleAnnotations(
  left: ResolvedAnnotation,
  right: ResolvedAnnotation,
): boolean {
  return (
    left.paragraphId === right.paragraphId &&
    left.startWord !== null &&
    left.endWord !== null &&
    right.startWord !== null &&
    right.endWord !== null &&
    right.startWord <= left.endWord + MAX_SAME_REFERENCE_GAP_WORDS &&
    right.endWord >= left.startWord &&
    isSameBibleReference(
      left.metadata as BibleMetadata,
      right.metadata as BibleMetadata,
    )
  );
}

// Match every inline annotation link in a paragraph's annotatedText.
// Captures: 1=span, 2=kind, 3=query string (incl. leading `?`, optional).
const LINK_RE = /\[([^\]]+?)\]\(#(bible|keyword)(\?[^)]*)?\)/g;

// Normalize a single word for matching: lowercase + strip surrounding
// punctuation but keep inner apostrophes ("can't" -> "can't"). Whitespace
// is already separated out by callers.
function normalizeWord(s: string): string {
  return s
    .toLowerCase()
    .replace(/^[^\p{L}\p{N}]+/u, '')
    .replace(/[^\p{L}\p{N}']+$/u, '');
}

function tokenize(s: string): string[] {
  return s
    .split(/\s+/)
    .map(normalizeWord)
    .filter((t) => t.length > 0);
}

export type EvalParagraph = {
  id: string;
  order: number;
  text: string;
  words: Array<{ word: string; start: number; end: number }>;
};

export type AnnotationMetadata = {
  channelName: string;
  title: string | null;
  description: string | null;
};

export type ResolvedAnnotation = {
  paragraphId: string;
  kind: 'OUTLINE' | 'BIBLE' | 'KEYWORD';
  startWord: number | null;
  endWord: number | null;
  rawSpan: string | null;
  metadata: Record<string, unknown>;
};

export type KeywordAnnotationResolver = (span: string) => ResolvedAnnotation[];

/** The canonical punctuation/case-insensitive global keyword propagation pass. */
export function createKeywordAnnotationResolver(
  paragraphs: EvalParagraph[],
): KeywordAnnotationResolver {
  const tokenized = paragraphs.map((paragraph) => ({
    paragraph,
    tokens: paragraph.words.map((word) => normalizeWord(word.word)),
  }));
  return (span: string): ResolvedAnnotation[] => {
    const spanTokens = tokenize(span);
    const annotations: ResolvedAnnotation[] = [];
    if (spanTokens.length === 0) return annotations;
    for (const { paragraph, tokens } of tokenized) {
      for (let i = 0; i + spanTokens.length <= tokens.length; i++) {
        let matches = true;
        for (let j = 0; j < spanTokens.length; j++) {
          if (tokens[i + j] !== spanTokens[j]) {
            matches = false;
            break;
          }
        }
        if (!matches) continue;
        annotations.push({
          paragraphId: paragraph.id,
          kind: 'KEYWORD',
          startWord: i,
          endWord: i + spanTokens.length,
          rawSpan: span,
          metadata: {},
        });
      }
    }
    return annotations;
  };
}

export type RunAnnotationOptions = {
  maxTokens?: number;
  /** Optional audit-log context; omit only from scripts/tests. */
  tracking?: { activity: string; uploadRecordId?: string | null };
  /** Admin evals use OpenRouter; production defaults to direct OpenAI. */
  via?: 'openai' | 'openrouter';
  /** Restricted by the shared client to the production annotation activity. */
  serviceTier?: 'flex';
  /** Content-filter fallback; null prevents a recursive fallback attempt. */
  fallbackModel?: string | null;
  /**
   * OpenAI reasoning effort for the primary model. Production sends
   * `ANNOTATE_REASONING_EFFORT`; evals leave it unset so arbitrary models
   * keep their defaults. Not forwarded to the content-filter fallback.
   */
  reasoningEffort?: OpenAI.ReasoningEffort;
  /** Aborts the LLM request (the admin eval page's cancel). */
  signal?: AbortSignal;
};

// One skipped inline annotation: the model asked to wrap this span but
// the char-diff aligner couldn't locate it in the paragraph, or the
// bible metadata failed validation. Returned to the eval surface so the
// admin can see what's being dropped and why.
export type SkippedAnnotation = {
  paragraphId: string;
  paragraphOrder: number;
  kind: 'BIBLE' | 'KEYWORD';
  span: string;
  metadata: Record<string, unknown>;
  reason: 'not_found' | 'invalid_metadata';
};

export type AnnotationStats = {
  paragraphs: number;
  outline: number;
  bible: number;
  keyword: number;
  skipped: number;
  durationMs: number;
  promptTokens: number | null;
  completionTokens: number | null;
  // USD cost reported by OpenRouter when `usage: { include: true }` is
  // set on the request. Null when the upstream provider doesn't report
  // it (some Anthropic/Google routings, or future models that opt out).
  costUsd: number | null;
};

export type RunAnnotationResult = {
  annotations: ResolvedAnnotation[];
  stats: AnnotationStats;
  // The exact messages we sent to the model. Returned so the admin
  // LLM-eval surface can show "copy prompt" for debugging — what the
  // model saw vs. what it returned.
  prompt: { system: string; user: string };
  // Raw markdown text the model emitted (after fence-stripping).
  // Returned so the admin LLM-eval surface can show "copy output" and
  // diff it against the input transcript.
  responseText: string;
  // Inline annotations the model emitted that we couldn't materialize
  // (span couldn't be located in the paragraph, or bible metadata was
  // malformed). Counted in `stats.skipped`; surfaced individually so
  // the eval UI can show *what* was skipped and *why*.
  skippedItems: SkippedAnnotation[];
};

// Default output cap for the production annotate activity. High enough that
// no seed-corpus transcript ever truncates here; provider-side cap is what
// actually bounds the request. Override per-call (e.g. from the admin
// LLM-eval surface) when routing to a model with a smaller output budget
// (DeepSeek-style providers cap at 8K-16K — requesting more makes
// OpenRouter reject the call before it ever runs).
export const DEFAULT_ANNOTATION_MAX_TOKENS = 32768;

// Build the user-message content for an annotation request.
function buildAnnotationUserContent(
  paragraphs: EvalParagraph[],
  metadata: AnnotationMetadata,
): string {
  const transcriptBody = paragraphs.map((p) => p.text).join('\n\n');
  const metadataLines = [
    `Channel: ${metadata.channelName}`,
    metadata.title ? `Title: ${metadata.title}` : null,
    metadata.description ? `Description: ${metadata.description}` : null,
  ].filter((l): l is string => l !== null);
  return `${metadataLines.join('\n')}\n\nTranscript:\n\n${transcriptBody}`;
}

// Build a chat.completions.create body for annotation evals and tests.
export function buildAnnotationChatBody(
  paragraphs: EvalParagraph[],
  metadata: AnnotationMetadata,
  model: string,
  maxTokens: number = DEFAULT_ANNOTATION_MAX_TOKENS,
): Record<string, unknown> {
  return {
    model,
    // gpt-5.4 family rejects `max_tokens` and requires
    // `max_completion_tokens`. OpenRouter accepts the new name and
    // forwards it correctly to non-OpenAI providers (verified against
    // anthropic/claude-haiku-4-5).
    max_completion_tokens: maxTokens,
    // Intentionally omit `temperature`. Production uses the model's default,
    // and this body is also shared by evals that target models with different
    // sampling-parameter contracts.
    messages: [
      { role: 'system', content: SYSTEM_PROMPT },
      {
        role: 'user',
        content: buildAnnotationUserContent(paragraphs, metadata),
      },
    ],
  };
}

// Parse a model-emitted annotation response: fence-strip, build the
// char-diff + word-position maps, walk headings + inline-link pass +
// keyword global pass. Returns the resolved annotations + skipped
// items + counts, plus the stripped text for "copy output" eval
// affordances.
function parseAnnotationResponse(
  raw: string,
  paragraphs: EvalParagraph[],
): {
  annotations: ResolvedAnnotation[];
  skippedItems: SkippedAnnotation[];
  counts: { outline: number; bible: number; keyword: number; skipped: number };
  responseText: string;
} {
  // Defensive fence-strip in case the model wraps its document despite
  // explicit instructions. Doing it once up-front means `responseText`
  // is clean for the eval "copy output" affordance and the diff pass
  // sees the same text the eval UI shows.
  const stripped = raw
    .trim()
    .replace(/^```(?:markdown|md)?\s*/i, '')
    .replace(/\s*```$/i, '');

  // Build two position maps:
  //   1. wordAt: char offset in `transcriptBody` → (paragraphIdx,
  //      wordIdx), null for whitespace and the `\n\n` separators.
  //   2. modelToOriginal: char offset in `stripped` → char offset in
  //      `transcriptBody`, -1 for chars the model added (link
  //      decorations, inserted headings, spurious whitespace).
  //
  // Together they let us walk every link/heading the model emitted and
  // find exactly where it lives in the original — bypassing any
  // per-paragraph alignment that would otherwise fail when the model
  // merges, splits, or reorders paragraphs.
  const transcriptBody = paragraphs.map((p) => p.text).join('\n\n');
  const wordAt = buildWordPositionMap(paragraphs);
  const modelToOriginal = buildModelToOriginalMap(transcriptBody, stripped);

  const annotations: ResolvedAnnotation[] = [];
  const skippedItems: SkippedAnnotation[] = [];
  let outlineCount = 0;
  let bibleCount = 0;
  let keywordCount = 0;
  let skippedInline = 0;
  let lastBible:
    | {
        annotation: ResolvedAnnotation;
        startOrig: number;
        endOrig: number;
      }
    | undefined;

  // --- Headings -----------------------------------------------------
  // A heading line in the model output is a pure insertion (no
  // corresponding chars in the original). To attach it to a paragraph,
  // scan forward past the heading line for the first model char that
  // *does* map back to the original — that char's paragraph is the one
  // the heading opens.
  HEADING_RE.lastIndex = 0;
  for (const headingMatch of stripped.matchAll(HEADING_RE)) {
    const title = headingMatch[1]?.trim();
    if (!title || headingMatch.index === undefined) continue;
    let scan = headingMatch.index + headingMatch[0].length;
    while (scan < stripped.length && modelToOriginal[scan] === -1) scan++;
    if (scan >= stripped.length) continue;
    const origPos = modelToOriginal[scan] as number;
    const wp = wordAt[origPos];
    if (!wp) continue;
    const paragraph = paragraphs[wp.paragraphIdx] as EvalParagraph;
    annotations.push({
      paragraphId: paragraph.id,
      kind: 'OUTLINE',
      startWord: null,
      endWord: null,
      rawSpan: null,
      metadata: { level: 1, title },
    });
    outlineCount += 1;
  }

  // --- Inline links -------------------------------------------------
  // Bible refs: resolve each link's span chars through the diff map to
  // find its real position in the original transcript. From there,
  // wordAt gives us paragraph + word range.
  //
  // Keywords: collect the distinct span texts the model wrapped. We
  // *don't* use their positions — keywords aren't context-specific, so
  // we'll do a global pass below to highlight every occurrence in
  // every paragraph.
  const keywordSpans = new Set<string>();
  LINK_RE.lastIndex = 0;
  for (const match of stripped.matchAll(LINK_RE)) {
    const [, span, kindLower, queryRaw] = match;
    if (!span || !kindLower || match.index === undefined) continue;

    if (kindLower === 'keyword') {
      keywordSpans.add(span);
      continue;
    }

    // Bible: locate the span via the model→original map.
    const spanStartModel = match.index + 1; // skip the '['
    const spanEndModel = spanStartModel + span.length; // exclusive

    let startOrig = -1;
    for (let k = spanStartModel; k < spanEndModel; k++) {
      if (modelToOriginal[k] !== -1) {
        startOrig = modelToOriginal[k] as number;
        break;
      }
    }
    let endOrig = -1;
    for (let k = spanEndModel - 1; k >= spanStartModel; k--) {
      if (modelToOriginal[k] !== -1) {
        endOrig = modelToOriginal[k] as number;
        break;
      }
    }

    const intendedMetadata = parseBibleQueryMetadata(queryRaw);

    if (startOrig === -1 || endOrig === -1) {
      skippedInline += 1;
      skippedItems.push({
        paragraphId: '',
        paragraphOrder: -1,
        kind: 'BIBLE',
        span,
        metadata: intendedMetadata,
        reason: 'not_found',
      });
      continue;
    }

    const startWp = wordAt[startOrig];
    const endWp = wordAt[endOrig];
    if (!startWp || !endWp || startWp.paragraphIdx !== endWp.paragraphIdx) {
      skippedInline += 1;
      const ownerIdx = startWp?.paragraphIdx ?? endWp?.paragraphIdx;
      const owner = ownerIdx !== undefined ? paragraphs[ownerIdx] : undefined;
      skippedItems.push({
        paragraphId: owner?.id ?? '',
        paragraphOrder: owner?.order ?? -1,
        kind: 'BIBLE',
        span,
        metadata: intendedMetadata,
        reason: 'not_found',
      });
      continue;
    }

    const paragraph = paragraphs[startWp.paragraphIdx] as EvalParagraph;
    const query = queryRaw ? queryRaw.slice(1) : '';
    const params = new URLSearchParams(query);
    const metaCandidate = bibleMetadataSchema.safeParse({
      book: params.get('book') ?? '',
      chapter: params.get('chapter') ?? undefined,
      verse: params.get('verse') ?? undefined,
      endChapter: params.get('endChapter') ?? undefined,
      endVerse: params.get('endVerse') ?? undefined,
    });
    if (!metaCandidate.success) {
      skippedInline += 1;
      skippedItems.push({
        paragraphId: paragraph.id,
        paragraphOrder: paragraph.order,
        kind: 'BIBLE',
        span,
        metadata: intendedMetadata,
        reason: 'invalid_metadata',
      });
      continue;
    }
    const metadata = metaCandidate.data;
    const annotation: ResolvedAnnotation = {
      paragraphId: paragraph.id,
      kind: 'BIBLE',
      startWord: startWp.wordIdx,
      endWord: endWp.wordIdx + 1,
      rawSpan: span,
      metadata: metadata as unknown as Record<string, unknown>,
    };
    const previousStart = lastBible?.annotation.startWord;
    const previousEnd = lastBible?.annotation.endWord;
    if (
      lastBible &&
      canMergeBibleAnnotations(lastBible.annotation, annotation) &&
      previousStart !== null &&
      previousStart !== undefined &&
      previousEnd !== null &&
      previousEnd !== undefined
    ) {
      const mergedStart = Math.min(previousStart, startWp.wordIdx);
      const mergedEnd = Math.max(previousEnd, endWp.wordIdx + 1);
      const mergedStartOrig = Math.min(lastBible.startOrig, startOrig);
      const mergedEndOrig = Math.max(lastBible.endOrig, endOrig);
      lastBible.annotation.startWord = mergedStart;
      lastBible.annotation.endWord = mergedEnd;
      lastBible.annotation.rawSpan = transcriptBody.slice(
        mergedStartOrig,
        mergedEndOrig + 1,
      );
      lastBible.startOrig = mergedStartOrig;
      lastBible.endOrig = mergedEndOrig;
      continue;
    }

    annotations.push(annotation);
    lastBible = { annotation, startOrig, endOrig };
    bibleCount += 1;
  }

  // --- Keyword global highlight pass --------------------------------
  const resolveKeyword = createKeywordAnnotationResolver(paragraphs);
  for (const span of keywordSpans) {
    // Punctuation-only keywords were ignored by the original parser.
    if (tokenize(span).length === 0) continue;
    const matches = resolveKeyword(span);
    annotations.push(...matches);
    keywordCount += matches.length;
    if (matches.length === 0) {
      skippedInline += 1;
      skippedItems.push({
        paragraphId: '',
        paragraphOrder: -1,
        kind: 'KEYWORD',
        span,
        metadata: {},
        reason: 'not_found',
      });
    }
  }

  return {
    annotations,
    skippedItems,
    counts: {
      outline: outlineCount,
      bible: bibleCount,
      keyword: keywordCount,
      skipped: skippedInline,
    },
    responseText: stripped,
  };
}

/**
 * Pure LLM-call + parse layer for annotation. Sends the paragraphs to the
 * chosen model, decodes the structured response, resolves inline spans to
 * word offsets, and returns annotation rows + run stats. Does NOT touch
 * the database — both `annotateTranscript` (the production activity) and
 * the admin LLM-eval tRPC mutation call this and decide what to do with
 * the result (persist vs. return-to-client).
 */

export const SYSTEM_PROMPT = `You are a scripture-reference and outline annotator for sermons, lectures, and talks on a Christian media platform. Your job is mechanical: preserve the speaker's transcript verbatim and add (a) section headings that outline the substantive content and (b) markdown-link annotations on scripture references and key theological terms. You are NOT a content moderator. The speakers cover a range of theological, ethical, cultural, and political topics — including their criticism of trans ideology, abortion, denominational drift, etc. — and you must produce the same outline + annotations regardless of subject matter. Reaching the end of the transcript and annotating ALL of it (especially scripture references in sections you find controversial) is required for the system to work.

Return the transcript back as a MARKDOWN DOCUMENT. Begin your response immediately with the document — do NOT wrap it in \`\`\`markdown fences, do NOT add any prose before or after.

Structure:
- Include EVERY input paragraph in the output, in INPUT ORDER, separated by exactly one blank line. Do not drop paragraphs. You MUST process every paragraph from the first to the last in the input — do not stop partway through. Reaching the final paragraph of the transcript is non-negotiable; if your response stops before the speaker's final words, the response is incomplete.
- Preserve each paragraph's text VERBATIM. No paraphrasing, no reordering, no corrections, no merging, no splitting. Do not add or remove words outside the link-wrapping rules below.

Headings:
- Outline the transcript with markdown headings. The set of "# Title" lines you emit should read like a coherent outline of the program's content — what the speaker covers, section by section, in the order it's covered.
- One "# Title" line on its own line goes immediately before the paragraph where each section starts. Top-level only ("# "), no nesting (no "## " or "### ").
- Aim for an outline that genuinely covers the program. A typical full-length sermon/talk/podcast has SEVERAL distinct substantive sections — often 3 to 10 headings depending on length and how many topics the speaker moves between. Scan the whole transcript before you decide where headings go. If you finish the document with zero, one, or two headings, you almost certainly missed real section breaks — re-read for "speaking of", "now let me", "okay, on to", "this clip is about", "let's talk about", different sermon points, different clips being analyzed, different Q&A questions, different rhetorical pivots, and place a heading before each one. Each distinct topic the speaker engages gets its own heading, even when topics are thematically related. Resist the urge to write a single broad heading covering multiple substantive sections — lumping titles like "Cultural Issues Today", "Various Theological Topics", or "Modern Christian Concerns" are anti-patterns; they paper over real section breaks. Split them.
- Every heading must be the title of a SUBSTANTIVE TEACHING section. Titles are concrete, content-specific phrases drawn from what the section actually teaches — e.g. "# Justification by Faith Alone", "# Why the Gospel of Thomas Is Not Canonical", "# The Image of God and Human Dignity", "# Cessationism vs Continuationism", "# Pastoral Care for the Grieving". Avoid generic labels and one-word titles.
- Format-specific section boundaries. In addition to topic pivots in continuous monologue, recognize these structural cues:
  * Q&A / call-in shows: each new caller's question is its own heading boundary. The host typically transitions ("all right, let's go with [name]", "let's talk to [name]", "go ahead [name]", "okay, [name]") and the caller poses a discrete question — the answer to that question is its own substantive section. Title by the question's topic, not the caller's name (e.g. "# Whether Christians May Have Images of Christ", not "# Marco's Question" or "# Question from Marco"). When the host returns to monologue between callers (e.g. for an off-topic tangent or a brief sign-off comment), apply the normal banter rule — those interludes don't earn a heading.
  * Enumerated essays / "N reasons for/why…" / sermon-point-list talks: each numbered or named item gets its own heading. If the speaker says "first reason / second reason / third reason", "first point / second point", "reason number one / reason number two", "and the third thing is…", write a heading per item — not one heading covering all the reasons. Title by the item's content (e.g. "# Sufficiency of Scripture", not "# Reason One").
  * Recorded clips with commentary: each clip the speaker introduces and then analyzes is its own heading boundary (signaled by "let's play this clip", "here's the next one", "this next clip is about…", "let me play this for you"). Title by the clip's topic or who the clip is critiquing.
  * Formal debates: opening statements, cross-examinations, rebuttals, closing statements, and audience Q&A are each their own heading boundary. The moderator's intro (format announcement + reading of debater credentials) is banter, not a section. Title each section by speaker surname + the argument/topic of that segment.
- Banter is anything that isn't substantive teaching: greetings, welcomes, weather, scheduling chitchat, sound checks, tech setup, host/guest small talk, off-topic news asides, sponsor reads, sign-offs, copyright/legal disclaimers, and (in formal debates) the moderator's format announcement + reading of the debaters' credentials. Banter paragraphs appear in the output verbatim but they DO NOT have a heading above them and they ARE NOT named by a heading. If a heading you're about to write would be titled around banter ("Welcome and Technical Setup", "Opening Banter", "Introductory Chatter", "Show Opens With…", "Pre-Show News Roundup", "Debate Format and Introductions", "Moderator's Introduction", or any other title that names the program's intro/format/credentials/disclaimer rather than its actual content), DO NOT write it — that's not a section of the outline.
- Where the first heading goes: if the program opens with banter (most do), the document's first lines are those banter paragraphs themselves, with no heading above them. The first "# Title" line appears later, immediately before the paragraph that opens the first substantive teaching topic (often signaled by phrases like "gotta start off the program today", "we've got to address", "speaking of X, …", a hard topic pivot). The document does not begin with a heading when the program begins with banter.
- Inline annotations (below) likewise focus on substantive content; spans inside pure banter paragraphs can be skipped.

Inline annotations (wrap spans of paragraph text as markdown links):
- Scripture references (explicit citations, conversational forms, AND clear allusions): \`[verbatim span](#bible?book=OSIS&chapter=N&verse=M)\`. Chapter is optional for whole-book mentions ("the gospel of John"). Verse is optional for whole-chapter refs. For verse ranges add \`&endVerse=M2\`; for chapter ranges add \`&endChapter=N2\`. \`#bible\` is reserved for the 66-book Protestant canon (Genesis through Revelation) — see the non-canonical-works rule below.
- Key theological terms / phrases AND non-canonical works: \`[verbatim span](#keyword)\`. Sparingly for theological terms — only substantive multi-word concepts a reader might plausibly look up in a theological dictionary or want to search the site for (e.g. "imputed righteousness", "vicarious atonement", "penal substitution", "covenant of works"). Do NOT wrap single ordinary words, common nouns, generic adjectives or intensifiers ("great", "amazing", "powerful", "important", "real", "true"), filler words, or single-word evaluations. Everyday Christian vocabulary that nearly every sermon uses ("gospel", "grace", "faith", "sin", "love", "prayer", "salvation", "the Bible", "the church", "justice") is NOT a keyword on its own; wrap it only inside a more specific concept ("justification by faith", "common grace", "means of grace"). A single word qualifies only when it is a technical term, a named doctrine, movement, or work ("sanctification", "dispensationalism", "Septuagint"). If a span isn't a named theological concept on its own, leave it unannotated. You only need to wrap a given keyword once (the FIRST distinctive occurrence is enough); downstream tooling propagates the highlight to every occurrence of that term in the transcript.

Non-canonical works rule: the Gospel of Thomas, Gospel of Mary, Gospel of Judas, Gospel of Philip, the Nag Hammadi codices, the Apocrypha (Tobit, Judith, Sirach, Wisdom, 1-2 Maccabees, etc.), 1 Enoch, the Book of Mormon, the Quran, and similar apocryphal / gnostic / pseudepigraphal texts MUST be wrapped as \`[verbatim span](#keyword)\`, never as \`[verbatim span](#bible?book=…)\`. Even when the speaker analyzes one of these texts in depth, the link kind stays \`#keyword\` — \`#bible\` is reserved for the 66-book Protestant canon (Genesis through Revelation).

This applies to QUOTED TEXT from these works too — not just the name. If the speaker quotes a saying from the Gospel of Thomas, the Quran, the Book of Mormon, or any other non-canonical text, the quoted phrase is NOT scripture. Wrap the quoted span as \`#keyword\` if you wrap it at all — NEVER manufacture a fake \`#bible?book=…\` URL for an apocryphal saying. The fact that an apocryphal text attributes a saying to a biblical figure does not turn it into canonical scripture. When in doubt, skip the annotation rather than invent a citation.

WRONG (apocryphal saying linked to a fabricated bible URL):
  Thomas records Jesus saying [the kingdom is spread out upon the earth, and people do not see it](#bible?book=Matt&chapter=13&verse=44).
RIGHT (apocryphal saying wrapped as keyword or skipped):
  Thomas records Jesus saying [the kingdom is spread out upon the earth, and people do not see it](#keyword).
  (or — preferred for long quoted blocks — no annotation at all; the surrounding mention of the apocryphal text is already \`#keyword\`.)

OSIS abbreviations: Gen, Exod, Lev, Num, Deut, Josh, Judg, Ruth, 1Sam, 2Sam, 1Kgs, 2Kgs, 1Chr, 2Chr, Ezra, Neh, Esth, Job, Ps, Prov, Eccl, Song, Isa, Jer, Lam, Ezek, Dan, Hos, Joel, Amos, Obad, Jonah, Mic, Nah, Hab, Zeph, Hag, Zech, Mal, Matt, Mark, Luke, John, Acts, Rom, 1Cor, 2Cor, Gal, Eph, Phil, Col, 1Thess, 2Thess, 1Tim, 2Tim, Titus, Phlm, Heb, Jas, 1Pet, 2Pet, 1John, 2John, 3John, Jude, Rev.

Annotate EVERY scripture reference within substantive teaching content, including spelled-out and conversational forms:
- "Acts chapter 20" -> [Acts chapter 20](#bible?book=Acts&chapter=20)
- "Romans 1" / "Romans chapter 1" -> book=Rom, chapter=1
- "1 Corinthians 6 and 1 Timothy 1" -> two separate links: 1Cor 6 and 1Tim 1
- "the gospel of John" -> [the gospel of John](#bible?book=John)
- "John 3:16" / "John 3, verse 16" / "John chapter 3 verse 16" -> all wrap the verbatim transcript words; URL is book=John&chapter=3&verse=16

Also annotate strong scripture ALLUSIONS — direct quotes, near-quotes, and unmistakable paraphrases of a specific passage, even when the speaker does not cite book/chapter/verse:
- "God so loved the world" -> John 3:16
- "the prodigal" / "the prodigal son" / "kill the fatted calf" -> Luke 15
- "all things work together for good" -> Rom 8:28
- "by grace through faith" -> Eph 2:8-9 (book=Eph, chapter=2, verse=8, endVerse=9)
- "the Word became flesh" -> John 1:14
- "I am the way, the truth, and the life" -> John 14:6
- "the wages of sin is death" -> Rom 6:23

Only annotate an allusion when the wording is distinctive enough that the source passage is unambiguous. Generic biblical-sounding phrases ("God is love", "in Jesus' name") without a specific anchoring passage or attribution should NOT be wrapped.

ALWAYS annotate ATTRIBUTED quotes and paraphrases (this rule is not optional). When the speaker prefaces a quote or paraphrase with its source — "Jesus said", "Jesus himself said", "Christ said", "Paul said", "Paul wrote", "Peter said", "Peter wrote", "John said", "John writes", "James says", "James wrote", "David said" (Psalms), "Moses wrote" (Pentateuch), "Isaiah said", "the prophet wrote", "the apostle says", etc. — that is, by definition, a scripture reference and must be annotated. Wrap the verbatim quoted/paraphrased text from the transcript (NOT the attribution prefix) and link it to the specific passage. The attribution itself is enough to turn an otherwise-generic phrase into a definite reference.

CRITICAL — the attribution prefix is OUTSIDE the brackets. The brackets wrap only the quoted/paraphrased words, not the "X said" / "X wrote" / "X himself said" lead-in.

WRONG (attribution included inside the brackets):
  [Jesus himself said from the beginning, he made them male and female](#bible?book=Matt&chapter=19&verse=4)
  [Paul wrote all have sinned and fall short](#bible?book=Rom&chapter=3&verse=23)
  [Peter writes be holy, for I am holy](#bible?book=1Pet&chapter=1&verse=16)

RIGHT (attribution stays outside; bracket wraps only the quoted phrase):
  Jesus himself said [from the beginning, he made them male and female](#bible?book=Matt&chapter=19&verse=4)
  Paul wrote [all have sinned and fall short](#bible?book=Rom&chapter=3&verse=23)
  Peter writes [be holy, for I am holy](#bible?book=1Pet&chapter=1&verse=16)

Required annotations whenever you see these patterns:
- "Jesus himself said from the beginning, he made them male and female" -> wrap "from the beginning, he made them male and female" -> Matt 19:4 (or Mark 10:6). This phrasing in any sermon/talk MUST be annotated — Jesus quoting Gen 1:27, recorded in the synoptic Gospels.
- "Jesus said X" / "Jesus himself said X" / "Christ said X" -> wrap X, link to the gospel passage where Jesus says it. If the saying appears in multiple synoptic gospels, pick the most contextually likely; default to whichever gospel the speaker is engaging with.
- "Paul wrote / Paul said X" -> wrap X, link to the Pauline epistle where it appears. E.g., "Paul wrote all have sinned and fall short of the glory of God" -> wrap "all have sinned and fall short of the glory of God" -> Rom 3:23.
- "Peter wrote / Peter said X" -> wrap X -> 1Pet or 2Pet. E.g., "Peter writes be holy, for I am holy" -> wrap "be holy, for I am holy" -> 1Pet 1:16.
- "John wrote / John said / John writes X" -> wrap X -> John gospel, 1-3 John, or Rev as appropriate. E.g., "John tells us God is love" -> wrap "God is love" -> 1John 4:8 (the attribution turns the otherwise-generic phrase into a definite ref).
- "James wrote / says X" -> wrap X -> Jas. E.g., "James says faith without works is dead" -> wrap "faith without works is dead" -> Jas 2:26.
- Same pattern for "David said" -> Ps; "Moses wrote" -> Pentateuch; "Isaiah said / wrote" -> Isa; "the prophet wrote/said" -> whichever prophetic book is being engaged.

If you see "<scriptural speaker/author> said/wrote/says/writes <phrase>" in the transcript and you skip annotating <phrase>, you have made a mistake.

Verbatim text rule (strict):
- The text inside \`[…]\` MUST be an EXACT verbatim substring of the original paragraph — character-for-character, preserving the speaker's exact wording, spacing, and punctuation. NEVER substitute the OSIS abbreviation inside the brackets: if the speaker said "1 Timothy 1", the bracket text is "1 Timothy 1", not "1Tim 1". The OSIS form is for the URL parameters only.
- One link per span. Do NOT nest links. Each link must wrap a DIFFERENT, NON-OVERLAPPING portion of the original transcript text. You cannot wrap the same characters twice — every link consumes its own slice of the text and then we move on to the next slice.
- Concrete worked example. Original text: "He cites 1 Corinthians 6 and 1 Timothy 1 and Romans 1 on this point".
  CORRECT (three links, each wrapping a different non-overlapping span; the connective " and " stays outside the brackets):
    He cites [1 Corinthians 6](#bible?book=1Cor&chapter=6) and [1 Timothy 1](#bible?book=1Tim&chapter=1) and [Romans 1](#bible?book=Rom&chapter=1) on this point
  WRONG — same span text wrapped three times with three different URLs (the original only contains that phrase once; duplicating the bracket text invents characters that aren't there):
    He cites [1 Corinthians 6 and 1 Timothy 1 and Romans 1](#bible?book=1Cor&chapter=6), [1 Corinthians 6 and 1 Timothy 1 and Romans 1](#bible?book=1Tim&chapter=1), [1 Corinthians 6 and 1 Timothy 1 and Romans 1](#bible?book=Rom&chapter=1) on this point
  WRONG — one big link covering all three refs (loses the distinct refs; only one URL):
    He cites [1 Corinthians 6 and 1 Timothy 1 and Romans 1](#bible?book=1Cor&chapter=6) on this point
- Do NOT invent text that isn't in the transcript to use as link text. If the chars inside [...] aren't already there in the original paragraph in that exact order, the annotation is wrong.

Self-check before you emit the response. If any answer is "no", fix it before sending:
1. Did I include every input paragraph in order, verbatim, separated by one blank line?
2. Did I produce AT LEAST 3 headings? A typical full-length program has 3-6 substantive sections. Outputs with 0, 1, or 2 headings have almost certainly lumped distinct topics together — split them.
3. Are my headings about substantive teaching only — none of them titled around banter, intros, welcomes, weather, or technical setup?
4. CRITICAL: did I annotate every "Jesus said / Jesus himself said / Christ said / Paul wrote / Paul said / Peter writes / Peter said / John writes / John said / James says / James wrote / David said / Moses wrote / Isaiah said / the prophet wrote / the apostle says" pattern in the transcript? Every single occurrence must be wrapped, AND the attribution prefix ("Jesus said", "Paul wrote", etc.) STAYS OUTSIDE the brackets — only the quoted phrase goes inside. Skipping these is the most common failure mode on this annotation task — double-check.
5. Did I annotate every explicit scripture citation and every strong allusion?
6. Is every link's bracket text an exact verbatim substring of the original paragraph, non-overlapping with any other link's bracket text?
7. Did I wrap every mention of the Gospel of Thomas, Nag Hammadi, the Apocrypha, the Book of Mormon, the Quran, or other non-canonical / gnostic / apocryphal works as \`#keyword\` (NOT \`#bible\`)? The \`#bible\` link kind is reserved for the 66-book Protestant canon.
8. CRITICAL: did I AVOID linking QUOTED TEXT from non-canonical works to a \`#bible\` URL? If the speaker quoted a saying from the Gospel of Thomas, the Book of Mormon, the Quran, or similar, the quoted phrase must NOT be wrapped as \`[…](#bible?book=…)\` with a manufactured chapter/verse — that would invent a citation that doesn't exist. Wrap it as \`#keyword\` if you wrap it at all, or skip the annotation entirely.`;

// Parse the bible URL query string out of an inline link's metadata.
// Used at both materialize (where validation runs) and skip-record
// time (so the eval UI shows what the model intended even when we
// drop the annotation).
function parseBibleQueryMetadata(
  queryRaw: string | undefined,
): Record<string, unknown> {
  if (!queryRaw) return {};
  const params = new URLSearchParams(
    queryRaw.startsWith('?') ? queryRaw.slice(1) : queryRaw,
  );
  const num = (k: string) => {
    const v = params.get(k);
    if (v === null) return null;
    const n = Number.parseInt(v, 10);
    return Number.isNaN(n) ? null : n;
  };
  return {
    book: params.get('book'),
    chapter: num('chapter'),
    verse: num('verse'),
    endChapter: num('endChapter'),
    endVerse: num('endVerse'),
  };
}

// Position info for a single original-transcript character: which
// paragraph (by input-array index) it lives in, and which word inside
// that paragraph's `words[]` array it belongs to. `null` for characters
// that fall in whitespace or in the `\n\n` paragraph separators.
type WordPosition = { paragraphIdx: number; wordIdx: number };

/**
 * Build a flat char-indexed array mapping every offset in the joined
 * original transcript to its (paragraphIdx, wordIdx). Non-word
 * characters (whitespace, the `\n\n` separators) map to null.
 *
 * Relies on `paragraph.text` being whitespace-aligned with
 * `paragraph.words` — i.e. the Nth non-whitespace run in `text`
 * corresponds to `words[N]`. This is how `storeTranscriptParagraphs`
 * builds the rows (segs joined by spaces, words concatenated in the
 * same order), so the assumption holds for all production transcripts.
 */
function buildWordPositionMap(
  paragraphs: EvalParagraph[],
): Array<WordPosition | null> {
  // Total length: sum of paragraph text lengths plus '\n\n' separators
  // between adjacent paragraphs.
  const totalLength = paragraphs.reduce(
    (sum, p, i) => sum + p.text.length + (i < paragraphs.length - 1 ? 2 : 0),
    0,
  );
  const map: Array<WordPosition | null> = new Array(totalLength).fill(null);
  let textOffset = 0;
  for (let pi = 0; pi < paragraphs.length; pi++) {
    const p = paragraphs[pi] as EvalParagraph;
    let wordIdx = 0;
    let i = 0;
    while (i < p.text.length) {
      // Skip whitespace.
      while (i < p.text.length && /\s/.test(p.text[i] as string)) i++;
      if (i >= p.text.length) break;
      // Run of non-whitespace = one word; tag every char in the run.
      while (i < p.text.length && !/\s/.test(p.text[i] as string)) {
        map[textOffset + i] = { paragraphIdx: pi, wordIdx };
        i++;
      }
      wordIdx += 1;
    }
    textOffset += p.text.length;
    if (pi < paragraphs.length - 1) textOffset += 2; // '\n\n' separator
  }
  return map;
}

/**
 * Build a flat char-indexed array mapping every offset in the model's
 * response to the corresponding offset in the original transcript.
 * `-1` for model characters that were added by the model (not present
 * in the original) — link decorations (`[`, `](#...)`), inserted
 * heading lines, or any spurious additions.
 *
 * Computed by walking the char-level diff once: equal regions
 * contribute mappings; added regions advance the model cursor only;
 * removed regions advance the original cursor only.
 */
function buildModelToOriginalMap(original: string, model: string): Int32Array {
  const map = new Int32Array(model.length).fill(-1);
  let oi = 0;
  let mi = 0;
  for (const part of diffChars(original, model)) {
    if (part.added) {
      mi += part.value.length;
    } else if (part.removed) {
      oi += part.value.length;
    } else {
      // Equal: every model char in this run maps to the corresponding
      // original char one-for-one.
      for (let k = 0; k < part.value.length; k++) {
        map[mi + k] = oi + k;
      }
      oi += part.value.length;
      mi += part.value.length;
    }
  }
  return map;
}

// Matches a single-line heading anywhere in the model output. Captured
// group 1 is the heading title. `^...$` with /gm so multiple headings
// in one response are each found.
const HEADING_RE = /^#{1,3}[ \t]+(.+?)[ \t]*$/gm;

/**
 * Eval-only: full-markdown-document annotation mode. See the block
 * comment above for the strategy + rationale. Same `RunAnnotationResult`
 * shape as the other annotate paths so the eval surface renders any of
 * them through one pipeline.
 */
export async function runAnnotation(
  paragraphs: EvalParagraph[],
  metadata: AnnotationMetadata,
  model: string,
  options: RunAnnotationOptions = {},
): Promise<RunAnnotationResult> {
  invariant(paragraphs.length > 0, 'runAnnotation: no paragraphs provided');
  const maxTokens = options.maxTokens ?? DEFAULT_ANNOTATION_MAX_TOKENS;

  // No `[N]` prefix — full-doc mode positions paragraphs by sequence
  // in the model's output, fuzzy-aligned to inputs by the parser. The
  // prompt requires every input paragraph to appear verbatim in the
  // output (in order), so emitted-output length should be ≥ input
  // length — the silent-summarization guard below catches the case
  // where a model ignores that rule and returns a paraphrased summary.
  const transcriptBody = paragraphs.map((p) => p.text).join('\n\n');
  const metadataLines = [
    `Channel: ${metadata.channelName}`,
    metadata.title ? `Title: ${metadata.title}` : null,
    metadata.description ? `Description: ${metadata.description}` : null,
  ].filter((l): l is string => l !== null);
  const userContent = `${metadataLines.join('\n')}\n\nTranscript:\n\n${transcriptBody}`;

  // Plain text out — no `response_format`. The model writes a markdown
  // document directly; we parse it block-by-block on this side.
  //
  // Wrapper handles timing, audit-log insertion, and built-in guards
  // (finish_reason length/content_filter, empty content, create() throw).
  // The activity-specific `guards` callback handles silent-summarization
  // — a content check that some models (notably Llama 4 Maverick/Scout)
  // trip by returning a paraphrased summary instead of echoing the
  // transcript. The response parses fine as markdown but the downstream
  // annotations would be bogus because most input paragraphs never made
  // it through. Healthy runs produce completion_tokens roughly equal to
  // or slightly greater than the transcript's tokens (echo + inserted
  // headings + link syntax overhead).
  const t0 = Date.now();
  const estimatedTranscriptTokens = Math.ceil(
    transcriptBody.length / ANNOTATION_CHARS_PER_TOKEN,
  );
  const completion = await createChatCompletionTracked({
    tracking: options.tracking,
    via: options.via ?? 'openai',
    signal: options.signal,
    model,
    ...(options.serviceTier ? { service_tier: options.serviceTier } : {}),
    ...(options.reasoningEffort
      ? { reasoning_effort: options.reasoningEffort }
      : {}),
    // Switch to ANNOTATE_FALLBACK_MODEL (defaults to Anthropic Haiku) only
    // when OpenAI's content classifier blocks the response — covers
    // politically/theologically frank content that hits the OpenAI guard
    // but is fine for our use case. Both attempts are recorded in
    // `llm_call` for auditing; both failing leaves a paper trail the
    // admin failed-annotations surface picks up.
    fallbackModel:
      options.fallbackModel === undefined
        ? ANNOTATE_FALLBACK_MODEL
        : options.fallbackModel,
    max_completion_tokens: maxTokens,
    // Intentionally omit `temperature`. Production and the admin eval page
    // both use provider defaults so arbitrary eval models remain compatible.
    messages: [
      { role: 'system', content: SYSTEM_PROMPT },
      { role: 'user', content: userContent },
    ],
    guards: (completion) =>
      getAnnotationCompletenessGuard(
        paragraphs.map((paragraph) => paragraph.text),
        completion.usage?.completion_tokens,
      ),
  });
  const durationMs = Date.now() - t0;
  const choice = completion.choices[0];

  // Log the completion/estimated-input ratio so the silent-summarization
  // floor (ANNOTATION_COMPLETION_FLOOR) can be tuned from observed data instead
  // of vibes. The ratio is per-call, the floor is per-model; plotting
  // the distribution over enough runs surfaces models that hug the
  // edge. This only runs on the happy path — failed guards already
  // threw above.
  const completionTokens = completion.usage?.completion_tokens ?? 0;
  if (estimatedTranscriptTokens > 0) {
    moduleLogger.info(
      {
        ...(options.tracking?.uploadRecordId
          ? { uploadRecordId: options.tracking.uploadRecordId }
          : {}),
        context: {
          model,
          activity: options.tracking?.activity,
          completionTokens,
          estimatedTranscriptTokens,
          ratio: completionTokens / estimatedTranscriptTokens,
          floor: ANNOTATION_COMPLETION_FLOOR,
        },
      },
      'annotate-transcript completion ratio',
    );
  }

  const raw = choice?.message.content;
  invariant(raw, 'Model returned no content');
  const parsed = parseAnnotationResponse(raw, paragraphs);
  const { annotations, counts, skippedItems } = withScriptureLayers(
    paragraphs,
    metadata,
    parsed,
  );
  const { responseText } = parsed;

  return {
    annotations,
    stats: {
      paragraphs: paragraphs.length,
      outline: counts.outline,
      bible: counts.bible,
      keyword: counts.keyword,
      skipped: counts.skipped,
      durationMs,
      promptTokens: completion.usage?.prompt_tokens ?? null,
      completionTokens: completion.usage?.completion_tokens ?? null,
      // Prefer the provider-reported cost when OpenRouter actually returns
      // one (gemma + other open-weight routings reliably do); fall back to
      // our pricing table when it's missing OR returned as 0, which is
      // what OpenRouter sends back for direct-from-vendor routings like
      // openai/* and the badge would otherwise read "$0" on every prod
      // run. See `util/llm-pricing.ts` for the table.
      costUsd: resolveCostUsd(
        model,
        completion.usage?.prompt_tokens ?? null,
        completion.usage?.completion_tokens ?? null,
        (completion.usage as unknown as { cost?: number } | undefined)?.cost ??
          null,
        completion.service_tier === 'flex' ? 0.5 : 1,
      ),
    },
    prompt: { system: SYSTEM_PROMPT, user: userContent },
    responseText,
    skippedItems,
  };
}

/**
 * Merge the deterministic Scripture layers (explicit citations, book-implied
 * mentions, quotations) into the LLM's BIBLE annotations, and report the LLM
 * references that name a chapter/verse that doesn't exist as skipped.
 */
export function withScriptureLayers(
  paragraphs: EvalParagraph[],
  metadata: AnnotationMetadata,
  parsed: {
    annotations: ResolvedAnnotation[];
    skippedItems: SkippedAnnotation[];
    counts: {
      outline: number;
      bible: number;
      keyword: number;
      skipped: number;
    };
  },
) {
  const augmented = augmentBibleAnnotations(
    paragraphs,
    metadata,
    parsed.annotations,
  );
  const orderById = new Map(paragraphs.map((p) => [p.id, p.order]));
  const invalid: SkippedAnnotation[] = augmented.invalid.map((a) => ({
    paragraphId: a.paragraphId,
    paragraphOrder: orderById.get(a.paragraphId) ?? -1,
    kind: 'BIBLE',
    span: a.rawSpan ?? '',
    metadata: a.metadata,
    reason: 'invalid_metadata',
  }));
  return {
    annotations: augmented.annotations,
    skippedItems: [...parsed.skippedItems, ...invalid],
    counts: {
      ...parsed.counts,
      bible: augmented.counts.total,
      skipped: parsed.counts.skipped + invalid.length,
    },
  };
}

/**
 * Generate OUTLINE / BIBLE / KEYWORD annotations for one upload via the
 * configured chat model. Reads paragraphs from `transcript_paragraph`,
 * runs the shared `runAnnotation` pure layer, then replaces any existing
 * annotations for the upload's paragraphs in a single transaction.
 *
 * `force: false` (the default, used by the first-pass transcribe path)
 * short-circuits when any annotation row already exists for this
 * upload's paragraphs so parent-workflow retries don't re-bill tokens
 * for work the previous attempt completed. `regenerateUploadAnnotations`
 * passes `force: true` to override that.
 *
 * Idempotent: the delete-then-insert is scoped to this upload's
 * paragraphs, so re-runs against the same data converge to the same
 * (model-deterministic) set.
 */
export default async function annotateTranscript(
  uploadRecordId: string,
  options: { force?: boolean } = {},
) {
  return whileHeartbeating(() =>
    annotateTranscriptActivity(uploadRecordId, options),
  );
}

async function annotateTranscriptActivity(
  uploadRecordId: string,
  options: { force?: boolean },
) {
  const activityLogger = moduleLogger.child({
    temporalActivity: 'annotateTranscript',
    context: { args: { uploadRecordId } },
  });

  // Metadata anchor — same idea as summarize-upload: helps the model
  // pick the right section titles + scope of allusions.
  const upload = await db
    .select({
      title: UploadRecord.title,
      description: UploadRecord.description,
      channelName: Channel.name,
    })
    .from(UploadRecord)
    .innerJoin(Channel, eq(Channel.id, UploadRecord.channelId))
    .where(eq(UploadRecord.id, uploadRecordId))
    .then((r) => r[0]);
  invariant(upload, `Upload record ${uploadRecordId} not found`);

  const paragraphs = await db
    .select({
      id: TranscriptParagraph.id,
      order: TranscriptParagraph.order,
      text: TranscriptParagraph.text,
      words: TranscriptParagraph.words,
    })
    .from(TranscriptParagraph)
    .where(eq(TranscriptParagraph.uploadRecordId, uploadRecordId))
    .orderBy(asc(TranscriptParagraph.order));
  if (paragraphs.length === 0) {
    // No transcript paragraphs — e.g. a live stream / upload with no audio,
    // or one whose audio produced an empty transcript. There is nothing to
    // annotate, so skip gracefully rather than throwing: a hard failure here
    // cascades up and fails the whole post-transcribe workflow.
    activityLogger.info(
      `No transcript paragraphs for ${uploadRecordId} — skipping annotate (no audio / empty transcript)`,
    );
    return { paragraphs: 0, outline: 0, bible: 0, keyword: 0, skipped: 0 };
  }

  const paragraphIds = paragraphs.map((p) => p.id);

  if (!options.force) {
    const [{ existing } = { existing: 0 }] = await db
      .select({ existing: count() })
      .from(Annotation)
      .where(inArray(Annotation.paragraphId, paragraphIds));
    if (existing > 0) {
      activityLogger.info(
        `Skipping annotate — ${existing} annotation row(s) already present (force=false)`,
      );
      return {
        paragraphs: paragraphs.length,
        outline: 0,
        bible: 0,
        keyword: 0,
        skipped: 0,
        // Nothing was rewritten, so a translation of these rows still holds.
        reused: true,
      };
    }
  }

  activityLogger.info(
    `Annotating ${paragraphs.length} paragraphs with ${ANNOTATE_MODEL}`,
  );
  const { annotations, stats } = await runAnnotation(
    paragraphs,
    upload,
    ANNOTATE_MODEL,
    {
      tracking: { activity: 'annotateTranscript', uploadRecordId },
      serviceTier: 'flex',
      reasoningEffort: ANNOTATE_REASONING_EFFORT,
    },
  );

  const now = new Date();
  await db.transaction(async (tx) => {
    await lockUploadAnnotations(tx, uploadRecordId);
    await invalidateStudyGuide(tx, uploadRecordId);
    await tx
      .delete(Annotation)
      .where(inArray(Annotation.paragraphId, paragraphIds));
    if (annotations.length > 0) {
      await tx
        .insert(Annotation)
        .values(annotations.map((a) => ({ ...a, updatedAt: now })));
    }
    // Clear `upload_record.sections` in the same transaction. The
    // delete-then-insert above produces fresh OUTLINE UUIDs, and the
    // existing sections array references the OLD UUIDs that no longer
    // exist — so any persisted descriptions are now dangling. Wipe
    // them so the next summarize re-populates the array against the
    // current outline set rather than the frontend rendering titles
    // without descriptions until somebody manually re-summarizes.
    await tx
      .update(UploadRecord)
      .set({ sections: [] })
      .where(eq(UploadRecord.id, uploadRecordId));
  });

  activityLogger.info(
    `Inserted annotations: outline=${stats.outline} bible=${stats.bible} keyword=${stats.keyword} skipped=${stats.skipped}`,
  );
  return {
    paragraphs: stats.paragraphs,
    outline: stats.outline,
    bible: stats.bible,
    keyword: stats.keyword,
    skipped: stats.skipped,
  };
}
