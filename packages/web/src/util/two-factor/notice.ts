import { db } from '@letschurch/db';
import { emailHtml, sanitizeForHtml } from '@letschurch/temporal/util/email';
import { encryptPayload } from '@letschurch/util/server/encrypted-payload';
import { stripIndent } from 'proper-tags';
import { z } from 'zod';

import { sendEmail } from '@/temporal';
import logger from '@/util/logger';

const moduleLogger = logger.child({ module: 'util/two-factor/notice' });

const { WEB_URL } = z.object({ WEB_URL: z.string() }).parse(process.env);

export type TwoFactorChange =
  | 'totp-added'
  | 'totp-removed'
  | 'passkey-added'
  | 'passkey-removed'
  | 'recovery-codes-replaced'
  | 'recovery-code-used'
  | 'reset-by-admin';

const SENTENCES: Record<TwoFactorChange, () => string> = {
  'totp-added': () => 'An authenticator app was added to your account.',
  'totp-removed': () => 'The authenticator app was removed from your account.',
  // Passkey names are left out: whoever holds the session chooses them, and
  // could word one to make this alert read as reassurance.
  'passkey-added': () => 'A passkey was added to your account.',
  'passkey-removed': () => 'A passkey was removed from your account.',
  'recovery-codes-replaced': () =>
    'New recovery codes were made for your account. The old ones no longer work.',
  'recovery-code-used': () =>
    'A recovery code was used to sign in to your account.',
  'reset-by-admin': () =>
    'At your request, a Let’s Church administrator turned off two-factor authentication for your account and signed it out everywhere.',
};

export function generateTwoFactorNotice(input: {
  change: TwoFactorChange;
  username: string;
}) {
  const securityUrl = `${WEB_URL}/dashboard/account/security`;
  const sentence = SENTENCES[input.change]();
  const text = stripIndent`
    Hi ${input.username},

    ${sentence}

    If this was you, there's nothing more to do. If it wasn't, sign in, review your two-factor settings, and change your password:

    ${securityUrl}

    In Christ,
    The Let's Church team
  `;
  const html = emailHtml(
    'Account security change',
    stripIndent`
      <p>Hi <b>${sanitizeForHtml(input.username)}</b>,</p>

      <p>${sanitizeForHtml(sentence)}</p>

      <p>If this was you, there's nothing more to do. If it wasn't, sign in, review your two-factor settings, and change your password:</p>

      <p><a href="${sanitizeForHtml(securityUrl)}" target="_blank" rel="noopener noreferrer" style="background-color: #3f46c8; border-radius: 6px; color: #ffffff; display: inline-block; font-weight: 600; padding: 12px 20px; text-decoration: none;">Review security settings</a></p>

      <p>In Christ,<br>The Let's Church team</p>
    `,
  ).html;
  return {
    subject: "Your Let's Church sign-in settings changed",
    text,
    html,
  };
}

/**
 * Emails the account's verified addresses about a two-factor change, so one
 * made from a stolen session doesn't go unnoticed. Best effort: a failure
 * is logged, never surfaced, so it can't undo or block the change.
 */
export async function sendTwoFactorNotice(input: {
  appUserId: string;
  change: TwoFactorChange;
}) {
  const logFailure = (error: unknown) =>
    moduleLogger.error(
      {
        appUserId: input.appUserId,
        err: error instanceof Error ? error : new Error(String(error)),
      },
      'Two-factor notice email could not be sent',
    );
  let user;
  try {
    user = await db.query.AppUser.findFirst({
      where: (t, { eq }) => eq(t.id, input.appUserId),
      columns: { username: true },
      with: {
        emails: {
          columns: { email: true },
          where: (t, { isNotNull }) => isNotNull(t.verifiedAt),
        },
      },
    });
  } catch (error) {
    logFailure(error);
    return;
  }
  if (!user) return;
  // Every verified address, so the alert reaches the owner whichever of
  // them they watch; each is tried on its own. The workflow id is stored in
  // plaintext, so it numbers the addresses instead of naming them.
  const sentAt = Date.now();
  for (const [index, { email: to }] of user.emails.entries()) {
    try {
      const email = {
        from: 'hello@lets.church',
        to,
        ...generateTwoFactorNotice({
          change: input.change,
          username: user.username,
        }),
      };
      await sendEmail(
        `two-factor-notice:${input.change}:${input.appUserId}:${sentAt}:${index}`,
        { kind: 'encrypted', payload: encryptPayload(JSON.stringify(email)) },
      );
    } catch (error) {
      logFailure(error);
    }
  }
}
