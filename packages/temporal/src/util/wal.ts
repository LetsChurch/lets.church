// A WAL file name is 24 hex digits: timeline (8), then the log id (8) and the
// segment within it (8). A log id spans 4 GiB, so the absolute segment number
// is logId * (4 GiB / segmentBytes) + segment.
function walSegmentNumber(fileName: string, segmentBytes: number): number {
  if (!/^[0-9A-F]{24}$/i.test(fileName)) {
    throw new Error(`Not a WAL file name: ${fileName}`);
  }
  const logId = Number.parseInt(fileName.slice(8, 16), 16);
  const segment = Number.parseInt(fileName.slice(16, 24), 16);
  return logId * (0x1_0000_0000 / segmentBytes) + segment;
}

/**
 * Bytes of WAL between the last archived segment and the one being written,
 * which Postgres has to keep on disk until the archiver ships them. Counts
 * whole segments, so it's at most one segment off. With nothing archived yet,
 * counts everything up to the current segment.
 */
export function walArchiveLagBytes(
  currentWal: string,
  lastArchivedWal: string | null,
  segmentBytes: number,
): number {
  const current = walSegmentNumber(currentWal, segmentBytes);
  // Besides segments, the archiver ships backup labels and partial segments
  // (`<segment>.<offset>.backup`, `<segment>.partial`), named after a segment,
  // and timeline `.history` files, which aren't. A history file says nothing
  // about the backlog, and the next segment archived replaces it.
  const archivedSegment = lastArchivedWal?.match(/^[0-9A-F]{24}/i)?.[0];
  if (lastArchivedWal && !archivedSegment) {
    return 0;
  }
  const archived = archivedSegment
    ? walSegmentNumber(archivedSegment, segmentBytes)
    : 0;
  return Math.max(0, current - archived - 1) * segmentBytes;
}
