import { useMutation } from '@tanstack/react-query';
import { useEffect, useRef } from 'react';

import { useTRPC } from '@/trpc/react';

/**
 * Tell channel analytics which search results are on screen: each list once, as
 * it's shown. `searchLogId` is the search they all belong to.
 */
export function useRecordShownResults(
  lists: ReadonlyArray<{ receipt: string | null }> | undefined,
  searchLogId: string | null,
) {
  const trpc = useTRPC();
  const { mutate } = useMutation(trpc.search.recordShown.mutationOptions());
  const sent = useRef(new Set<string>());
  useEffect(() => {
    if (!searchLogId) return;
    for (const { receipt } of lists ?? []) {
      if (!receipt || sent.current.has(receipt)) continue;
      sent.current.add(receipt);
      mutate({ searchLogId, receipt });
    }
  }, [lists, searchLogId, mutate]);
}
