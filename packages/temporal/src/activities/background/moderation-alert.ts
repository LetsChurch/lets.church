import {
  AppUser,
  Channel,
  CommentModeration,
  db,
  ImageModeration,
  Organization,
  UploadModeration,
  UploadRecord,
  UploadUserComment,
} from '@letschurch/db';
import { and, eq, gte, isNull, sql } from 'drizzle-orm';
import type { SendMailOptions } from 'nodemailer';
import { stripIndent } from 'proper-tags';
import { z } from 'zod';

import { emailHtml, sanitizeForHtml } from '../../util/email';
import { IMAGE_POLICY_AREAS } from '../../util/image-moderation-policy';
import {
  AREA_FLAG_THRESHOLD,
  POLICY_AREAS,
} from '../../util/moderation-policy';

const MODERATION_ALERT_FROM = 'hello@lets.church';

/**
 * At most this many alerts an hour for uploads, and as many again for
 * comments and for images. A reprocess of the library, a bulk retry or a wave of spam can
 * queue hundreds of items at once; past the cap the queue page has them, and
 * the last alert before it says so. Separate caps, so a burst of comment spam
 * can't silence the alerts for an abusive upload.
 */
export const MAX_MODERATION_ALERTS_PER_HOUR = 10;

const envSchema = z.object({ ADMIN_EMAIL: z.email(), WEB_URL: z.string() });

const AREA_LABELS = new Map<string, string>(
  POLICY_AREAS.map((a) => [a.id, a.label]),
);
const IMAGE_AREA_LABELS = new Map<string, string>(
  IMAGE_POLICY_AREAS.map((a) => [a.id, a.label]),
);

const IMAGE_TYPE_LABELS: Record<string, string> = {
  THUMBNAIL: 'Upload thumbnail',
  PROFILE_AVATAR: 'Profile avatar',
  CHANNEL_AVATAR: 'Channel avatar',
  CHANNEL_COVER: 'Channel cover',
  CHANNEL_DEFAULT_THUMBNAIL: 'Channel default thumbnail',
  ORGANIZATION_AVATAR: 'Church avatar',
  ORGANIZATION_COVER: 'Church cover',
};

/** One line, so an upload's title can't add headers or fake lines. */
export function oneLine(value: string, max: number): string {
  const flat = value.replace(/\s+/g, ' ').trim();
  return flat.length > max ? `${flat.slice(0, max - 1)}…` : flat;
}

/**
 * Quoted user text with its links disabled, so a mail client doesn't turn a
 * flagged comment's "re-verify at https://…" into a clickable link in an
 * email from us: schemes become hxxp and domain dots become [.].
 */
export function defangLinks(text: string): string {
  return text
    .replace(/\b(h)tt(ps?):\/\//gi, '$1xx$2[://]')
    .replace(/([a-z0-9-])\.(?=[a-z][a-z0-9-]+\b)/gi, '$1[.]');
}

export function percent(value: number): string {
  return `${Math.round(value * 100)}%`;
}

/** Alerts sent in the last hour for uploads, comments or images. */
function alertsSentLastHour(
  table:
    | typeof UploadModeration
    | typeof CommentModeration
    | typeof ImageModeration,
): Promise<number> {
  const since = new Date(Date.now() - 60 * 60 * 1000);
  return db.$count(table, gte(table.alertedAt, since));
}

function pausingLine(sentLastHour: number): string | null {
  return sentLastHour + 1 >= MAX_MODERATION_ALERTS_PER_HOUR
    ? `This is the ${MAX_MODERATION_ALERTS_PER_HOUR}th alert of its kind this hour, so these alerts are paused for the rest of the hour. Check the queue for anything else flagged.`
    : null;
}

function flaggedAreas(
  screenAreas: Record<string, number> | null,
  labels = AREA_LABELS,
): string[] {
  return Object.entries(screenAreas ?? {})
    .filter(([, p]) => p >= AREA_FLAG_THRESHOLD)
    .sort(([, a], [, b]) => b - a)
    .map(([id, p]) => `${labels.get(id) ?? id} (${percent(p)})`);
}

function secondOpinionLine(
  decision: string | null,
  confidence: number | null,
): string {
  return decision
    ? `${decision}${confidence != null ? `, ${percent(confidence)} confident` : ''}`
    : 'not in yet';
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
  const sentLastHour = await alertsSentLastHour(UploadModeration);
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
  const pausing = pausingLine(sentLastHour);

  // Links disabled in everything a user or the LLM wrote (see defangLinks).
  const title = defangLinks(oneLine(row.title || 'Untitled upload', 120));
  const channel = defangLinks(oneLine(row.channelName, 120));
  const areas = flaggedAreas(row.screenAreas);
  const secondOpinion = secondOpinionLine(row.llmDecision, row.llmConfidence);
  const rationale = row.llmRationale
    ? defangLinks(oneLine(row.llmRationale, 1000))
    : null;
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
 * The email telling the site admin that a comment is waiting in the
 * moderation queue, or null when it no longer is or was already announced.
 * Same rules and hourly cap as buildModerationAlertEmail. It quotes the
 * comment, which is short, so the admin can judge it from the email.
 */
export async function buildCommentModerationAlertEmail(
  commentId: string,
): Promise<SendMailOptions | null> {
  const { ADMIN_EMAIL, WEB_URL } = envSchema.parse(process.env);
  const [row] = await db
    .select({
      status: CommentModeration.status,
      screenDecision: CommentModeration.screenDecision,
      screenAreas: CommentModeration.screenAreas,
      llmDecision: CommentModeration.llmDecision,
      llmConfidence: CommentModeration.llmConfidence,
      llmRationale: CommentModeration.llmRationale,
      reviewedAt: CommentModeration.reviewedAt,
      alertedAt: CommentModeration.alertedAt,
      text: UploadUserComment.text,
      uploadRecordId: UploadUserComment.uploadRecordId,
      authorUsername: AppUser.username,
      title: UploadRecord.title,
    })
    .from(CommentModeration)
    .innerJoin(
      UploadUserComment,
      eq(UploadUserComment.id, CommentModeration.commentId),
    )
    .innerJoin(AppUser, eq(AppUser.id, UploadUserComment.authorId))
    .innerJoin(
      UploadRecord,
      eq(UploadRecord.id, UploadUserComment.uploadRecordId),
    )
    .where(eq(CommentModeration.commentId, commentId))
    .limit(1);
  if (!row || row.status !== 'PENDING') return null;
  if (row.alertedAt && (!row.reviewedAt || row.alertedAt > row.reviewedAt)) {
    return null;
  }
  const sentLastHour = await alertsSentLastHour(CommentModeration);
  if (sentLastHour >= MAX_MODERATION_ALERTS_PER_HOUR) return null;
  const claimed = await db
    .update(CommentModeration)
    .set({ alertedAt: new Date() })
    .where(
      and(
        eq(CommentModeration.commentId, commentId),
        row.alertedAt
          ? eq(CommentModeration.alertedAt, row.alertedAt)
          : isNull(CommentModeration.alertedAt),
      ),
    )
    .returning({ commentId: CommentModeration.commentId });
  if (claimed.length === 0) return null;
  const pausing = pausingLine(sentLastHour);

  // Links disabled in everything a user or the LLM wrote (see defangLinks).
  const author = defangLinks(oneLine(row.authorUsername, 60));
  const title = defangLinks(oneLine(row.title || 'Untitled upload', 120));
  const comment = defangLinks(oneLine(row.text, 600));
  const areas = flaggedAreas(row.screenAreas);
  const secondOpinion = secondOpinionLine(row.llmDecision, row.llmConfidence);
  const rationale = row.llmRationale
    ? defangLinks(oneLine(row.llmRationale, 1000))
    : null;
  const queueUrl = `${WEB_URL}/dashboard/admin/moderation?kind=comments`;
  const mediaUrl = `${WEB_URL}/media/${row.uploadRecordId}`;

  const text = [
    'A comment needs a moderation review.',
    '',
    `By: ${author}`,
    `On: ${title}`,
    `Comment: ${comment}`,
    `Screen: ${row.screenDecision ?? 'unknown'}`,
    areas.length > 0 ? `Flagged areas: ${areas.join('; ')}` : null,
    `Second opinion: ${secondOpinion}`,
    rationale ? `Why: ${rationale}` : null,
    pausing,
    '',
    `Review it at ${queueUrl}`,
    `See the upload at ${mediaUrl}`,
  ]
    .filter((line) => line !== null)
    .join('\n');
  const html = emailHtml(
    'A comment needs review',
    stripIndent`
      A comment needs a moderation review.

      <b>By:</b> ${sanitizeForHtml(author)}<br>
      <b>On:</b> ${sanitizeForHtml(title)}<br>
      <b>Comment:</b> ${sanitizeForHtml(comment)}<br>
      <b>Screen:</b> ${sanitizeForHtml(row.screenDecision ?? 'unknown')}<br>
      ${areas.length > 0 ? `<b>Flagged areas:</b> ${sanitizeForHtml(areas.join('; '))}<br>` : ''}
      <b>Second opinion:</b> ${sanitizeForHtml(secondOpinion)}<br>
      ${rationale ? `<b>Why:</b> ${sanitizeForHtml(rationale)}<br>` : ''}
      ${pausing ? `<b>${sanitizeForHtml(pausing)}</b><br>` : ''}

      <a href="${sanitizeForHtml(queueUrl)}">Review it in the moderation queue</a>
      or <a href="${sanitizeForHtml(mediaUrl)}">see the upload</a>.
    `,
  ).html;

  return {
    from: MODERATION_ALERT_FROM,
    to: ADMIN_EMAIL,
    subject: `Comment needs review: ${author} on ${title}`,
    text,
    html,
  };
}

/**
 * The email telling the site admin that an image is waiting in the moderation
 * queue, or null when it no longer is or was already announced. Same rules and
 * hourly cap as the others. It says whose image it is but doesn't include the
 * picture, which may be something nobody should open in their inbox.
 */
export async function buildImageModerationAlertEmail(
  path: string,
): Promise<SendMailOptions | null> {
  const { ADMIN_EMAIL, WEB_URL } = envSchema.parse(process.env);
  const [row] = await db
    .select({
      status: ImageModeration.status,
      imageType: ImageModeration.imageType,
      screenDecision: ImageModeration.screenDecision,
      screenAreas: ImageModeration.screenAreas,
      alertedAt: ImageModeration.alertedAt,
      owner: sql<
        string | null
      >`coalesce(${UploadRecord.title}, ${Channel.name}, ${Organization.name}, ${AppUser.username}::text)`,
    })
    .from(ImageModeration)
    .leftJoin(UploadRecord, eq(UploadRecord.id, ImageModeration.uploadRecordId))
    .leftJoin(Channel, eq(Channel.id, ImageModeration.channelId))
    .leftJoin(Organization, eq(Organization.id, ImageModeration.organizationId))
    .leftJoin(AppUser, eq(AppUser.id, ImageModeration.appUserId))
    .where(eq(ImageModeration.path, path))
    .limit(1);
  if (!row || row.status !== 'PENDING' || row.alertedAt) return null;
  const sentLastHour = await alertsSentLastHour(ImageModeration);
  if (sentLastHour >= MAX_MODERATION_ALERTS_PER_HOUR) return null;
  const claimed = await db
    .update(ImageModeration)
    .set({ alertedAt: new Date() })
    .where(
      and(eq(ImageModeration.path, path), isNull(ImageModeration.alertedAt)),
    )
    .returning({ path: ImageModeration.path });
  if (claimed.length === 0) return null;
  const pausing = pausingLine(sentLastHour);

  const kind = IMAGE_TYPE_LABELS[row.imageType] ?? 'Image';
  const owner = defangLinks(oneLine(row.owner || 'Untitled upload', 120));
  const areas = flaggedAreas(row.screenAreas, IMAGE_AREA_LABELS);
  const queueUrl = `${WEB_URL}/dashboard/admin/moderation?kind=images`;

  const text = [
    'An uploaded image needs a moderation review. It is public now.',
    '',
    `Image: ${kind}`,
    `Of: ${owner}`,
    `Screen: ${row.screenDecision}`,
    areas.length > 0 ? `Flagged areas: ${areas.join('; ')}` : null,
    pausing,
    '',
    `Review it at ${queueUrl}`,
  ]
    .filter((line) => line !== null)
    .join('\n');
  const html = emailHtml(
    'An image needs review',
    stripIndent`
      An uploaded image needs a moderation review. It is public now.

      <b>Image:</b> ${sanitizeForHtml(kind)}<br>
      <b>Of:</b> ${sanitizeForHtml(owner)}<br>
      <b>Screen:</b> ${sanitizeForHtml(row.screenDecision)}<br>
      ${areas.length > 0 ? `<b>Flagged areas:</b> ${sanitizeForHtml(areas.join('; '))}<br>` : ''}
      ${pausing ? `<b>${sanitizeForHtml(pausing)}</b><br>` : ''}

      <a href="${sanitizeForHtml(queueUrl)}">Review it in the moderation queue</a>.
    `,
  ).html;

  return {
    from: MODERATION_ALERT_FROM,
    to: ADMIN_EMAIL,
    subject: `Image needs review: ${kind} of ${owner}`,
    text,
    html,
  };
}
