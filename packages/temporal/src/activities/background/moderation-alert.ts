import { Channel, db, UploadModeration, UploadRecord } from '@letschurch/db';
import { and, eq, gte, isNull } from 'drizzle-orm';
import type { SendMailOptions } from 'nodemailer';
import { stripIndent } from 'proper-tags';
import { z } from 'zod';

import { emailHtml, sanitizeForHtml } from '../../util/email';
import {
  AREA_FLAG_THRESHOLD,
  POLICY_AREAS,
} from '../../util/moderation-policy';

const MODERATION_ALERT_FROM = 'hello@lets.church';

/**
 * At most this many per-upload alerts an hour. A reprocess of the library, a
 * bulk retry or a wave of spam can queue hundreds of uploads at once; past
 * the cap the queue page has them, and the last alert before it says so.
 */
export const MAX_MODERATION_ALERTS_PER_HOUR = 10;

const envSchema = z.object({ ADMIN_EMAIL: z.email(), WEB_URL: z.string() });

const AREA_LABELS = new Map<string, string>(
  POLICY_AREAS.map((a) => [a.id, a.label]),
);

/** One line, so an upload's title can't add headers or fake lines. */
function oneLine(value: string, max: number): string {
  const flat = value.replace(/\s+/g, ' ').trim();
  return flat.length > max ? `${flat.slice(0, max - 1)}…` : flat;
}

function percent(value: number): string {
  return `${Math.round(value * 100)}%`;
}

/**
 * The email telling the site admin that an upload is waiting in the
 * moderation queue, or null when it no longer is (an admin already resolved
 * it, or a newer screen cleared it). It carries the screen's flagged areas
 * and the LLM's second opinion when that has landed, but no transcript text:
 * the queue page has the evidence.
 */
export async function buildModerationAlertEmail(
  uploadRecordId: string,
): Promise<SendMailOptions | null> {
  const { ADMIN_EMAIL, WEB_URL } = envSchema.parse(process.env);
  const [row] = await db
    .select({
      status: UploadModeration.status,
      screenDecision: UploadModeration.screenDecision,
      screenAreas: UploadModeration.screenAreas,
      llmDecision: UploadModeration.llmDecision,
      llmConfidence: UploadModeration.llmConfidence,
      llmRationale: UploadModeration.llmRationale,
      reviewedAt: UploadModeration.reviewedAt,
      alertedAt: UploadModeration.alertedAt,
      title: UploadRecord.title,
      channelName: Channel.name,
    })
    .from(UploadModeration)
    .innerJoin(
      UploadRecord,
      eq(UploadRecord.id, UploadModeration.uploadRecordId),
    )
    .innerJoin(Channel, eq(Channel.id, UploadRecord.channelId))
    .where(eq(UploadModeration.uploadRecordId, uploadRecordId))
    .limit(1);
  if (!row || row.status !== 'PENDING') return null;
  // Announced already since the last admin decision (a re-screen of an
  // upload still waiting in the queue).
  if (row.alertedAt && (!row.reviewedAt || row.alertedAt > row.reviewedAt)) {
    return null;
  }
  const sentLastHour = await db.$count(
    UploadModeration,
    gte(UploadModeration.alertedAt, new Date(Date.now() - 60 * 60 * 1000)),
  );
  if (sentLastHour >= MAX_MODERATION_ALERTS_PER_HOUR) return null;
  // Claimed before sending, so two screens of one upload can't both send.
  // (A send that then fails for good leaves the upload in the queue, just
  // unannounced.)
  const claimed = await db
    .update(UploadModeration)
    .set({ alertedAt: new Date() })
    .where(
      and(
        eq(UploadModeration.uploadRecordId, uploadRecordId),
        row.alertedAt
          ? eq(UploadModeration.alertedAt, row.alertedAt)
          : isNull(UploadModeration.alertedAt),
      ),
    )
    .returning({ uploadRecordId: UploadModeration.uploadRecordId });
  if (claimed.length === 0) return null;
  const pausing =
    sentLastHour + 1 >= MAX_MODERATION_ALERTS_PER_HOUR
      ? `This is the ${MAX_MODERATION_ALERTS_PER_HOUR}th alert this hour, so alerts are paused for the rest of the hour. Check the queue for anything else flagged.`
      : null;

  const title = oneLine(row.title || 'Untitled upload', 120);
  const channel = oneLine(row.channelName, 120);
  const areas = Object.entries(
    (row.screenAreas ?? {}) as Record<string, number>,
  )
    .filter(([, p]) => p >= AREA_FLAG_THRESHOLD)
    .sort(([, a], [, b]) => b - a)
    .map(([id, p]) => `${AREA_LABELS.get(id) ?? id} (${percent(p)})`);
  const secondOpinion = row.llmDecision
    ? `${row.llmDecision}${row.llmConfidence != null ? `, ${percent(row.llmConfidence)} confident` : ''}`
    : 'not in yet';
  const rationale = row.llmRationale ? oneLine(row.llmRationale, 1000) : null;
  const reopened = row.reviewedAt
    ? 'It was reviewed before, but its content has changed since.'
    : null;
  const queueUrl = `${WEB_URL}/dashboard/admin/moderation`;
  const mediaUrl = `${WEB_URL}/media/${uploadRecordId}`;

  // Only the lines that apply, so an empty optional one leaves no gap.
  const text = [
    'An upload needs a moderation review.',
    '',
    `Upload: ${title}`,
    `Channel: ${channel}`,
    `Screen: ${row.screenDecision ?? 'unknown'}`,
    areas.length > 0 ? `Flagged areas: ${areas.join('; ')}` : null,
    `Second opinion: ${secondOpinion}`,
    rationale ? `Why: ${rationale}` : null,
    reopened,
    pausing,
    '',
    `Review it at ${queueUrl}`,
    `Watch it at ${mediaUrl}`,
  ]
    .filter((line) => line !== null)
    .join('\n');
  const html = emailHtml(
    'An upload needs review',
    stripIndent`
      An upload needs a moderation review.

      <b>Upload:</b> ${sanitizeForHtml(title)}<br>
      <b>Channel:</b> ${sanitizeForHtml(channel)}<br>
      <b>Screen:</b> ${sanitizeForHtml(row.screenDecision ?? 'unknown')}<br>
      ${areas.length > 0 ? `<b>Flagged areas:</b> ${sanitizeForHtml(areas.join('; '))}<br>` : ''}
      <b>Second opinion:</b> ${sanitizeForHtml(secondOpinion)}<br>
      ${rationale ? `<b>Why:</b> ${sanitizeForHtml(rationale)}<br>` : ''}
      ${reopened ? `${sanitizeForHtml(reopened)}<br>` : ''}
      ${pausing ? `<b>${sanitizeForHtml(pausing)}</b><br>` : ''}

      <a href="${sanitizeForHtml(queueUrl)}">Review it in the moderation queue</a>
      or <a href="${sanitizeForHtml(mediaUrl)}">watch it</a>.
    `,
  ).html;

  return {
    from: MODERATION_ALERT_FROM,
    to: ADMIN_EMAIL,
    subject: `Needs review: ${title}`,
    text,
    html,
  };
}

/**
 * One email when a library backfill finishes, in place of an email per
 * flagged upload (a policy change can flag hundreds at once). Null when
 * nothing is waiting.
 */
export async function buildModerationBackfillAlertEmail(totals: {
  screened: number;
  flagged: number;
  failed: number;
}): Promise<SendMailOptions | null> {
  const { ADMIN_EMAIL, WEB_URL } = envSchema.parse(process.env);
  const waiting = await db.$count(
    UploadModeration,
    eq(UploadModeration.status, 'PENDING'),
  );
  if (waiting === 0) return null;
  const queueUrl = `${WEB_URL}/dashboard/admin/moderation`;
  const summary = `The moderation backfill screened ${totals.screened} uploads and flagged ${totals.flagged}${totals.failed > 0 ? ` (${totals.failed} could not be screened)` : ''}. ${waiting} ${waiting === 1 ? 'upload is' : 'uploads are'} waiting for review.`;
  return {
    from: MODERATION_ALERT_FROM,
    to: ADMIN_EMAIL,
    subject: `Moderation backfill: ${waiting} waiting for review`,
    text: `${summary}\n\nReview them at ${queueUrl}`,
    html: emailHtml(
      'Moderation backfill finished',
      `${sanitizeForHtml(summary)}<br><br><a href="${sanitizeForHtml(queueUrl)}">Open the moderation queue</a>`,
    ).html,
  };
}
