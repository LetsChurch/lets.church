# Study guides

The media page's Download menu offers **Study guide (PDF)** for any upload of
at least 10 minutes (`STUDY_GUIDE_MIN_SECONDS`; a shorter talk can't fill the
page) whose transcript pipeline has finished (it has a summary, which runs after the
outline and Scripture annotations and is skipped for empty transcripts). It
follows the upload's downloads setting, like the transcript downloads: with
downloads off, the menu item is hidden, `studyGuide.request` refuses, and the
PDF route returns 404. It's a two-page US Letter
handout: the front follows along with the recording (big idea, key passage,
fill-in-the-blank outline with timestamps, notes), the back is for afterwards
(discussion questions, a family box, memory verse, key terms, an optional
timeline, quotes with QR codes to their moments, a prayer prompt, and the
passages it cites or echoes).

## How it's made

1. **Generated once, on first request.** `studyGuide.request`
   (`packages/web/src/trpc/procedures/study-guide.ts`) returns the guide if it
   exists, joins a running generation, or starts `generateStudyGuideWorkflow`
   (one workflow per upload, `generateStudyGuide:<uploadId>`). The client polls
   `studyGuide.status` and downloads when it's ready
   (`use-study-guide-download.ts`).
2. **One LLM call.** `generateStudyGuide`
   (`packages/temporal/src/activities/background/generate-study-guide.ts`) sends
   the transcript, the outline sections and the recording's cited passages to
   `SUMMARY_MODEL` (medium reasoning, not Flex, since a viewer is waiting), with
   the summary fallback model for content-filter refusals. It then resolves
   references against the versification, prints passages from the BSB
   (`util/scripture/verse-text.ts`), maps paragraphs to timestamps, drops quotes
   that aren't the speaker's words, and caps every list to what the page
   holds.
3. **Stored, then rendered per download.** The result is validated against
   `StudyGuideContentSchema` (`packages/temporal/src/util/study-guide.ts`) and
   stored in `study_guide`. `/media/$mediaId/study-guide.pdf` renders it with
   react-pdf on each request (`packages/web/src/study-guide/`), so layout
   changes apply without regenerating.

The passages list comes from the stored BIBLE annotations (see
[scripture-references.md](scripture-references.md)); the model only flags ones
that are wrong where they occur (a quote matched to the wrong book) and adds
uncited echoes, listed separately.

## From AI assistants (MCP)

The MCP server (`packages/web/src/mcp/`) exposes guides through two tools.
`request_study_guide` calls `studyGuide.request`, with the same eligibility
rules and limits as the media page. `get_study_guide` returns the PDF link and
the guide's text (`studyGuide.content`); while a guide is being written it
holds the call for up to 25 seconds, because agents can't pace their own
polling. It never starts a generation, so a failed one is reported rather than
retried in a loop.

## Regenerating

Bump `STUDY_GUIDE_VERSION` when the prompt or content shape changes: older
guides are rebuilt the next time someone asks for them. A guide is also
deleted whenever what it was built from changes: a replaced transcript
(`storeTranscriptParagraphs`), re-annotation (`annotateTranscript`), or a
Scripture backfill that changes the upload's references
(`backfillScriptureRefsForUpload`). A corpus-wide backfill therefore discards
the guides it touches, and each costs a new LLM call on its next request. A
generation that overlaps one of these writes is discarded rather than saved
(it compares the summary timestamp and the annotations before and after,
under the annotation lock). Nothing regenerates in bulk.

## Abuse limits

Anyone who can view an upload can trigger its first generation, so starting
one is charged to the shared AI quota (`enforceAiRateLimit`, kind
`study-guide`, two credits like any chat completion; see docs/security.md §6),
then to a site-wide cap of 300 per day. MCP sessions, whose per-network quota
is higher, can together start at most 100 of those. Cached guides, running generations and
status polls cost nothing. Each PDF download renders the document, so
downloads have their own per-IP bucket (30, then one every 6 seconds).

## Rendering notes

- Fonts (Newsreader, Hanken Grotesk) are inlined into the server bundle as
  data URLs (`?inline` imports). Each has a Latin Extended fallback family for
  words like "dōrean".
- `@react-pdf/renderer` is a server external, and `pdfkit*` is fully traced in
  `vite.config.ts`: pdfkit loads its standard fonts through a dynamic package
  subpath that neither bundling nor file tracing follows. Check a production
  build (`NODE_ENV=production`, boot `.output/server/index.mjs`, fetch a PDF)
  after upgrading either.
- The footer sits in its own band at the bottom of each page, and back-page
  sections are kept whole, so content that runs long moves to another page
  rather than under the footer or away from its heading.
- How much text the model writes varies, so a guide that renders past two
  pages is rendered again with less on the back (`fitStep` in
  `document.tsx`): Pray moves to the shorter column, then, one at a time,
  the timeline goes, the memory verse is cut to its first verse, key terms
  to four, the family box goes, and quotes to one. Page numbers come from the
  renderer, so a guide that still doesn't fit numbers its pages correctly.
