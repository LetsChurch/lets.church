/**
 * Most of a failed child process's error is its output: execa puts the whole
 * stderr in the message. ffmpeg on a damaged file can log megabytes of decode
 * errors, and an activity failure over Temporal's payload limit (2 MB) can't
 * be reported at all: the attempt then only ends at its heartbeat timeout,
 * with no error. Keep the first line and the end of stderr instead.
 */
const MAX_TAIL_LINES = 30;
const MAX_TAIL_CHARS = 4_000;

type ProcessError = Error & {
  shortMessage?: string;
  stderr?: unknown;
  isCanceled?: boolean;
};

export function compactProcessError(err: unknown): unknown {
  if (!(err instanceof Error) || !('stderr' in err)) return err;
  const { shortMessage, stderr, isCanceled } = err as ProcessError;
  // Cancellation is reported as such, not with this error.
  if (isCanceled) return err;
  const tail = String(stderr ?? '')
    .split('\n')
    // Per-frame logs (showinfo) and progress lines say nothing about why.
    .filter((line) => line.trim() && !/Parsed_showinfo|^frame=/.test(line))
    .slice(-MAX_TAIL_LINES)
    .join('\n')
    .slice(-MAX_TAIL_CHARS);
  const headline = shortMessage ?? err.message.split('\n', 1)[0] ?? 'failed';
  return new Error(tail ? `${headline}\n${tail}` : headline);
}
