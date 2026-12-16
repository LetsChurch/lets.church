import { and, eq, inArray } from 'drizzle-orm';
import { describe, expect, test, vi } from 'vitest';

import type { ModerationListInput } from '@/schemas/dashboard/moderation';

vi.hoisted(() => {
  process.env.DATABASE_URL ??= 'postgres://unused:unused@127.0.0.1:1/unused';
});

// Imported once the test DATABASE_URL is set.
const {
  AppUser,
  Channel,
  CommentModeration,
  db,
  UploadModeration,
  UploadRecord,
  UploadUserComment,
} = await import('@letschurch/db');
const { commentModerationFilters, moderationOrderBy, uploadModerationFilters } =
  await import('./moderation-filters');

type Input = Partial<ModerationListInput>;
const withDefaults = (input: Input): ModerationListInput => ({
  status: 'PENDING',
  page: 1,
  ...input,
});

function uploadQuery(input: Input) {
  const full = withDefaults(input);
  return db
    .select({ id: UploadModeration.uploadRecordId })
    .from(UploadModeration)
    .innerJoin(
      UploadRecord,
      eq(UploadRecord.id, UploadModeration.uploadRecordId),
    )
    .innerJoin(Channel, eq(Channel.id, UploadRecord.channelId))
    .where(uploadModerationFilters(full))
    .orderBy(...moderationOrderBy(UploadModeration, full));
}

function commentQuery(input: Input) {
  const full = withDefaults(input);
  return db
    .select({ id: CommentModeration.commentId })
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
    .innerJoin(Channel, eq(Channel.id, UploadRecord.channelId))
    .where(commentModerationFilters(full))
    .orderBy(...moderationOrderBy(CommentModeration, full));
}

describe('moderation filter SQL', () => {
  test('only leaves out deleted uploads when nothing is filtered', () => {
    const { sql, params } = uploadQuery({}).toSQL();
    expect(sql).toContain(
      'where "upload_record"."deleted_at" is null order by "upload_moderation"."screened_at" asc, "upload_moderation"."upload_record_id" asc',
    );
    expect(params).toEqual([]);
  });

  test('escapes LIKE wildcards and drops a leading @', () => {
    const { params } = uploadQuery({ q: '@100%_grace' }).toSQL();
    expect(params).toEqual(Array(3).fill('%100\\%\\_grace%'));
  });

  test('holds both queues to one channel', () => {
    const channel = crypto.randomUUID();
    for (const query of [uploadQuery({ channel }), commentQuery({ channel })]) {
      const { sql, params } = query.toSQL();
      expect(sql).toContain('"upload_record"."channel_id" = $1');
      expect(params).toEqual([channel]);
    }
  });

  test('lists reviewed items by when they last changed', () => {
    expect(commentQuery({ status: 'ACTIONED' }).toSQL().sql).toContain(
      'order by "comment_moderation"."updated_at" desc, "comment_moderation"."comment_id" asc',
    );
  });
});

const runDatabaseTests = process.env.RUN_DATABASE_INTEGRATION_TESTS === '1';

describe.skipIf(!runDatabaseTests)('moderation filters on Postgres', () => {
  test('match and order uploads and comments', async () => {
    const suffix = crypto.randomUUID();
    const now = new Date('2025-01-01T00:00:00.000Z');
    const [user] = await db
      .insert(AppUser)
      .values({ username: `mod-test-${suffix}`, updatedAt: now })
      .returning({ id: AppUser.id });
    const [channel] = await db
      .insert(Channel)
      .values({
        name: 'Moderation test',
        slug: `mod-test-${suffix}`,
        updatedAt: now,
      })
      .returning({ id: Channel.id });
    const specs = [
      {
        title: 'beta 100%',
        visibility: 'PUBLIC' as const,
        screenDecision: 'reject',
        allow: 0.1,
        areas: { prosperity: 0.9 },
        llm: { decision: 'allow', areas: ['scripture'] },
      },
      {
        title: 'Alpha 1000',
        visibility: 'UNLISTED' as const,
        screenDecision: 'review',
        allow: 0.5,
        areas: { prosperity: 0.1, scripture: 0.3 },
        llm: null,
      },
      {
        title: null,
        visibility: 'PRIVATE' as const,
        screenDecision: 'allow',
        allow: 0.9,
        areas: { prosperity: 0.05 },
        llm: null,
      },
    ];
    const uploadIds: string[] = [];
    const commentIds: string[] = [];
    try {
      for (const [index, spec] of specs.entries()) {
        const [upload] = await db
          .insert(UploadRecord)
          .values({
            title: spec.title,
            appUserId: user.id,
            license: 'STANDARD',
            channelId: channel.id,
            visibility: spec.visibility,
            variants: [],
            storageLocation: 'idrive',
            updatedAt: now,
          })
          .returning({ id: UploadRecord.id });
        uploadIds.push(upload.id);
        const [comment] = await db
          .insert(UploadUserComment)
          .values({
            authorId: user.id,
            uploadRecordId: upload.id,
            text: `comment number ${index}`,
            updatedAt: now,
          })
          .returning({ id: UploadUserComment.id });
        commentIds.push(comment.id);
        const verdict = {
          status: 'PENDING' as const,
          policyVersion: 'test',
          screenModel: 'test',
          screenDecision: spec.screenDecision,
          screenDecisionProbabilities: { allow: spec.allow },
          screenAreas: spec.areas as Record<string, number>,
          screenedAt: new Date(now.getTime() + index * 1000),
          llmDecision: spec.llm?.decision,
          llmAreas: spec.llm?.areas,
          llmJudgedAt: spec.llm ? now : null,
          updatedAt: now,
        };
        await db
          .insert(UploadModeration)
          .values({ ...verdict, uploadRecordId: upload.id, screenChunks: 1 });
        await db
          .insert(CommentModeration)
          .values({ ...verdict, commentId: comment.id });
      }

      // Indexes into `specs`, in order. Every query is held to this test's
      // own channel.
      const uploads = async (input: Input) =>
        (await uploadQuery(input))
          .map((row) => uploadIds.indexOf(row.id))
          .filter((index) => index >= 0);
      const comments = async (input: Input) =>
        (await commentQuery(input))
          .map((row) => commentIds.indexOf(row.id))
          .filter((index) => index >= 0);

      for (const list of [uploads, comments]) {
        expect(await list({})).toEqual([0, 1, 2]);
        expect(await list({ screen: 'review' })).toEqual([1]);
        expect(await list({ llm: 'allow' })).toEqual([0]);
        expect(await list({ llm: 'none' })).toEqual([1, 2]);
        // From the screen's score, not the ones too low to show.
        expect(await list({ area: 'prosperity' })).toEqual([0]);
        // From either the second opinion or the screen.
        expect(await list({ area: 'scripture' })).toEqual([0, 1]);
        expect(await list({ channel: channel.id })).toEqual([0, 1, 2]);
        expect(await list({ channel: crypto.randomUUID() })).toEqual([]);
        expect(await list({ q: '100%' })).toEqual([0]);
        expect(await list({ q: `@mod-test-${suffix}` })).toEqual([0, 1, 2]);
        expect(await list({ q: 'alpha', screen: 'reject' })).toEqual([]);
        // Untitled uploads go last either way.
        expect(await list({ sort: 'title', dir: 'asc' })).toEqual([1, 0, 2]);
        expect(await list({ sort: 'title', dir: 'desc' })).toEqual([0, 1, 2]);
        expect(await list({ sort: 'screen', dir: 'asc' })).toEqual([2, 1, 0]);
        expect(await list({ sort: 'screenedAt', dir: 'desc' })).toEqual([
          2, 1, 0,
        ]);
      }
      expect(await uploads({ visibility: 'UNLISTED' })).toEqual([1]);
      expect(await comments({ q: 'number 2' })).toEqual([2]);
    } finally {
      if (commentIds.length > 0) {
        await db
          .delete(UploadUserComment)
          .where(inArray(UploadUserComment.id, commentIds));
      }
      if (uploadIds.length > 0) {
        await db
          .delete(UploadRecord)
          .where(
            and(
              inArray(UploadRecord.id, uploadIds),
              eq(UploadRecord.channelId, channel.id),
            ),
          );
      }
      await db.delete(Channel).where(eq(Channel.id, channel.id));
      await db.delete(AppUser).where(eq(AppUser.id, user.id));
    }
  });
});
