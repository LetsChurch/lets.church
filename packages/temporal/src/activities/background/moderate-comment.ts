import {
  Channel,
  CommentModeration,
  db,
  UploadRecord,
  UploadUserComment,
} from '@letschurch/db';
import {
  and,
  eq,
  isNotNull,
  isNull,
  lt,
  notExists,
  or,
  sql,
} from 'drizzle-orm';

import { whileHeartbeating } from '../../util/heartbeat';
import { isJevConfigured, JEV_MODEL_ID } from '../../util/jev';
import {
  createChatCompletionTracked,
  MODERATION_MODEL,
  SUMMARY_FALLBACK_MODEL,
} from '../../util/llm';
import logger from '../../util/logger';
import {
  COMMENT_MODERATION_JUDGE_SYSTEM_PROMPT,
  COMMENT_POLICY_VERSION,
  commentModerationJudgeUserContent,
  isFlagged,
  jevCommentModerationQuestions,
  jevCommentState,
  type ModerationComment,
  parseModerationJudgement,
} from '../../util/moderation-policy';
import {
  JUDGEMENT_PARSE_FAILED,
  rethrowJevFailure,
  rethrowPersistentParseFailure,
  screenWithJev,
} from './moderate-upload';

const moduleLogger = logger.child({
  module: 'temporal/activities/background/moderate-comment',
});

// Comments are at most 5,000 characters; the reply context is trimmed so a
// long parent can't crowd out the comment itself.
const MAX_REPLY_CONTEXT_CHARS = 1_000;
const MAX_TITLE_CHARS = 500;

type LoadedComment = {
  comment: ModerationComment;
  uploadRecordId: string;
  hidden: boolean;
};

async function loadComment(commentId: string): Promise<LoadedComment | null> {
  const [row] = await db
    .select({
      text: UploadUserComment.text,
      hiddenAt: UploadUserComment.hiddenAt,
      replyingToId: UploadUserComment.replyingToId,
      uploadRecordId: UploadUserComment.uploadRecordId,
      title: UploadRecord.title,
      uploadDeletedAt: UploadRecord.deletedAt,
      channel: Channel.name,
    })
    .from(UploadUserComment)
    .innerJoin(
      UploadRecord,
      eq(UploadRecord.id, UploadUserComment.uploadRecordId),
    )
    .innerJoin(Channel, eq(Channel.id, UploadRecord.channelId))
    .where(eq(UploadUserComment.id, commentId));
  if (!row || row.uploadDeletedAt) return null;
  const parent = row.replyingToId
    ? await db
        .select({ text: UploadUserComment.text })
        .from(UploadUserComment)
        .where(eq(UploadUserComment.id, row.replyingToId))
        .then((r) => r[0])
    : undefined;
  return {
    comment: {
      text: row.text,
      upload: {
        title: row.title?.slice(0, MAX_TITLE_CHARS) ?? null,
        channel: row.channel,
      },
      inReplyTo: parent ? parent.text.slice(0, MAX_REPLY_CONTEXT_CHARS) : null,
    },
    uploadRecordId: row.uploadRecordId,
    hidden: row.hiddenAt !== null,
  };
}

export type ScreenCommentOptions = {
  /**
   * Screen again from scratch, replacing the stored screen, the second
   * opinion and any admin review. Set by the admin "Re-screen" action.
   */
  force?: boolean;
};

export type ScreenCommentModerationResult =
  | { outcome: 'skipped'; reason: string }
  | { outcome: 'unchanged'; needsJudgement: boolean }
  | { outcome: 'screened'; flagged: boolean; needsJudgement: boolean };

/**
 * Screen one comment with Jev against the comment policy and store it in
 * comment_moderation: CLEAR, or PENDING for an admin when flagged. Comments
 * can't be edited, so a comment the current policy already screened is left
 * alone unless forced; an automatic re-screen of one screened under an older
 * policy refreshes the screen but keeps an admin's review.
 */
export async function screenComment(
  commentId: string,
  { force = false }: ScreenCommentOptions,
): Promise<ScreenCommentModerationResult> {
  if (!isJevConfigured()) {
    moduleLogger.warn('TYPESAFE_AI_API_KEY is not set; skipping screen');
    return { outcome: 'skipped', reason: 'jev-not-configured' };
  }
  const startedAt = new Date();
  const loaded = await loadComment(commentId);
  if (!loaded) return { outcome: 'skipped', reason: 'comment-missing' };

  const existing = await db
    .select({
      status: CommentModeration.status,
      policyVersion: CommentModeration.policyVersion,
      reviewedAt: CommentModeration.reviewedAt,
      llmJudgedAt: CommentModeration.llmJudgedAt,
    })
    .from(CommentModeration)
    .where(eq(CommentModeration.commentId, commentId))
    .then((r) => r[0]);
  if (!force && existing?.policyVersion === COMMENT_POLICY_VERSION) {
    return {
      outcome: 'unchanged',
      needsJudgement: existing.status === 'PENDING' && !existing.llmJudgedAt,
    };
  }

  let result;
  try {
    result = await screenWithJev({
      activity: 'screenCommentModeration',
      uploadRecordId: loaded.uploadRecordId,
      state: jevCommentState(loaded.comment),
      questions: jevCommentModerationQuestions(),
    });
  } catch (error) {
    rethrowJevFailure(error);
  }
  const flagged = isFlagged(result);
  const now = new Date();
  const screenValues = {
    policyVersion: COMMENT_POLICY_VERSION,
    screenModel: JEV_MODEL_ID,
    screenDecision: result.decision,
    screenDecisionProbabilities: result.decisionProbabilities,
    screenAreas: result.areas,
    screenedAt: startedAt,
    updatedAt: now,
  };
  // Never replace a screen that started after this one.
  const noNewerScreen = or(
    isNull(CommentModeration.screenedAt),
    lt(CommentModeration.screenedAt, startedAt),
  );

  // A hidden comment was hidden by an admin's decision, even if it has since
  // been reopened: an automatic screen mustn't clear it out of the queue
  // while it stays hidden.
  if ((existing?.reviewedAt || loaded.hidden) && !force) {
    // The text can't have changed since the review: keep the admin's
    // decision and the second opinion it was made with.
    await db
      .update(CommentModeration)
      .set(screenValues)
      .where(and(eq(CommentModeration.commentId, commentId), noNewerScreen));
    return { outcome: 'screened', flagged, needsJudgement: false };
  }

  const values = {
    ...screenValues,
    // A hidden comment goes back to an admin even when the screen clears
    // it (an admin re-screen of one they hid): only an admin unhides.
    status:
      flagged || loaded.hidden ? ('PENDING' as const) : ('CLEAR' as const),
    llmModel: null,
    llmDecision: null,
    llmAreas: null,
    llmConfidence: null,
    llmRationale: null,
    llmJudgedAt: null,
    reviewedById: null,
    reviewedAt: null,
    reviewNote: null,
    // Out of the queue (or started over): tell the admin again next time.
    ...(force || !(flagged || loaded.hidden) ? { alertedAt: null } : {}),
  };
  const written = await db
    .insert(CommentModeration)
    .values({ commentId, ...values })
    .onConflictDoUpdate({
      target: CommentModeration.commentId,
      set: values,
      // An automatic screen doesn't replace a review an admin made while it
      // ran; no screen replaces a newer one.
      setWhere: force
        ? noNewerScreen
        : and(
            noNewerScreen,
            isNull(CommentModeration.reviewedAt),
            // Nor one an admin hid while it ran (hide, then reopen).
            notExists(
              db
                .select({ one: sql`1` })
                .from(UploadUserComment)
                .where(
                  and(
                    eq(UploadUserComment.id, commentId),
                    isNotNull(UploadUserComment.hiddenAt),
                  ),
                ),
            ),
          ),
    })
    .returning({ commentId: CommentModeration.commentId });
  if (written.length === 0) {
    return { outcome: 'screened', flagged, needsJudgement: false };
  }
  moduleLogger.info(
    { targetId: commentId },
    `Screened comment: decision=${result.decision} flagged=${flagged}`,
  );
  return {
    outcome: 'screened',
    flagged,
    needsJudgement: flagged || loaded.hidden,
  };
}

export default function screenCommentModeration(
  commentId: string,
  options: ScreenCommentOptions = {},
) {
  return whileHeartbeating(() => screenComment(commentId, options));
}

export type JudgeCommentModerationResult =
  | { outcome: 'skipped'; reason: string }
  | { outcome: 'judged'; decision: string };

/**
 * The LLM second opinion on a flagged comment (OpenAI Flex), attached to the
 * screen it was made for. Advisory: it never changes the status.
 */
export function judgeCommentModeration(
  commentId: string,
  options: { force?: boolean } = {},
): Promise<JudgeCommentModerationResult> {
  return whileHeartbeating(() => judgeComment(commentId, options));
}

async function judgeComment(
  commentId: string,
  { force = false }: { force?: boolean },
): Promise<JudgeCommentModerationResult> {
  const row = await db
    .select({
      screenedAt: CommentModeration.screenedAt,
      llmJudgedAt: CommentModeration.llmJudgedAt,
    })
    .from(CommentModeration)
    .where(eq(CommentModeration.commentId, commentId))
    .then((r) => r[0]);
  if (!row) return { outcome: 'skipped', reason: 'not-screened' };
  if (row.llmJudgedAt && !force) {
    return { outcome: 'skipped', reason: 'already-judged' };
  }
  const loaded = await loadComment(commentId);
  if (!loaded) return { outcome: 'skipped', reason: 'comment-missing' };

  const completion = await createChatCompletionTracked({
    tracking: {
      activity: 'judgeCommentModeration',
      uploadRecordId: loaded.uploadRecordId,
    },
    via: 'openai',
    model: MODERATION_MODEL,
    service_tier: 'flex',
    reasoning_effort: 'low',
    fallbackModel: SUMMARY_FALLBACK_MODEL,
    response_format: { type: 'json_object' },
    max_completion_tokens: 2048,
    messages: [
      { role: 'system', content: COMMENT_MODERATION_JUDGE_SYSTEM_PROMPT },
      {
        role: 'user',
        content: commentModerationJudgeUserContent(loaded.comment),
      },
    ],
    guards: (c) => {
      try {
        parseModerationJudgement(c.choices[0]?.message.content ?? '');
        return { outcome: 'success', errorMessage: null };
      } catch (error) {
        return {
          outcome: 'guard_parse_failed',
          errorMessage: `${JUDGEMENT_PARSE_FAILED} ${error instanceof Error ? error.message : String(error)}`,
        };
      }
    },
  }).catch(rethrowPersistentParseFailure);
  const judgement = parseModerationJudgement(
    completion.choices[0]?.message.content ?? '',
  );
  await db
    .update(CommentModeration)
    .set({
      llmModel: completion.model || MODERATION_MODEL,
      llmDecision: judgement.decision,
      llmAreas: judgement.areas,
      llmConfidence: judgement.confidence,
      llmRationale: judgement.rationale,
      llmJudgedAt: new Date(),
      updatedAt: new Date(),
    })
    .where(
      and(
        eq(CommentModeration.commentId, commentId),
        eq(CommentModeration.screenedAt, row.screenedAt),
      ),
    );
  return { outcome: 'judged', decision: judgement.decision };
}
