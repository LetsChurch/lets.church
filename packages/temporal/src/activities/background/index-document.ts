import {
  Annotation,
  Channel,
  db,
  Organization,
  OrganizationAddress,
  OrganizationOrganizationAssociation,
  OrganizationTagInstance,
  Speaker,
  SpeakerAttribution,
  SpeakerParagraphLabel,
  TranscriptParagraph,
  TranscriptParagraphTranslation,
  UploadTranslation,
  UploadRecord,
} from '@letschurch/db';
import {
  CHANNEL_INDEX,
  client,
  escapeDocument,
  joinOriginals,
  MEDIA_INDEX,
  ORGANIZATION_INDEX,
  originalsField,
  splitOriginals,
  SPEAKER_VECTOR_INDEX,
} from '@letschurch/opensearch';
import { encodeKnnFloatVector } from '@letschurch/util/server/knn-vector';
import { closeUp } from '@letschurch/util/word-spacing';
import { and, asc, eq, inArray, isNull } from 'drizzle-orm';
import { groupBy, invariant } from 'es-toolkit';

import {
  bibleBookFromMetadata,
  bibleRefsFromMetadata,
} from '../../util/bible-refs';
import { withHeartbeat } from '../../util/heartbeat';
import { EMBED_DIMS } from '../../util/llm';
import logger from '../../util/logger';
import { SPEAKER_EMBED_DIMS } from '../../util/speaker-embedding';
import { effectiveLanguage } from '../../util/upload-language';
import {
  metadataSourceHash,
  TRANSLATION_LANGUAGE,
} from '../../util/upload-metadata-hash';
import { buildWindows, embedWindowsCached } from '../../util/windows';
import { storedProbeHasAudio } from '../../util/zod';

/**
 * The summary vectors for a media document. Null skips the upload: it hasn't
 * been through the LLM post-processing pipeline yet (legacy data, or a partial
 * re-process). A video with no audio track never gets a transcript or a
 * summary, so it's indexed without them: found by its title and description,
 * never by the summary kNN.
 */
export function mediaSummaryFields(row: {
  summaryEmbedding: ArrayLike<number> | null;
  searchSummaryEmbedding: ArrayLike<number> | null;
  probe: unknown;
}): { summaryEmbedding?: string; searchSummaryEmbedding?: string } | null {
  const { summaryEmbedding, searchSummaryEmbedding } = row;
  if (summaryEmbedding !== null && searchSummaryEmbedding !== null) {
    return {
      summaryEmbedding: encodeKnnFloatVector(summaryEmbedding, EMBED_DIMS),
      searchSummaryEmbedding: encodeKnnFloatVector(
        searchSummaryEmbedding,
        EMBED_DIMS,
      ),
    };
  }
  return storedProbeHasAudio(row.probe) === false ? {} : null;
}

const moduleLogger = logger.child({
  module: 'temporal/activities/background/index-document',
});

export type DocumentKind = 'organization' | 'channel' | 'media';

async function getDocument(
  kind: DocumentKind,
  documentId: string,
  log: typeof logger,
) {
  switch (kind) {
    case 'organization': {
      log.info('Fetching metadata');
      const rec = await db
        .select({
          name: Organization.name,
          description: Organization.description,
          type: Organization.type,
        })
        .from(Organization)
        .where(eq(Organization.id, documentId))
        .then((r) => r[0]);

      invariant(rec, `Organization ${documentId} not found`);

      const addresses = await db
        .select()
        .from(OrganizationAddress)
        .where(
          and(
            eq(OrganizationAddress.organizationId, documentId),
            eq(OrganizationAddress.type, 'MEETING'),
          ),
        );

      const tags = await db
        .select({ tagSlug: OrganizationTagInstance.tagSlug })
        .from(OrganizationTagInstance)
        .where(eq(OrganizationTagInstance.organizationId, documentId));

      const upstreamOrganizationAssociations = await db
        .select({
          upstreamOrganizationId:
            OrganizationOrganizationAssociation.upstreamOrganizationId,
        })
        .from(OrganizationOrganizationAssociation)
        .where(
          and(
            eq(
              OrganizationOrganizationAssociation.downstreamOrganizationId,
              documentId,
            ),
            eq(OrganizationOrganizationAssociation.upstreamApproved, true),
            eq(OrganizationOrganizationAssociation.downstreamApproved, true),
          ),
        );

      const downstreamOrganizationAssociations = await db
        .select({
          downstreamOrganizationId:
            OrganizationOrganizationAssociation.downstreamOrganizationId,
        })
        .from(OrganizationOrganizationAssociation)
        .where(
          and(
            eq(
              OrganizationOrganizationAssociation.upstreamOrganizationId,
              documentId,
            ),
            eq(OrganizationOrganizationAssociation.upstreamApproved, true),
            eq(OrganizationOrganizationAssociation.downstreamApproved, true),
          ),
        );

      const loc = addresses[0];

      return {
        index: ORGANIZATION_INDEX,
        id: documentId,
        document: {
          name: rec.name,
          description: rec.description,
          type: rec.type,
          tags: tags.map((tag) => tag.tagSlug),
          ...(loc?.latitude && loc?.longitude
            ? { meetingLocation: { lat: loc.latitude, lon: loc.longitude } }
            : {}),
          upstreamOrganizationAssociations:
            upstreamOrganizationAssociations.map(
              (assoc) => assoc.upstreamOrganizationId,
            ),
          downstreamOrganizationAssociations:
            downstreamOrganizationAssociations.map(
              (assoc) => assoc.downstreamOrganizationId,
            ),
        },
      };
    }
    case 'channel':
      log.info('Fetching metadata');
      return {
        index: CHANNEL_INDEX,
        id: documentId,
        document: await db
          .select({ name: Channel.name, visibility: Channel.visibility })
          .from(Channel)
          .where(eq(Channel.id, documentId))
          .then((r) => {
            invariant(r[0], `Channel ${documentId} not found`);
            return r[0];
          }),
      };
    case 'media': {
      log.info('Fetching upload + channel + paragraphs');
      const upRecRow = await db
        .select({
          channelId: UploadRecord.channelId,
          title: UploadRecord.title,
          description: UploadRecord.description,
          visibility: UploadRecord.visibility,
          publishedAt: UploadRecord.publishedAt,
          lengthSeconds: UploadRecord.lengthSeconds,
          transcodingFinishedAt: UploadRecord.transcodingFinishedAt,
          transcribingFinishedAt: UploadRecord.transcribingFinishedAt,
          summary: UploadRecord.summary,
          summaryEmbedding: UploadRecord.summaryEmbedding,
          searchSummaryEmbedding: UploadRecord.searchSummaryEmbedding,
          probe: UploadRecord.probe,
          transcriptLanguage: UploadRecord.transcriptLanguage,
          languageOverride: UploadRecord.languageOverride,
          deletedAt: UploadRecord.deletedAt,
        })
        .from(UploadRecord)
        .where(eq(UploadRecord.id, documentId))
        .then((r) => r[0]);

      invariant(upRecRow, `Upload record ${documentId} not found`);
      // A reindex that outlived the upload's deletion (one waiting on a
      // translation, say) must not write its doc back.
      if (upRecRow.deletedAt) {
        log.warn('Upload is deleted; skipping lc_media_v1 write');
        return null;
      }

      // The caller (`indexDocument`) treats a null return as a no-op so
      // reindex jobs over mixed populations don't error.
      const summaryFields = mediaSummaryFields(upRecRow);
      if (summaryFields === null) {
        log.warn('No summary embedding present; skipping lc_media_v1 write');
        return null;
      }

      const channelRow = await db
        .select({
          name: Channel.name,
          visibility: Channel.visibility,
          approvedAt: Channel.approvedAt,
          defaultLanguage: Channel.defaultLanguage,
        })
        .from(Channel)
        .where(eq(Channel.id, upRecRow.channelId))
        .then((r) => r[0]);

      invariant(
        channelRow,
        `Channel not found for upload record ${documentId}`,
      );

      // The language facet and filter use the editor's override, else the
      // detected language, else the channel's default.
      const language = effectiveLanguage({
        override: upRecRow.languageOverride,
        detected: upRecRow.transcriptLanguage,
        channelDefault: channelRow.defaultLanguage,
      });
      // The English title, description and summary of a non-English upload,
      // searched alongside the originals. One made from text edited since is
      // left out until it's translated again, and so is one of an upload
      // now known to be English.
      const english =
        !language || language === TRANSLATION_LANGUAGE
          ? null
          : await db
              .select({
                title: UploadTranslation.title,
                description: UploadTranslation.description,
                summary: UploadTranslation.summary,
                sourceHash: UploadTranslation.sourceHash,
              })
              .from(UploadTranslation)
              .where(
                and(
                  eq(UploadTranslation.uploadRecordId, documentId),
                  eq(UploadTranslation.language, TRANSLATION_LANGUAGE),
                ),
              )
              .then((r) =>
                r[0] && r[0].sourceHash === metadataSourceHash(upRecRow)
                  ? r[0]
                  : null,
              );

      const paragraphs = await db
        .select({
          id: TranscriptParagraph.id,
          order: TranscriptParagraph.order,
          start: TranscriptParagraph.start,
          end: TranscriptParagraph.end,
          speaker: TranscriptParagraph.speaker,
          speakerEmbedding: TranscriptParagraph.speakerEmbedding,
          text: TranscriptParagraph.text,
          embedding: TranscriptParagraph.embedding,
        })
        .from(TranscriptParagraph)
        .where(eq(TranscriptParagraph.uploadRecordId, documentId))
        .orderBy(asc(TranscriptParagraph.order));

      // English translations of a non-English transcript, searched alongside
      // the original text.
      const englishByParagraph = new Map(
        paragraphs.length === 0
          ? []
          : (
              await db
                .select({
                  paragraphId: TranscriptParagraphTranslation.paragraphId,
                  text: TranscriptParagraphTranslation.text,
                })
                .from(TranscriptParagraphTranslation)
                .where(
                  and(
                    inArray(
                      TranscriptParagraphTranslation.paragraphId,
                      paragraphs.map((p) => p.id),
                    ),
                    eq(
                      TranscriptParagraphTranslation.language,
                      TRANSLATION_LANGUAGE,
                    ),
                  ),
                )
            ).map((t) => [t.paragraphId, t.text]),
      );

      // What was said in Greek, Hebrew or Aramaic, searched by how people type
      // it: the text has it as it was heard.
      const originalsByParagraph = groupBy(
        await db
          .select({
            paragraphId: Annotation.paragraphId,
            startWord: Annotation.startWord,
            endWord: Annotation.endWord,
            metadata: Annotation.metadata,
            words: TranscriptParagraph.words,
          })
          .from(Annotation)
          .innerJoin(
            TranscriptParagraph,
            eq(Annotation.paragraphId, TranscriptParagraph.id),
          )
          .where(
            and(
              eq(TranscriptParagraph.uploadRecordId, documentId),
              eq(Annotation.kind, 'ORIGINAL'),
            ),
          )
          .orderBy(asc(Annotation.startWord)),
        (a) => a.paragraphId,
      );

      // Per-paragraph effective-label overrides (a user moved a paragraph to a
      // different/new label before attributing). Effective label for a
      // paragraph is this override if present, else its diarization speaker.
      const labelOverrides = await db
        .select({
          paragraphId: SpeakerParagraphLabel.paragraphId,
          label: SpeakerParagraphLabel.label,
        })
        .from(SpeakerParagraphLabel)
        .innerJoin(
          TranscriptParagraph,
          eq(SpeakerParagraphLabel.paragraphId, TranscriptParagraph.id),
        )
        .where(eq(TranscriptParagraph.uploadRecordId, documentId));
      const overrideByParagraphId = new Map(
        labelOverrides.map((o) => [o.paragraphId, o.label]),
      );

      // Speaker attributions for this upload: (effective label) → resolved
      // identity. Soft-deleted speakers are excluded so their names drop out of
      // search on the next re-index.
      const attributions = await db
        .select({
          speakerLabel: SpeakerAttribution.speakerLabel,
          speakerId: SpeakerAttribution.speakerId,
          speakerName: Speaker.name,
        })
        .from(SpeakerAttribution)
        .innerJoin(Speaker, eq(SpeakerAttribution.speakerId, Speaker.id))
        .where(
          and(
            eq(SpeakerAttribution.uploadRecordId, documentId),
            isNull(Speaker.deletedAt),
          ),
        );
      const speakerByLabel = new Map(
        attributions.map((a) => [
          a.speakerLabel,
          { speakerId: a.speakerId, speakerName: a.speakerName },
        ]),
      );
      const effectiveLabel = (p: (typeof paragraphs)[number]) =>
        overrideByParagraphId.get(p.id) ?? p.speaker;

      // Doc-level rollup of distinct resolved speaker names across the upload —
      // the speaker facet + filter source.
      const speakers = Array.from(
        new Set(
          paragraphs
            .map(
              (p) => speakerByLabel.get(effectiveLabel(p) ?? '')?.speakerName,
            )
            .filter((n): n is string => n != null),
        ),
      );

      // Flat speaker-vector docs (one per attributed effective label) for the
      // `lc_speaker_vectors` suggestion index: each label's mean titanet vector
      // tagged with its resolved speakerId. The activity syncs these for the
      // upload after indexing the media doc.
      const vecsByLabel = new Map<
        string,
        { speakerId: string; sum: number[]; n: number }
      >();
      for (const p of paragraphs) {
        const label = effectiveLabel(p);
        const resolved = label ? speakerByLabel.get(label) : undefined;
        const emb = p.speakerEmbedding;
        if (!label || !resolved || !Array.isArray(emb) || emb.length === 0) {
          continue;
        }
        const entry = vecsByLabel.get(label);
        if (entry) {
          for (let i = 0; i < emb.length; i++) entry.sum[i] += emb[i] ?? 0;
          entry.n += 1;
        } else {
          vecsByLabel.set(label, {
            speakerId: resolved.speakerId,
            sum: [...emb],
            n: 1,
          });
        }
      }
      const speakerVectors = Array.from(vecsByLabel.entries()).map(
        ([label, { speakerId, sum, n }]) => ({
          id: `${documentId}:${label}`,
          document: {
            speakerId,
            channelId: upRecRow.channelId,
            uploadRecordId: documentId,
            embedding: encodeKnnFloatVector(
              sum.map((v) => v / n),
              SPEAKER_EMBED_DIMS,
            ),
          },
        }),
      );

      // Doc-level rollup of every Bible verse cited anywhere in this upload's
      // transcript (BIBLE annotations hang off paragraphs, so join through
      // them), expanded to per-verse OSIS keyword tokens. Powers the verse
      // facet + filter in search. De-duped across the whole transcript.
      const bibleAnnotations = await db
        .select({ metadata: Annotation.metadata })
        .from(Annotation)
        .innerJoin(
          TranscriptParagraph,
          eq(Annotation.paragraphId, TranscriptParagraph.id),
        )
        .where(
          and(
            eq(TranscriptParagraph.uploadRecordId, documentId),
            eq(Annotation.kind, 'BIBLE'),
          ),
        );
      const bibleRefs = Array.from(
        new Set(
          bibleAnnotations.flatMap((a) => bibleRefsFromMetadata(a.metadata)),
        ),
      );
      // Distinct OSIS books cited (covers book-/chapter-only refs that produce
      // no verse token) — the book facet + filter source.
      const bibleBooks = Array.from(
        new Set(
          bibleAnnotations
            .map((a) => bibleBookFromMetadata(a.metadata))
            .filter((b): b is string => b != null),
        ),
      );

      // Story-run "windows": rolling 4-paragraph, stride-2 spans whose
      // concatenated text is embedded and cached in `transcript_window` (keyed
      // by text hash, so an unchanged transcript re-indexes without any embed
      // call). Stored as a nested field for the exact-cosine rerank signal, the
      // contiguous-span snippet, and the agent's on-demand semantic recall. See
      // docs/agentic-search-overview.md. Windows are an enhancement, not a
      // prerequisite: if the embed fails (e.g. OpenAI unavailable), index the
      // doc WITHOUT windows rather than failing the whole media write — a later
      // reindex backfills them.
      let windows: Awaited<ReturnType<typeof embedWindowsCached>> = [];
      try {
        windows = await embedWindowsCached(
          buildWindows(
            paragraphs.map((p) => ({
              order: p.order,
              start: p.start,
              end: p.end,
              text: closeUp(p.text),
            })),
          ),
          documentId,
        );
      } catch (err) {
        log.warn(
          {
            context: {
              error: err instanceof Error ? err.message : String(err),
            },
          },
          'Window embedding failed; indexing without windows',
        );
      }

      const partsByOrder = new Map(
        paragraphs.map((p) => [
          p.order,
          // Closed up like the text below, which the snippet is matched to.
          splitOriginals(p.text, originalsByParagraph[p.id] ?? [])?.map(
            ({ text, heard, ...part }) => ({
              ...part,
              text: closeUp(text),
              ...(heard === undefined ? {} : { heard: closeUp(heard) }),
            }),
          ) ?? null,
        ]),
      );

      return {
        index: MEDIA_INDEX,
        id: documentId,
        // Sibling to `document`: the activity syncs these into the flat
        // `lc_speaker_vectors` index (one per attributed label) after indexing.
        speakerVectors,
        document: escapeDocument({
          channelId: upRecRow.channelId,
          visibility: upRecRow.visibility,
          channelVisibility: channelRow.visibility,
          channelApprovedAt: channelRow.approvedAt?.toISOString() ?? null,
          publishedAt: upRecRow.publishedAt.toISOString(),
          lengthSeconds: upRecRow.lengthSeconds,
          transcodingFinishedAt:
            upRecRow.transcodingFinishedAt?.toISOString() ?? null,
          transcribingFinishedAt:
            upRecRow.transcribingFinishedAt?.toISOString() ?? null,
          title: upRecRow.title,
          description: upRecRow.description,
          channelName: channelRow.name,
          summary: upRecRow.summary,
          ...(english
            ? {
                titleEn: english.title,
                descriptionEn: english.description,
                summaryEn: english.summary,
              }
            : {}),
          // Distinct resolved speaker names across the upload (from
          // speaker_attribution) — the speaker facet + filter source. Empty
          // until the upload's labels are attributed.
          speakers,
          // Distinct Bible verses cited in the transcript (OSIS
          // `Book.Chapter.Verse` tokens) — the verse facet + filter source.
          bibleRefs,
          // Distinct OSIS books cited — the book facet + filter source.
          bibleBooks,
          // Spoken language (ISO 639-1, see `language` above) — the language
          // facet + filter source. Left out when it isn't known.
          ...(language ? { language } : {}),
          ...summaryFields,
          paragraphs: paragraphs.map((p) => {
            const resolved = speakerByLabel.get(effectiveLabel(p) ?? '');
            const parts = partsByOrder.get(p.order);
            return {
              order: p.order,
              start: p.start,
              end: p.end,
              speaker: p.speaker,
              speakerId: resolved?.speakerId ?? null,
              speakerName: resolved?.speakerName ?? null,
              // No speaker vector here: voice-match suggestions run off the flat
              // `lc_speaker_vectors` index instead, so storing 192-dim vectors
              // per paragraph would be pure bloat.
              text: closeUp(p.text),
              textEn: englishByParagraph.get(p.id) ?? null,
              ...(parts
                ? { originals: originalsField(parts), originalParts: parts }
                : {}),
              embedding: p.embedding
                ? encodeKnnFloatVector(p.embedding, EMBED_DIMS)
                : null,
            };
          }),
          // Story-run spans (see above). `paras` are stored inline (mapping
          // marks them `enabled: false`) so a winning window can render as one
          // contiguous passage without a second lookup.
          windows: windows.map((w) => ({
            startOrder: w.startOrder,
            endOrder: w.endOrder,
            start: w.start,
            end: w.end,
            embedding: encodeKnnFloatVector(w.embedding, EMBED_DIMS),
            // Fresh object literals (not the named InParagraph type) so the
            // structure satisfies escapeDocument's JsonValue constraint.
            paras: w.paras.map((p) => ({
              order: p.order,
              start: p.start,
              end: p.end,
              // As the transcript shows it. The embedding is of the heard words.
              text: joinOriginals(partsByOrder.get(p.order)) ?? p.text,
            })),
          })),
        }),
      };
    }
    default: {
      const un: never = kind;
      throw new Error(`Unknown document kind: ${un}`);
    }
  }
}

export type IndexDocumentOptions = {
  /**
   * Force a Lucene refresh on the `lc_speaker_vectors` writes so they're
   * immediately visible. Correct for interactive single-document writes
   * (read-your-writes after an upload/edit), which is why it defaults on.
   *
   * Bulk callers should pass `false` and refresh once at the end: a refresh is
   * a segment flush, and at two per document a full reindex of the corpus would
   * force ~100k of them.
   */
  refresh?: boolean;
};

/**
 * Index one document, without heartbeating. For activities that index many
 * documents and report their own progress: the heartbeating default export
 * would keep a batch stuck on one document alive and overwrite its progress.
 */
export async function indexDocument(
  kind: DocumentKind,
  uploadRecordId: string,
  { refresh = true }: IndexDocumentOptions = {},
) {
  const activityLogger = moduleLogger.child({
    temporalActivity: 'indexDocument',
    context: {
      args: {
        uploadRecordId,
      },
      meta: JSON.stringify({ kind }),
    },
  });

  const doc = await getDocument(kind, uploadRecordId, activityLogger);

  if (doc === null) {
    // getDocument decided to skip this write (e.g. lc_media_v1 when the
    // upload hasn't been LLM-post-processed yet). Not an error.
    activityLogger.info('Skipped (no document to index)');
    return;
  }

  const indexRes = await client.index({
    index: doc.index,
    id: doc.id,
    body: doc.document,
  });

  invariant(
    ['created', 'updated'].includes(indexRes.body.result ?? ''),
    `Document not indexed`,
  );

  // Keep the flat speaker-vector index in sync with this upload's attributions:
  // wipe its existing docs, then re-add one mean vector per attributed label.
  // Isolated from the main media write — a sync hiccup shouldn't fail indexing.
  const speakerVectors = 'speakerVectors' in doc ? doc.speakerVectors : null;
  if (speakerVectors) {
    try {
      await client.deleteByQuery({
        index: SPEAKER_VECTOR_INDEX,
        refresh,
        body: { query: { term: { uploadRecordId } } },
      });
      if (speakerVectors.length > 0) {
        await client.bulk({
          refresh,
          body: speakerVectors.flatMap((sv) => [
            { index: { _index: SPEAKER_VECTOR_INDEX, _id: sv.id } },
            sv.document,
          ]),
        });
      }
    } catch (err) {
      activityLogger.warn(
        {
          context: { error: err instanceof Error ? err.message : String(err) },
        },
        'Failed to sync lc_speaker_vectors',
      );
    }
  }

  activityLogger.info('Done!');
}

// Heartbeats while it runs: the workflow's proxy sets a heartbeatTimeout.
export default withHeartbeat(indexDocument);
