/**
 * How long after signing in, or re-authenticating, a session may change how
 * the account signs in (factors, password, email, API keys) without proving
 * who it is again. Short, so a session left open or stolen can't add a way in
 * its owner doesn't hold.
 */
export const REAUTH_WINDOW_MS = 10 * 60 * 1000;

/** What a sensitive procedure returns to a stale session; see ReauthModal. */
export const REAUTH_REQUIRED = {
  error: 'Confirm it’s you to continue.',
  reauthRequired: true as const,
};

export function isRecentlyAuthenticated(
  session: { authenticatedAt: Date },
  now = Date.now(),
) {
  return now - session.authenticatedAt.getTime() < REAUTH_WINDOW_MS;
}
