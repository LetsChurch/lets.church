import { db, hasEmbedding, UploadRecord } from '@letschurch/db';
import { eq } from 'drizzle-orm';
import { invariant } from 'es-toolkit';

import { withHeartbeat } from '../../util/heartbeat';
import {
  createEmbeddingsTracked,
  EMBED_DIMS,
  EMBED_MODEL,
} from '../../util/llm';
import logger from '../../util/logger';

const moduleLogger = logger.child({
  module: 'temporal/activities/background/embed-upload',
});

/**
 * Embed the upload's `summary` and `search_summary` with
 * `openai/text-embedding-3-small` (1536 dims) through OpenAI's standard
 * Embeddings API, then persist both vectors on the upload row.
 * One HTTP call with two-element `input` array — both vectors come back in
 * one round-trip. Depends on `summarize-upload` having run first (will throw
 * if either summary is null).
 *
 * Idempotency: by default (`force: false`) returns immediately when both
 * embeddings are already populated, so parent-workflow retries don't
 * re-bill tokens. The admin `regenerateUploadSummary` path passes
 * `force: true` to overwrite — the production call site shouldn't, since
 * summary text changing is what should trigger a re-embed.
 */
async function embedUpload(
  uploadRecordId: string,
  options: { force?: boolean } = {},
) {
  const activityLogger = moduleLogger.child({
    temporalActivity: 'embedUpload',
    context: { args: { uploadRecordId } },
  });
  const force = options.force ?? false;

  const row = await db
    .select({
      summary: UploadRecord.summary,
      searchSummary: UploadRecord.searchSummary,
      hasSummaryEmbedding: hasEmbedding(
        UploadRecord.summaryEmbedding,
        UploadRecord.legacySummaryEmbedding,
      ),
      hasSearchSummaryEmbedding: hasEmbedding(
        UploadRecord.searchSummaryEmbedding,
        UploadRecord.legacySearchSummaryEmbedding,
      ),
    })
    .from(UploadRecord)
    .where(eq(UploadRecord.id, uploadRecordId))
    .then((r) => r[0]);

  invariant(row, `Upload record ${uploadRecordId} not found`);
  if (!row.summary || !row.searchSummary) {
    // No summaries — e.g. a live stream / upload with no audio whose
    // summarize step skipped gracefully (empty transcript). Nothing to
    // embed, so skip rather than throwing: a hard failure here cascades up
    // and fails the whole post-transcribe workflow.
    activityLogger.info(
      `No summaries for ${uploadRecordId} — skipping summary embed (no audio / empty transcript)`,
    );
    return {};
  }

  if (!force && row.hasSummaryEmbedding && row.hasSearchSummaryEmbedding) {
    activityLogger.info('Summary embeddings already present, skipping');
    return {};
  }

  const res = await createEmbeddingsTracked({
    tracking: { activity: 'embedUpload', uploadRecordId },
    model: EMBED_MODEL,
    input: [row.summary, row.searchSummary],
  });

  invariant(
    res.data.length === 2,
    `Expected 2 embeddings, got ${res.data.length}`,
  );
  const [summaryEmb, searchEmb] = res.data;
  invariant(summaryEmb && searchEmb, 'Missing embedding in response');
  invariant(
    summaryEmb.embedding.length === EMBED_DIMS &&
      searchEmb.embedding.length === EMBED_DIMS,
    `Embedding dim mismatch (expected ${EMBED_DIMS})`,
  );

  await db
    .update(UploadRecord)
    .set({
      summaryEmbedding: summaryEmb.embedding,
      searchSummaryEmbedding: searchEmb.embedding,
      // Mid JSONB → pgvector move: the vector columns are the copy now.
      legacySummaryEmbedding: null,
      legacySearchSummaryEmbedding: null,
    })
    .where(eq(UploadRecord.id, uploadRecordId));

  activityLogger.info('Stored summary + searchSummary embeddings');
  return {};
}

// Heartbeats while it runs: the workflow's proxy sets a heartbeatTimeout.
export default withHeartbeat(embedUpload);
