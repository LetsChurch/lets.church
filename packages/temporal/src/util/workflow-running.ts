import { client } from '../client';
import { UPLOAD_ID_KEY } from '../search-attributes';
import {
  makeProcessMediaWorkflowId,
  makeReprocessUploadWorkflowId,
} from '../workflow-ids';

export async function isWorkflowRunning(id: string): Promise<boolean> {
  try {
    const { status } = await (await client).workflow.getHandle(id).describe();
    return status.name === 'RUNNING';
  } catch (err) {
    if (err instanceof Error && err.name === 'WorkflowNotFoundError') {
      return false;
    }
    throw err;
  }
}

/** Ask a workflow to stop, if it's running, without waiting until it has. */
export async function cancelWorkflow(id: string): Promise<void> {
  try {
    await (await client).workflow.getHandle(id).cancel();
  } catch (err) {
    if (!(err instanceof Error && err.name === 'WorkflowNotFoundError')) {
      throw err;
    }
  }
}

/** Whether a file the upload had before is still being processed. */
export async function isOtherFileProcessing(
  uploadRecordId: string,
  /** The workflow processing the current file. */
  workflowId: string | undefined,
): Promise<boolean> {
  const { count } = await (
    await client
  ).workflow.count(
    `${UPLOAD_ID_KEY.name} = '${uploadRecordId}' AND ExecutionStatus = 'Running' AND WorkflowType = 'processMediaWorkflow' AND WorkflowId != '${workflowId}'`,
  );
  return count > 0;
}

/**
 * Whether the pipeline is working on the upload, from being queued until its
 * annotations and summary are done. The upload's own timestamps can't say:
 * they miss the queue and the LLM steps, and a cancelled run leaves them as if
 * it were still going. The known ids are asked for directly, because
 * visibility lags a fresh start.
 */
export async function isUploadProcessing(
  uploadRecordId: string,
  s3UploadKey: string,
): Promise<boolean> {
  for (const id of [
    makeProcessMediaWorkflowId(s3UploadKey),
    makeReprocessUploadWorkflowId(uploadRecordId),
  ]) {
    if (await isWorkflowRunning(id)) return true;
  }
  const { count } = await (
    await client
  ).workflow.count(
    `${UPLOAD_ID_KEY.name} = '${uploadRecordId}' AND ExecutionStatus = 'Running' AND WorkflowType = 'processMediaWorkflow'`,
  );
  return count > 0;
}
