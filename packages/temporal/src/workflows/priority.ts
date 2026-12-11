import { workflowInfo } from '@temporalio/workflow';

import { type Priority, toPriority } from '../queues';

/**
 * This workflow's own priority, for a child or activity that should run at
 * whatever priority its parent was started with (a reprocess stays a
 * reprocess, a user upload stays a user upload).
 */
export function inheritPriority(): Priority {
  return toPriority(workflowInfo().priority);
}
