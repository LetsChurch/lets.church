/**
 * Most of a failed child process's error is its output: execa puts the whole
 * stderr in the message. ffmpeg on a damaged file can log megabytes of decode
 * errors, and an activity failure over Temporal's payload limit (2 MB) can't
 * be reported properly (it loses its message and its retries). Keep the first
 * line, the error lines, and the end of stderr instead.
 */
const MAX_TAIL_LINES = 30;
const MAX_TAIL_CHARS = 4_000;
const MAX_ERROR_LINES = 10;
const MAX_ERROR_CHARS = 2_000;

/**
 * Lines that say why the process failed. ffmpeg's cause can sit well above
 * the end of stderr: after a failure it still prints each output's summary
 * and the encoders' statistics, which fill the tail.
 */
const ERROR_LINE = /error|invalid|fail|fatal|cannot|unable|not supported/i;

/** Lines that never say why: per-frame logs, progress, segment opens. */
const NOISE_LINE = /Parsed_showinfo|^\s*frame=|Opening '[^']*' for writing/;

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
  const lines = String(stderr ?? '')
    // Progress updates end in a carriage return, not a newline.
    .split(/\r\n|\r|\n/)
    .filter((line) => line.trim() && !NOISE_LINE.test(line));
  const tailLines = lastLines(lines.slice(-MAX_TAIL_LINES), MAX_TAIL_CHARS);

  // Error lines above the tail, the latest of each kind (a damaged file
  // repeats the same decode error with a different number each time).
  const inTail = new Set(tailLines);
  const errorsByKind = new Map<string, string>();
  for (const line of lines.slice(0, lines.length - tailLines.length)) {
    if (!ERROR_LINE.test(line) || inTail.has(line)) continue;
    const kind = line.replace(/0x[0-9a-f]+|\d+/gi, '#');
    errorsByKind.delete(kind);
    errorsByKind.set(kind, line);
  }
  const errors = lastLines(
    [...errorsByKind.values()].slice(-MAX_ERROR_LINES),
    MAX_ERROR_CHARS,
  ).join('\n');
  const tail = tailLines.join('\n');

  const headline = shortMessage ?? err.message.split('\n', 1)[0] ?? 'failed';
  return new Error(
    [headline, errors && `${errors}\n…`, tail].filter(Boolean).join('\n'),
  );
}

/**
 * The last lines that fit in `maxChars`, whole, so the report never starts
 * partway through a line. A single line longer than that is cut at its start.
 */
function lastLines(lines: Array<string>, maxChars: number): Array<string> {
  const kept: Array<string> = [];
  let length = 0;
  for (const line of [...lines].reverse()) {
    length += line.length + (kept.length > 0 ? 1 : 0);
    if (length > maxChars) {
      if (kept.length === 0) kept.push(line.slice(-maxChars));
      break;
    }
    kept.push(line);
  }
  return kept.reverse();
}
