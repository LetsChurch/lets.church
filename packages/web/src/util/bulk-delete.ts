export type BulkDeleteOutcome = {
  /** Uploads whose delete started. */
  deletedIds: string[];
  /** Uploads whose delete failed to start; they stay selected to retry. */
  failedIds: string[];
  /** The first failure's message, to show the user. */
  firstError: string | undefined;
};

/**
 * Sort the results of deleting several uploads at once. The deletes run
 * independently, so one failing doesn't undo the others: the page still needs
 * to show which went and which didn't.
 */
export function summarizeBulkDelete(
  uploadIds: readonly string[],
  results: ReadonlyArray<PromiseSettledResult<unknown>>,
): BulkDeleteOutcome {
  const deletedIds: string[] = [];
  const failedIds: string[] = [];
  let firstError: string | undefined;

  results.forEach((result, index) => {
    const uploadId = uploadIds[index]!;
    if (result.status === 'fulfilled') {
      deletedIds.push(uploadId);
    } else {
      failedIds.push(uploadId);
      firstError ??=
        result.reason instanceof Error
          ? result.reason.message
          : String(result.reason);
    }
  });

  return { deletedIds, failedIds, firstError };
}

/** The notification for a bulk delete, or null when nothing was attempted. */
export function bulkDeleteMessage({
  deletedIds,
  failedIds,
  firstError,
}: BulkDeleteOutcome): { ok: boolean; message: string } | null {
  const plural = (n: number) => `${n} upload${n === 1 ? '' : 's'}`;

  if (failedIds.length === 0) {
    if (deletedIds.length === 0) return null;
    return { ok: true, message: `Deleting ${plural(deletedIds.length)}.` };
  }

  const reason = firstError ? ` ${firstError}` : '';
  if (deletedIds.length === 0) {
    return {
      ok: false,
      message: `Couldn't delete ${plural(failedIds.length)}.${reason}`,
    };
  }
  return {
    ok: false,
    message: `Deleting ${plural(deletedIds.length)}, but couldn't delete ${plural(failedIds.length)} (still selected).${reason}`,
  };
}
