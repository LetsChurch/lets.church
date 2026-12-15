import { db } from '@letschurch/db';
import { getRequest } from '@tanstack/react-start/server';
import { TRPCError } from '@trpc/server';
import * as argon2 from 'argon2';
import QRCode from 'qrcode';
import { z } from 'zod';

import {
  authenticationResponseSchema,
  passkeyNameSchema,
  registrationResponseSchema,
  twoFactorCodeSchema,
} from '@/schemas/two-factor';
import logger from '@/util/logger';
import { clientNetwork } from '@/util/login-throttle';
import {
  consumeTokenBucketWithFallback,
  rateLimitIdentifier,
} from '@/util/rate-limit';
import { getClientIpAddress } from '@/util/request-ip';
import {
  allowCodeAttempt,
  confirmTotp,
  consumeRecoveryCode,
  dropRecoveryCodesIfUnused,
  getTwoFactorStatus,
  issueSession,
  removeTotp,
  replaceRecoveryCodes,
  startTotpSetup,
  TWO_FACTOR_RATE_LIMIT_MESSAGE,
  verifyTotp,
} from '@/util/two-factor';
import { parseTotpCode } from '@/util/two-factor/codes';
import { sendTwoFactorNotice } from '@/util/two-factor/notice';
import {
  listPasskeys,
  passkeyAuthenticationOptions,
  passkeyRegistrationOptions,
  registerPasskey,
  removePasskey,
  verifyPasskeyAuthentication,
} from '@/util/two-factor/passkeys';
import {
  clearPendingTwoFactor,
  getPendingTwoFactor,
} from '@/util/two-factor/pending';
import {
  isRecentlyAuthenticated,
  REAUTH_REQUIRED,
} from '@/util/two-factor/reauth-window';
import {
  markReauthenticated,
  signOutOtherSessions,
} from '@/util/two-factor/sessions';

import { anonProcedure, authProcedure } from '../trpc';

const moduleLogger = logger.child({ module: 'trpc/procedures/two-factor' });

const EXPIRED_MESSAGE = 'Your sign-in expired. Sign in again.';
const WRONG_CODE_MESSAGE = 'That code didn’t work. Check it and try again.';

const challengeInput = z.object({ challengeId: z.uuid() });

/**
 * Returned by a settings change when the session hasn't proved who it is
 * recently (`REAUTH_WINDOW_MS`). The panel asks the user to confirm with a
 * password, code or passkey (`reauthenticate*` below), then retries.
 */
type SessionContext = { session: { id: string; authenticatedAt: Date } };
const needsReauth = (ctx: SessionContext) =>
  !isRecentlyAuthenticated(ctx.session);

/** False for an account that is gone or banned: it may not sign in. */
async function maySignIn(appUserId: string) {
  const user = await db.query.AppUser.findFirst({
    where: (t, { eq }) => eq(t.id, appUserId),
    columns: { deletedAt: true, bannedAt: true },
  });
  return Boolean(user && !user.deletedAt && !user.bannedAt);
}

/**
 * The account a pending sign-in (lc-2fa cookie) is for, or null. The cookie
 * is stateless, so it's refused once the account record has changed since
 * it was issued: a password reset or change (which update `app_user`) ends
 * a sign-in that the old password started.
 */
async function pendingSignIn(): Promise<string | null> {
  const pending = await getPendingTwoFactor();
  if (!pending) return null;
  const user = await db.query.AppUser.findFirst({
    where: (t, { eq }) => eq(t.id, pending.appUserId),
    columns: { deletedAt: true, bannedAt: true, updatedAt: true },
  });
  if (!user || user.deletedAt || user.bannedAt) return null;
  // `iat` has whole seconds; allow the rest of the second it was issued in.
  if (user.updatedAt.getTime() >= pending.issuedAt + 1000) return null;
  return pending.appUserId;
}

/**
 * Checks a TOTP code or, failing the TOTP shape, a recovery code. Throttled
 * before anything is checked: TOTP codes per account and IP, recovery codes
 * (unguessable) per IP only, so draining the account bucket can't lock the
 * owner out (util/two-factor/index.ts).
 */
async function checkCode(
  appUserId: string,
  code: string,
): Promise<'ok' | 'recovery' | 'wrong' | 'throttled'> {
  const isTotp = parseTotpCode(code) !== null;
  if (
    !(await allowCodeAttempt(appUserId, getRequest().headers, {
      perAccount: isTotp,
    }))
  ) {
    return 'throttled';
  }
  if (isTotp) {
    return (await verifyTotp(appUserId, code)) ? 'ok' : 'wrong';
  }
  return (await consumeRecoveryCode(appUserId, code)) ? 'recovery' : 'wrong';
}

/** Makes recovery codes when the account has none left, else null. */
/**
 * The factor is already saved by now, so a failure here mustn't read as a
 * failed setup (the user might then delete it from their authenticator):
 * it's logged, and the panel offers to make codes.
 */
async function recoveryCodesIfNone(appUserId: string) {
  try {
    return await replaceRecoveryCodes(appUserId, { onlyIfNone: true });
  } catch (error) {
    moduleLogger.error(
      {
        appUserId,
        err: error instanceof Error ? error : new Error(String(error)),
      },
      'Factor added, but recovery codes could not be made',
    );
    return null;
  }
}

const VERIFIED_EMAIL_REQUIRED =
  'Confirm your email address before turning on two-factor authentication.';

/**
 * Second factors need a verified address. Proving an unverified address's
 * inbox is treated as a takeover that clears them (auth.ts), and change
 * notices only go to a verified address.
 */
async function hasVerifiedEmail(appUserId: string) {
  const email = await db.query.AppUserEmail.findFirst({
    where: (t, { and, eq, isNotNull }) =>
      and(eq(t.appUserId, appUserId), isNotNull(t.verifiedAt)),
    columns: { id: true },
  });
  return Boolean(email);
}

// Passkey sign-in options write a challenge row and need no account, so they
// are bounded per IP.
async function allowPasskeyOptions(headers: Headers) {
  const clientIp = getClientIpAddress(headers);
  // Requests without a client IP share one bucket rather than going
  // unthrottled: passkey sign-in options are anonymous and each stores a
  // challenge row.
  const network = clientIp
    ? rateLimitIdentifier(clientNetwork(clientIp))
    : 'unknown';
  const result = await consumeTokenBucketWithFallback({
    key: `two-factor:v1:passkey-options:ip:${network}`,
    capacity: 30,
    refillTokensPerSecond: 1 / 10,
    cost: 1,
  });
  return result.allowed;
}

/**
 * The second step of signing in, and passkey sign-in. Both run without a
 * session; the second step acts only for the account named by the pending
 * cookie the first step set (util/two-factor/pending.ts).
 */
export const twoFactorSignInProcedures = {
  getTwoFactorChallenge: anonProcedure.query(async () => {
    const appUserId = await pendingSignIn();
    if (!appUserId) return null;
    const status = await getTwoFactorStatus(appUserId);
    if (!status.enabled) return null;
    return {
      totp: status.totp,
      passkey: status.passkeys > 0,
      recoveryCodes: status.recoveryCodesRemaining > 0,
    };
  }),

  verifyTwoFactorCode: anonProcedure
    .input(z.object({ code: twoFactorCodeSchema }))
    .mutation(async ({ input }) => {
      const appUserId = await pendingSignIn();
      if (!appUserId) {
        return { error: EXPIRED_MESSAGE };
      }
      const result = await checkCode(appUserId, input.code);
      if (result === 'throttled') {
        return { error: TWO_FACTOR_RATE_LIMIT_MESSAGE };
      }
      if (result === 'wrong') {
        moduleLogger.warn({ appUserId }, 'Second factor code rejected');
        return { error: WRONG_CODE_MESSAGE };
      }
      await issueSession(appUserId);
      if (result === 'recovery') {
        await sendTwoFactorNotice({ appUserId, change: 'recovery-code-used' });
      }
      moduleLogger.info(
        { appUserId, context: { method: result } },
        'Signed in with second factor',
      );
      return { error: false as const, usedRecoveryCode: result === 'recovery' };
    }),

  twoFactorPasskeyOptions: anonProcedure.mutation(async () => {
    const appUserId = await pendingSignIn();
    if (!appUserId) {
      return { error: EXPIRED_MESSAGE };
    }
    if (!(await allowPasskeyOptions(getRequest().headers))) {
      return { error: TWO_FACTOR_RATE_LIMIT_MESSAGE };
    }
    const issued = await passkeyAuthenticationOptions(appUserId);
    if (!issued) return { error: 'This account has no passkeys.' };
    return { error: false as const, ...issued };
  }),

  verifyTwoFactorPasskey: anonProcedure
    .input(challengeInput.extend({ response: authenticationResponseSchema }))
    .mutation(async ({ input }) => {
      const appUserId = await pendingSignIn();
      if (!appUserId) {
        return { error: EXPIRED_MESSAGE };
      }
      const verified = await verifyPasskeyAuthentication({
        appUserId,
        challengeId: input.challengeId,
        response: input.response,
      });
      if (!verified) {
        return { error: 'That passkey couldn’t be verified. Try again.' };
      }
      await issueSession(appUserId);
      moduleLogger.info(
        { appUserId, context: { method: 'passkey' } },
        'Signed in with second factor',
      );
      return { error: false as const };
    }),

  cancelTwoFactor: anonProcedure.mutation(() => {
    clearPendingTwoFactor();
    return { ok: true };
  }),

  passkeySignInOptions: anonProcedure.mutation(async () => {
    if (!(await allowPasskeyOptions(getRequest().headers))) {
      return { error: TWO_FACTOR_RATE_LIMIT_MESSAGE };
    }
    const issued = await passkeyAuthenticationOptions(null);
    if (!issued) throw new Error('Passkey options unavailable');
    return { error: false as const, ...issued };
  }),

  // A user-verified passkey proves possession and a PIN or biometric, so it
  // signs in without a password or a further step.
  verifyPasskeySignIn: anonProcedure
    .input(challengeInput.extend({ response: authenticationResponseSchema }))
    .mutation(async ({ input }) => {
      const appUserId = await verifyPasskeyAuthentication({
        appUserId: null,
        challengeId: input.challengeId,
        response: input.response,
      });
      if (!appUserId) {
        return {
          error:
            'That passkey isn’t registered here, or it couldn’t be verified.',
        };
      }
      if (!(await maySignIn(appUserId))) {
        return { error: 'This account is not available.' };
      }
      await issueSession(appUserId);
      moduleLogger.info(
        { appUserId, context: { method: 'passkey' } },
        'Signed in with passkey',
      );
      return { error: false as const };
    }),
};

/** Two-factor settings for the signed-in account (account security page). */
export const twoFactorProcedures = {
  status: authProcedure.query(async ({ ctx }) => {
    const appUserId = ctx.session.appUserId;
    const [status, passkeys] = await Promise.all([
      getTwoFactorStatus(appUserId),
      listPasskeys(appUserId),
    ]);
    return { ...status, passkeyList: passkeys };
  }),

  startTotpSetup: authProcedure.mutation(async ({ ctx }) => {
    if (!(await hasVerifiedEmail(ctx.session.appUserId))) {
      return { error: VERIFIED_EMAIL_REQUIRED };
    }
    if (needsReauth(ctx)) return REAUTH_REQUIRED;
    const user = await db.query.AppUser.findFirst({
      where: (t, { eq }) => eq(t.id, ctx.session.appUserId),
      columns: { username: true },
    });
    if (!user) throw new TRPCError({ code: 'NOT_FOUND' });
    const setup = await startTotpSetup(ctx.session.appUserId, user.username);
    if (!setup) {
      return { error: 'An authenticator app is already set up.' };
    }
    return {
      error: false as const,
      secret: setup.secret,
      uri: setup.uri,
      qrCode: await QRCode.toDataURL(setup.uri, { margin: 1, width: 240 }),
    };
  }),

  confirmTotpSetup: authProcedure
    .input(z.object({ code: twoFactorCodeSchema }))
    .mutation(async ({ ctx, input }) => {
      const appUserId = ctx.session.appUserId;
      if (!(await hasVerifiedEmail(appUserId))) {
        return { error: VERIFIED_EMAIL_REQUIRED };
      }
      if (!(await allowCodeAttempt(appUserId, getRequest().headers))) {
        return { error: TWO_FACTOR_RATE_LIMIT_MESSAGE };
      }
      const wasEnabled = (await getTwoFactorStatus(appUserId)).enabled;
      if (!(await confirmTotp(appUserId, input.code))) {
        return { error: WRONG_CODE_MESSAGE };
      }
      if (!wasEnabled) await signOutOthers(appUserId, ctx.session.id);
      const recoveryCodes = await recoveryCodesIfNone(appUserId);
      await sendTwoFactorNotice({ appUserId, change: 'totp-added' });
      return { error: false as const, recoveryCodes };
    }),

  removeTotp: authProcedure.mutation(async ({ ctx }) => {
    const appUserId = ctx.session.appUserId;
    if (!(await getTwoFactorStatus(appUserId)).totp) {
      return { error: 'No authenticator app is set up.' };
    }
    if (needsReauth(ctx)) return REAUTH_REQUIRED;
    await removeTotp(appUserId);
    await dropRecoveryCodesIfUnused(appUserId);
    await sendTwoFactorNotice({ appUserId, change: 'totp-removed' });
    return { error: false as const };
  }),

  passkeyRegistrationOptions: authProcedure.mutation(async ({ ctx }) => {
    if (!(await hasVerifiedEmail(ctx.session.appUserId))) {
      return { error: VERIFIED_EMAIL_REQUIRED };
    }
    if (needsReauth(ctx)) return REAUTH_REQUIRED;
    const user = await db.query.AppUser.findFirst({
      where: (t, { eq }) => eq(t.id, ctx.session.appUserId),
      columns: { id: true, username: true, fullName: true },
    });
    if (!user) throw new TRPCError({ code: 'NOT_FOUND' });
    const issued = await passkeyRegistrationOptions(user);
    if (!issued) {
      return { error: 'Remove a passkey before adding another.' };
    }
    return { error: false as const, ...issued };
  }),

  registerPasskey: authProcedure
    .input(
      challengeInput.extend({
        response: registrationResponseSchema,
        name: passkeyNameSchema,
      }),
    )
    .mutation(async ({ ctx, input }) => {
      const appUserId = ctx.session.appUserId;
      if (!(await hasVerifiedEmail(appUserId))) {
        return { error: VERIFIED_EMAIL_REQUIRED };
      }
      const wasEnabled = (await getTwoFactorStatus(appUserId)).enabled;
      const registered = await registerPasskey({
        appUserId,
        challengeId: input.challengeId,
        response: input.response,
        name: input.name,
      });
      if (!registered) {
        return { error: 'That passkey couldn’t be added. Try again.' };
      }
      if (!wasEnabled) await signOutOthers(appUserId, ctx.session.id);
      const recoveryCodes = await recoveryCodesIfNone(appUserId);
      await sendTwoFactorNotice({
        appUserId,
        change: 'passkey-added',
      });
      return { error: false as const, recoveryCodes };
    }),

  removePasskey: authProcedure
    .input(z.object({ id: z.uuid() }))
    .mutation(async ({ ctx, input }) => {
      const appUserId = ctx.session.appUserId;
      if (needsReauth(ctx)) return REAUTH_REQUIRED;
      const removed = await removePasskey(appUserId, input.id);
      if (!removed) throw new TRPCError({ code: 'NOT_FOUND' });
      await dropRecoveryCodesIfUnused(appUserId);
      await sendTwoFactorNotice({
        appUserId,
        change: 'passkey-removed',
      });
      return { error: false as const };
    }),

  regenerateRecoveryCodes: authProcedure.mutation(async ({ ctx }) => {
    const appUserId = ctx.session.appUserId;
    const status = await getTwoFactorStatus(appUserId);
    if (!status.enabled) {
      return { error: 'Turn on two-factor authentication first.' };
    }
    if (needsReauth(ctx)) return REAUTH_REQUIRED;
    const recoveryCodes = (await replaceRecoveryCodes(appUserId))!;
    await sendTwoFactorNotice({
      appUserId,
      change: 'recovery-codes-replaced',
    });
    return { error: false as const, recoveryCodes };
  }),

  // --- Confirming it's you -----------------------------------------------
  //
  // Each of these, on success, marks the session as freshly authenticated
  // for REAUTH_WINDOW_MS. Signing in again works too (a new session starts
  // fresh): that's the way for an account with no password and no factor.

  reauthMethods: authProcedure.query(async ({ ctx }) => {
    const appUserId = ctx.session.appUserId;
    const [user, status] = await Promise.all([
      db.query.AppUser.findFirst({
        where: (t, { eq }) => eq(t.id, appUserId),
        columns: { password: true },
      }),
      getTwoFactorStatus(appUserId),
    ]);
    return {
      // With two-factor on, a factor is needed: the password alone would be
      // weaker than signing in.
      password: Boolean(user?.password) && !status.enabled,
      totp: status.totp,
      recoveryCodes: status.recoveryCodesRemaining > 0,
      passkey: status.passkeys > 0,
    };
  }),

  reauthenticate: authProcedure
    .input(
      z.discriminatedUnion('method', [
        z.object({
          method: z.literal('password'),
          password: z.string().min(1).max(1024),
        }),
        z.object({ method: z.literal('code'), code: twoFactorCodeSchema }),
      ]),
    )
    .mutation(async ({ ctx, input }) => {
      const appUserId = ctx.session.appUserId;
      if (input.method === 'password') {
        if ((await getTwoFactorStatus(appUserId)).enabled) {
          return {
            error:
              'Confirm with your authenticator app, a passkey or a recovery code.',
          };
        }
        // The same per-account bucket as codes, so neither can be used to
        // guess past the other's limit.
        if (!(await allowCodeAttempt(appUserId, getRequest().headers))) {
          return { error: TWO_FACTOR_RATE_LIMIT_MESSAGE };
        }
        const user = await db.query.AppUser.findFirst({
          where: (t, { eq }) => eq(t.id, appUserId),
          columns: { password: true },
        });
        if (
          !user?.password ||
          !(await argon2.verify(user.password, input.password))
        ) {
          return { error: 'That password didn’t work. Try again.' };
        }
      } else {
        const result = await checkCode(appUserId, input.code);
        if (result === 'throttled') {
          return { error: TWO_FACTOR_RATE_LIMIT_MESSAGE };
        }
        if (result === 'wrong') return { error: WRONG_CODE_MESSAGE };
        if (result === 'recovery') {
          await sendTwoFactorNotice({
            appUserId,
            change: 'recovery-code-used',
          });
        }
      }
      await markReauthenticated(ctx.session.id);
      return { error: false as const };
    }),

  reauthPasskeyOptions: authProcedure.mutation(async ({ ctx }) => {
    if (!(await allowPasskeyOptions(getRequest().headers))) {
      return { error: TWO_FACTOR_RATE_LIMIT_MESSAGE };
    }
    const issued = await passkeyAuthenticationOptions(ctx.session.appUserId, {
      reauth: true,
    });
    if (!issued) return { error: 'This account has no passkeys.' };
    return { error: false as const, ...issued };
  }),

  reauthenticateWithPasskey: authProcedure
    .input(challengeInput.extend({ response: authenticationResponseSchema }))
    .mutation(async ({ ctx, input }) => {
      const verified = await verifyPasskeyAuthentication({
        appUserId: ctx.session.appUserId,
        challengeId: input.challengeId,
        response: input.response,
        reauth: true,
      });
      if (!verified) {
        return { error: 'That passkey couldn’t be verified. Try again.' };
      }
      await markReauthenticated(ctx.session.id);
      return { error: false as const };
    }),
};

/** Best effort: the factor is already on, and that must stand. */
async function signOutOthers(appUserId: string, keepSessionId: string) {
  try {
    await signOutOtherSessions(appUserId, keepSessionId);
  } catch (error) {
    moduleLogger.error(
      {
        appUserId,
        err: error instanceof Error ? error : new Error(String(error)),
      },
      'Two-factor turned on, but other sessions could not be signed out',
    );
  }
}
