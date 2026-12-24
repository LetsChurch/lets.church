import {
  Annotation,
  ChannelMembership,
  db,
  ImportHistory,
  TranscriptParagraph,
  UploadList,
  UploadListEntry,
  UploadRecord,
  UploadSeriesSuggestion,
} from '@letschurch/db';
import {
  and,
  asc,
  desc,
  eq,
  inArray,
  isNotNull,
  isNull,
  lt,
  sql,
} from 'drizzle-orm';

import {
  isJevConfigured,
  JEV_MODEL_ID,
  JevBadResponseError,
} from '../../util/jev';
import logger from '../../util/logger';
import { notifyAboutSeriesSuggestion } from '../../util/notification-store';
import { wakeDelivery } from '../../util/notification-wake';
import { isBackdated } from '../../util/notifications';
import {
  buildSeriesSuggestionRequest,
  type CandidateSeries,
  MAX_SERIES_CANDIDATES,
  passagesCited,
  pickSuggestedSeries,
  RECENT_SERIES_UPLOADS,
  SERIES_CANDIDATE_WINDOW_DAYS,
  type SeriesUpload,
  TRANSCRIPT_OPENING_CHARS,
} from '../../util/series-suggestion';
import { askJev, rethrowJevFailure } from './moderate-upload';

const moduleLogger = logger.child({
  module: 'temporal/activities/background/suggest-upload-series',
});

const DAY_MS = 24 * 60 * 60 * 1000;
/**
 * Admins hear about imports this recent. A re-transcription (one upload, or
 * the whole catalog) runs the suggestion again, but an old import isn't news.
 */
const NOTIFY_WITHIN_MS = 14 * DAY_MS;

export type SuggestUploadSeriesResult =
  | { status: 'skipped'; reason: string }
  | {
      status: 'suggested';
      uploadListId: string;
      probability: number;
      notified: boolean;
    }
  | { status: 'none' };

const day = (date: Date) => date.toISOString().slice(0, 10);

/** Cited book and chapter of each upload's Bible annotations. */
async function citedPassages(uploadIds: string[]) {
  const out = new Map<string, { book: string; chapter: number }[]>();
  if (uploadIds.length === 0) return out;
  const rows = await db
    .select({
      uploadRecordId: TranscriptParagraph.uploadRecordId,
      metadata: Annotation.metadata,
    })
    .from(Annotation)
    .innerJoin(
      TranscriptParagraph,
      eq(TranscriptParagraph.id, Annotation.paragraphId),
    )
    .where(
      and(
        inArray(TranscriptParagraph.uploadRecordId, uploadIds),
        eq(Annotation.kind, 'BIBLE'),
      ),
    );
  for (const { uploadRecordId, metadata } of rows) {
    const { book, chapter } = metadata;
    if (typeof book !== 'string' || typeof chapter !== 'number') continue;
    const refs = out.get(uploadRecordId) ?? [];
    refs.push({ book, chapter });
    out.set(uploadRecordId, refs);
  }
  return out;
}

/**
 * The channel's series with an upload published before `before` and within
 * the candidate window of it, the most recently active first, each with its
 * latest uploads.
 */
async function candidateSeries(
  channelId: string,
  before: Date,
): Promise<CandidateSeries[]> {
  const prior = and(
    eq(UploadList.channelId, channelId),
    eq(UploadList.type, 'SERIES'),
    lt(UploadRecord.publishedAt, before),
    isNull(UploadRecord.deletedAt),
  );
  const lastPublished = sql<Date>`max(${UploadRecord.publishedAt})`;
  const series = await db
    .select({
      id: UploadList.id,
      title: UploadList.title,
      uploadCount: sql<number>`count(*)::integer`,
      lastPublished,
    })
    .from(UploadListEntry)
    .innerJoin(UploadList, eq(UploadList.id, UploadListEntry.uploadListId))
    .innerJoin(
      UploadRecord,
      eq(UploadRecord.id, UploadListEntry.uploadRecordId),
    )
    .where(prior)
    .groupBy(UploadList.id, UploadList.title)
    .having(
      sql`${lastPublished} >= ${new Date(before.getTime() - SERIES_CANDIDATE_WINDOW_DAYS * DAY_MS)}`,
    )
    .orderBy(desc(lastPublished))
    .limit(MAX_SERIES_CANDIDATES);
  if (series.length === 0) return [];

  const ranked = db
    .select({
      uploadListId: UploadListEntry.uploadListId,
      uploadRecordId: UploadRecord.id,
      title: UploadRecord.title,
      publishedAt: UploadRecord.publishedAt,
      position: sql<number>`row_number() over (
        partition by ${UploadListEntry.uploadListId}
        order by ${UploadRecord.publishedAt} desc
      )`.as('position'),
    })
    .from(UploadListEntry)
    .innerJoin(UploadList, eq(UploadList.id, UploadListEntry.uploadListId))
    .innerJoin(
      UploadRecord,
      eq(UploadRecord.id, UploadListEntry.uploadRecordId),
    )
    .where(
      and(
        prior,
        inArray(
          UploadListEntry.uploadListId,
          series.map((s) => s.id),
        ),
      ),
    )
    .as('ranked');
  const recent = await db
    .select()
    .from(ranked)
    .where(sql`${ranked.position} <= ${RECENT_SERIES_UPLOADS}`)
    .orderBy(asc(ranked.publishedAt));
  const passages = await citedPassages(recent.map((r) => r.uploadRecordId));

  const uploadsBySeries = new Map<string, SeriesUpload[]>();
  for (const r of recent) {
    const list = uploadsBySeries.get(r.uploadListId) ?? [];
    list.push({
      date: day(r.publishedAt),
      title: r.title ?? '',
      passagesCited: passagesCited(passages.get(r.uploadRecordId) ?? []),
    });
    uploadsBySeries.set(r.uploadListId, list);
  }
  return series.map((s) => ({
    id: s.id,
    title: s.title,
    uploadCount: s.uploadCount,
    recentUploads: uploadsBySeries.get(s.id) ?? [],
  }));
}

async function isInSeries(uploadRecordId: string) {
  const rows = await db
    .select({ id: UploadList.id })
    .from(UploadListEntry)
    .innerJoin(UploadList, eq(UploadList.id, UploadListEntry.uploadListId))
    .where(
      and(
        eq(UploadListEntry.uploadRecordId, uploadRecordId),
        eq(UploadList.type, 'SERIES'),
      ),
    )
    .limit(1);
  return rows.length > 0;
}

/**
 * Ask Jev which of its channel's ongoing series an upload continues, after
 * its transcript is annotated, and keep a confident pick for the upload page.
 * When the upload came from an import source and is new (not back catalog),
 * the channel's admins are told. Safe to repeat: once a suggestion is
 * dismissed the upload gets no more, and each admin hears about a pick once.
 */
export async function suggestUploadSeries(
  uploadRecordId: string,
): Promise<SuggestUploadSeriesResult> {
  if (!isJevConfigured()) return { status: 'skipped', reason: 'no-jev' };

  const upload = await db
    .select({
      channelId: UploadRecord.channelId,
      title: UploadRecord.title,
      description: UploadRecord.description,
      publishedAt: UploadRecord.publishedAt,
      createdAt: UploadRecord.createdAt,
      announcement: UploadRecord.announcement,
      deletedAt: UploadRecord.deletedAt,
    })
    .from(UploadRecord)
    .where(eq(UploadRecord.id, uploadRecordId))
    .then((r) => r[0]);
  if (!upload || upload.deletedAt) {
    return { status: 'skipped', reason: 'deleted' };
  }
  if (await isInSeries(uploadRecordId)) {
    // Joining a series answers a suggestion from an earlier run (the web app
    // closes it too, but not every way into a series goes through it).
    await db
      .update(UploadSeriesSuggestion)
      .set({ dismissedAt: new Date(), updatedAt: new Date() })
      .where(
        and(
          eq(UploadSeriesSuggestion.uploadRecordId, uploadRecordId),
          isNull(UploadSeriesSuggestion.dismissedAt),
        ),
      );
    return { status: 'skipped', reason: 'in-series' };
  }
  const dismissed = await db
    .select({ id: UploadSeriesSuggestion.uploadRecordId })
    .from(UploadSeriesSuggestion)
    .where(
      and(
        eq(UploadSeriesSuggestion.uploadRecordId, uploadRecordId),
        isNotNull(UploadSeriesSuggestion.dismissedAt),
      ),
    )
    .limit(1);
  if (dismissed.length > 0) return { status: 'skipped', reason: 'dismissed' };

  const candidates = await candidateSeries(
    upload.channelId,
    upload.publishedAt,
  );
  if (candidates.length === 0) {
    return { status: 'skipped', reason: 'no-candidates' };
  }

  const [passages, outline, paragraphs] = await Promise.all([
    citedPassages([uploadRecordId]),
    db
      .select({ metadata: Annotation.metadata })
      .from(Annotation)
      .innerJoin(
        TranscriptParagraph,
        eq(TranscriptParagraph.id, Annotation.paragraphId),
      )
      .where(
        and(
          eq(TranscriptParagraph.uploadRecordId, uploadRecordId),
          eq(Annotation.kind, 'OUTLINE'),
          sql`${Annotation.metadata}->>'level' = '1'`,
        ),
      )
      .orderBy(asc(TranscriptParagraph.order)),
    db
      .select({ text: TranscriptParagraph.text })
      .from(TranscriptParagraph)
      .where(eq(TranscriptParagraph.uploadRecordId, uploadRecordId))
      .orderBy(asc(TranscriptParagraph.order))
      .limit(60),
  ]);
  const { state, questions, keys } = buildSeriesSuggestionRequest(
    {
      date: day(upload.publishedAt),
      title: upload.title ?? '',
      description: upload.description,
      passagesCited: passagesCited(passages.get(uploadRecordId) ?? []),
      outline: outline.flatMap(({ metadata }) =>
        typeof metadata.title === 'string' ? [metadata.title] : [],
      ),
      transcriptOpening: paragraphs
        .map((p) => p.text)
        .join('\n\n')
        .slice(0, TRANSCRIPT_OPENING_CHARS),
    },
    candidates,
  );

  let pick;
  try {
    const response = await askJev({
      activity: 'suggestUploadSeries',
      uploadRecordId,
      state,
      questions,
    });
    const answer = response.answers.series;
    // Only a real "none" may clear an earlier pick: a malformed answer must
    // not pass for one.
    if (
      answer?.type !== 'choice' ||
      (answer.choice !== 'none' && !keys.has(answer.choice))
    ) {
      throw new JevBadResponseError(
        `Jev gave no usable series choice: ${JSON.stringify(answer)}`,
      );
    }
    pick = pickSuggestedSeries(answer, keys);
  } catch (error) {
    rethrowJevFailure(error);
  }

  if (!pick) {
    // A pick from an earlier transcript no longer holds. A dismissed one
    // stays, so it isn't suggested again.
    await db
      .delete(UploadSeriesSuggestion)
      .where(
        and(
          eq(UploadSeriesSuggestion.uploadRecordId, uploadRecordId),
          isNull(UploadSeriesSuggestion.dismissedAt),
        ),
      );
    return { status: 'none' };
  }

  // Someone may have put the upload in a series while Jev was answering.
  if (await isInSeries(uploadRecordId)) {
    return { status: 'skipped', reason: 'in-series' };
  }

  const now = new Date();
  const [saved] = await db
    .insert(UploadSeriesSuggestion)
    .values({
      uploadRecordId,
      uploadListId: pick.uploadListId,
      probability: pick.probability,
      model: JEV_MODEL_ID,
      updatedAt: now,
    })
    .onConflictDoUpdate({
      target: UploadSeriesSuggestion.uploadRecordId,
      set: {
        uploadListId: pick.uploadListId,
        probability: pick.probability,
        model: JEV_MODEL_ID,
        updatedAt: now,
      },
      // Once someone dismisses a suggestion, the upload gets no more.
      setWhere: isNull(UploadSeriesSuggestion.dismissedAt),
    })
    .returning({ uploadRecordId: UploadSeriesSuggestion.uploadRecordId });
  if (!saved) return { status: 'skipped', reason: 'dismissed' };

  // Only uploads an import source brought in: someone who uploads by hand
  // sees the suggestion on the page they're on. Back catalog isn't news,
  // including an import with no date of its own (SUPPRESSED), whose
  // publishedAt is the time it was imported. Nor is an import being
  // reprocessed long after it came in.
  const imported = await db
    .select({ id: ImportHistory.id })
    .from(ImportHistory)
    .where(eq(ImportHistory.uploadRecordId, uploadRecordId))
    .limit(1)
    .then((r) => r.length > 0);
  let notified = false;
  if (
    imported &&
    upload.announcement !== 'SUPPRESSED' &&
    !isBackdated(upload) &&
    Date.now() - upload.createdAt.getTime() < NOTIFY_WITHIN_MS
  ) {
    const admins = await db
      .select({ appUserId: ChannelMembership.appUserId })
      .from(ChannelMembership)
      .where(
        and(
          eq(ChannelMembership.channelId, upload.channelId),
          eq(ChannelMembership.isAdmin, true),
        ),
      );
    await notifyAboutSeriesSuggestion({
      adminIds: admins.map((a) => a.appUserId),
      channelId: upload.channelId,
      uploadRecordId,
      uploadListId: pick.uploadListId,
    });
    await wakeDelivery();
    notified = true;
  }
  moduleLogger.info(
    { uploadRecordId, context: { ...pick, notified } },
    'Suggested a series for upload',
  );
  return { status: 'suggested', ...pick, notified };
}
