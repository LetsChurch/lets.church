import {
  Channel,
  db,
  Speaker,
  SpeakerAttribution,
  SpeakerParagraphLabel,
  TranscriptParagraph,
  UploadRecord,
} from '@letschurch/db';
import {
  eligible,
  pickOrder,
  type RetranscribeScope,
} from '@letschurch/temporal/util/retranscribe-selection';
import { and, asc, desc, eq, isNull, sql } from 'drizzle-orm';

/**
 * What a `full` retranscription would remove of the speaker names and labels
 * people gave, going by the uploads it would pick now.
 *
 * A name goes when the speakers are worked out again, unless the upload has
 * one speaker both before and after (`replaceTranscriptParagraphs`). What comes
 * after isn't known yet, so with one speaker now the name is only at risk. A
 * label put on one paragraph always goes with the paragraph, and so does a name
 * given to such a label.
 */
export async function getSpeakerLoss({
  scope,
  languages,
  limit,
  page,
  pageSize,
}: {
  scope: RetranscribeScope;
  languages: string[];
  /** The run's limit: only its first uploads count. */
  limit?: number;
  page: number;
  pageSize: number;
}) {
  const uploads = db
    .select({ id: UploadRecord.id })
    .from(UploadRecord)
    .innerJoin(Channel, eq(Channel.id, UploadRecord.channelId))
    .where(eligible({ mode: 'full', scope, languages }))
    .$dynamic();
  const picked = db
    .$with('picked')
    .as(
      limit === undefined
        ? uploads
        : uploads.orderBy(...pickOrder()).limit(limit),
    );

  // One row per name given in a picked upload.
  const names = db.$with('names').as(
    db
      .select({
        uploadId: SpeakerAttribution.uploadRecordId,
        speakerId: SpeakerAttribution.speakerId,
        certain: sql<boolean>`((
          select count(distinct coalesce(${TranscriptParagraph.speaker}, '')) = 1
            and min(${TranscriptParagraph.speaker}) = ${SpeakerAttribution.speakerLabel}
          from ${TranscriptParagraph}
          where ${TranscriptParagraph.uploadRecordId} = ${SpeakerAttribution.uploadRecordId}
        ) is not true)`.as('certain'),
      })
      .from(SpeakerAttribution)
      .innerJoin(picked, eq(picked.id, SpeakerAttribution.uploadRecordId))
      .innerJoin(
        Speaker,
        and(
          eq(Speaker.id, SpeakerAttribution.speakerId),
          isNull(Speaker.deletedAt),
        ),
      ),
  );
  const labels = db.$with('labels').as(
    db
      .select({ uploadId: sql<string>`${picked.id}`.as('label_upload_id') })
      .from(SpeakerParagraphLabel)
      .innerJoin(
        TranscriptParagraph,
        eq(TranscriptParagraph.id, SpeakerParagraphLabel.paragraphId),
      )
      .innerJoin(picked, eq(picked.id, TranscriptParagraph.uploadRecordId)),
  );

  const losing = sql<number>`count(distinct ${names.uploadId}) filter (where ${names.certain})`;
  const affected = sql<number>`count(distinct ${names.uploadId})`;

  const [[summary], speakers] = await Promise.all([
    db
      .with(picked, names, labels)
      .select({
        speakers:
          sql<number>`(select count(distinct ${names.speakerId}) from ${names})`.mapWith(
            Number,
          ),
        labels: sql<number>`(select count(*) from ${labels})`.mapWith(Number),
        losing: sql<number>`(select count(*) from (
          select ${names.uploadId} from ${names} where ${names.certain}
          union select ${labels.uploadId} from ${labels}
        ) u)`.mapWith(Number),
        affected: sql<number>`(select count(*) from (
          select ${names.uploadId} from ${names}
          union select ${labels.uploadId} from ${labels}
        ) u)`.mapWith(Number),
      })
      .from(sql`(select 1) one`),
    db
      .with(picked, names)
      .select({
        id: Speaker.id,
        name: Speaker.name,
        channelId: Channel.id,
        channelName: Channel.name,
        losing: losing.mapWith(Number),
        atRisk: sql<number>`${affected} - ${losing}`.mapWith(Number),
        // Everywhere, so a speaker about to be named nowhere stands out.
        total: sql<number>`(
          select count(distinct a.upload_record_id)
          from ${SpeakerAttribution} a where a.speaker_id = ${Speaker.id}
        )`.mapWith(Number),
      })
      .from(names)
      .innerJoin(Speaker, eq(Speaker.id, names.speakerId))
      .innerJoin(Channel, eq(Channel.id, Speaker.channelId))
      .groupBy(Speaker.id, Channel.id)
      .orderBy(desc(losing), desc(affected), asc(Speaker.name), asc(Speaker.id))
      .limit(pageSize)
      .offset((page - 1) * pageSize),
  ]);
  const { affected: total, ...rest } = summary ?? {
    speakers: 0,
    labels: 0,
    losing: 0,
    affected: 0,
  };
  return {
    /**
     * `losing`: uploads that will lose a name or label. `atRisk`: others,
     * which lose one if the new transcript finds more speakers.
     */
    summary: { ...rest, atRisk: total - rest.losing },
    speakers,
    pages: Math.ceil(rest.speakers / pageSize),
  };
}
