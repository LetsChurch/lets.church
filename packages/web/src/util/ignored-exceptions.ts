import type { CaptureResult } from 'posthog-js';

// Exceptions that aren't bugs and carry no actionable detail. Only the
// top-level exception is checked, and each pattern is narrow, so permission
// errors from share/clipboard and other failed fetches are still reported.
const IGNORED = [
  // A play() rejected by autoplay policy (NotAllowedError) or interrupted by
  // pause() (AbortError), mostly from the media element's own autoplay.
  /^(NotAllowedError|AbortError): .*\b(play|pause)\b/i,
  // A cross-origin script (in practice a browser extension) whose details the
  // browser hides.
  /^Script error\.$/,
  // Safari's wording for a fetch we aborted ourselves. tRPC aborts a streamed
  // answer's request once it has ended, and older Safari then rejects promises
  // inside the stream that nothing can catch.
  /^AbortError: Fetch is aborted$/,
  // Embedded browsers built on CefSharp, such as the link scanner in Outlook.
  /Object Not Found Matching Id:\d+, MethodName:\w+, ParamCount:\d+/,
];

export function isIgnoredException(
  event: Pick<CaptureResult, 'event' | 'properties'>,
): boolean {
  if (event.event !== '$exception') return false;
  const list = event.properties.$exception_list as
    | { type?: string; value?: string }[]
    | undefined;
  const value = list?.[0]?.value ?? '';
  return IGNORED.some((pattern) => pattern.test(value));
}
