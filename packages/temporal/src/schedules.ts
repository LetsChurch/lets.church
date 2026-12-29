import type { Client, ScheduleSpec } from '@temporalio/client';

import { BACKGROUND_QUEUE } from './queues';
import logger from './util/logger';
import type * as backgroundWorkflows from './workflows/background';

const moduleLogger = logger.child({ module: 'temporal/schedules' });

type ScheduleDefinition = {
  scheduleId: string;
  workflowType: keyof typeof backgroundWorkflows & `${string}Workflow`;
  spec: ScheduleSpec;
};

/**
 * Fixed, app-wide schedules. These are the source of truth: the background
 * worker reconciles Temporal against this list on every boot, so adding or
 * changing a schedule ships with the code. Per-import-source schedules are
 * managed separately (startImportSourceScheduler in the web app).
 */
export const SCHEDULES: ScheduleDefinition[] = [
  {
    scheduleId: 'update-daily-salt',
    workflowType: 'updateDailySaltWorkflow',
    spec: { cronExpressions: ['@daily'] },
  },
  {
    scheduleId: 'update-upload-scores',
    workflowType: 'updateUploadScoresWorkflow',
    spec: { intervals: [{ every: '5m' }] },
  },
  {
    scheduleId: 'update-comment-scores',
    workflowType: 'updateCommentScoresWorkflow',
    spec: { intervals: [{ every: '5m' }] },
  },
  {
    scheduleId: 'prune-notifications',
    workflowType: 'pruneNotificationsWorkflow',
    spec: { cronExpressions: ['@daily'] },
  },
  {
    // 3:00 Eastern: whatever the per-account listmonk syncs missed.
    scheduleId: 'reconcile-listmonk-users',
    workflowType: 'reconcileListmonkUsersWorkflow',
    spec: { cronExpressions: ['0 3 * * *'], timezone: 'America/New_York' },
  },
  {
    // Uploads from the public API / mirror extension whose file was never
    // finished, and expired API idempotency records.
    scheduleId: 'sweep-abandoned-uploads',
    workflowType: 'sweepAbandonedUploadsWorkflow',
    spec: { intervals: [{ every: '1h' }] },
  },
  {
    // Mondays 13:00 UTC: morning in the US.
    scheduleId: 'org-channel-link-digest',
    workflowType: 'organizationChannelLinkDigestWorkflow',
    spec: { cronExpressions: ['0 13 * * 1'] },
  },
  {
    // 8:00 Eastern: the admin's digest of yesterday's gifts.
    scheduleId: 'donation-admin-digest',
    workflowType: 'donationAdminDigestWorkflow',
    spec: { cronExpressions: ['0 8 * * *'], timezone: 'America/New_York' },
  },
  {
    // 9:00 Eastern: yesterday's numbers, as Metabase's daily email had them.
    scheduleId: 'site-digest',
    workflowType: 'siteDigestWorkflow',
    spec: { cronExpressions: ['0 9 * * *'], timezone: 'America/New_York' },
  },
  {
    // January 8, 15:00 UTC: last year's statements, after late-December bank
    // payments have settled. Start donationYearEndStatementsWorkflow by hand
    // with { year } to retry failures or backfill a year.
    scheduleId: 'donation-year-end-statements',
    workflowType: 'donationYearEndStatementsWorkflow',
    spec: { cronExpressions: ['0 15 8 1 *'] },
  },
];

function isNamedError(err: unknown, name: string) {
  return err instanceof Error && err.name === name;
}

/**
 * Create each schedule that is missing and bring existing ones in line with
 * their definition. Idempotent and safe to run concurrently from every worker
 * replica: a create that loses the race is treated as success, and pause state
 * set by an operator is preserved. Failures are logged rather than thrown so a
 * Temporal hiccup can't keep the worker from starting; the next boot retries.
 */
export async function ensureSchedules(client: Client) {
  for (const { scheduleId, workflowType, spec } of SCHEDULES) {
    // No `priority`: the SDK's schedule actions don't take one, so scheduled
    // runs start at Temporal's default, which is PRIORITY_SYSTEM. Their
    // children inherit it (inheritPriority()).
    const action = {
      type: 'startWorkflow' as const,
      workflowType,
      args: [],
      taskQueue: BACKGROUND_QUEUE,
      workflowId: scheduleId,
    };

    try {
      try {
        await client.schedule.getHandle(scheduleId).update((previous) => ({
          ...previous,
          spec,
          action,
        }));
        moduleLogger.info({ context: { scheduleId } }, 'Schedule up to date');
        continue;
      } catch (err) {
        if (!isNamedError(err, 'ScheduleNotFoundError')) throw err;
      }

      try {
        await client.schedule.create({ scheduleId, spec, action });
        moduleLogger.info({ context: { scheduleId } }, 'Schedule created');
      } catch (err) {
        if (!isNamedError(err, 'ScheduleAlreadyRunning')) throw err;
        moduleLogger.info(
          { context: { scheduleId } },
          'Schedule created concurrently by another worker',
        );
      }
    } catch (err) {
      moduleLogger.error(
        {
          err: err instanceof Error ? err : new Error(String(err)),
          context: { scheduleId },
        },
        'Failed to ensure schedule',
      );
    }
  }
}
