import { relations, sql } from 'drizzle-orm';
import type { AnyPgColumn } from 'drizzle-orm/pg-core';
import {
  bigint,
  boolean,
  check,
  customType,
  doublePrecision,
  foreignKey,
  index,
  integer,
  jsonb,
  numeric,
  pgEnum,
  pgTable,
  primaryKey,
  serial,
  text,
  timestamp,
  uniqueIndex,
  uuid,
  varchar,
  vector,
} from 'drizzle-orm/pg-core';

// PostgreSQL citext preserves string values while applying case-insensitive
// comparison semantics to equality, indexes, and constraints.
export const citext = customType<{ data: string }>({
  dataType() {
    return 'citext';
  },
});

export const AppUserRole = pgEnum('app_user_role', ['USER', 'ADMIN']);

export const AppAuthTokenType = pgEnum('app_auth_token_type', [
  'EMAIL_SIGN_IN',
  'PASSWORD_RESET',
  'REGISTRATION',
]);

export const DonationFrequency = pgEnum('donation_frequency', [
  'ONE_TIME',
  'MONTHLY',
  'QUARTERLY',
  'YEARLY',
]);

export const DonationCheckoutStatus = pgEnum('donation_checkout_status', [
  'OPEN',
  'COMPLETED',
  'EXPIRED',
]);

export const DonationStatus = pgEnum('donation_status', [
  'PENDING',
  'SUCCEEDED',
  'FAILED',
  'CANCELED',
  'REFUNDED',
  'PARTIALLY_REFUNDED',
  'DISPUTED',
]);

export const DonationSource = pgEnum('donation_source', ['STRIPE', 'IMPORT']);

export const DonationSubscriptionStatus = pgEnum(
  'donation_subscription_status',
  [
    'INCOMPLETE',
    'INCOMPLETE_EXPIRED',
    'TRIALING',
    'ACTIVE',
    'PAST_DUE',
    'CANCELED',
    'UNPAID',
    'PAUSED',
  ],
);

export const DonationAlertKind = pgEnum('donation_alert_kind', [
  'CHECKOUT_PAYMENT_FAILED',
  'RENEWAL_PAYMENT_FAILED',
  'WEBHOOK_FAILED',
]);

// UNDELIVERABLE: the mail server rejected the address outright (bad mailbox),
// recorded so reruns don't keep trying it.
export const DonationYearEndStatementStatus = pgEnum(
  'donation_year_end_statement_status',
  ['SENT', 'UNDELIVERABLE'],
);

export const DonationImportType = pgEnum('donation_import_type', [
  'TRANSACTION_HISTORY',
  'RECURRING_PLANS',
]);

export const DonationImportStatus = pgEnum('donation_import_status', [
  'VALIDATED',
  'RUNNING',
  'COMPLETED',
  'FAILED',
]);

export const TagColor = pgEnum('TagColor', [
  'GRAY',
  'RED',
  'YELLOW',
  'GREEN',
  'BLUE',
  'INDIGO',
  'PURPLE',
  'PINK',
]);

export const OrganizationType = pgEnum('organization_type', [
  'CHURCH',
  'MINISTRY',
]);

export const InvitationStatus = pgEnum('invitation_status', [
  'PENDING',
  'ACCEPTED',
  'DECLINED',
  'EXPIRED',
  'CANCELLED',
]);

// Kinds of automatic + future-user annotations on transcript_paragraph rows.
// Today only the automatic kinds; user/author kinds (USER_PRIVATE,
// AUTHOR_PUBLIC) will be added via ALTER TYPE when those code paths ship.
export const AnnotationKind = pgEnum('annotation_kind', [
  'OUTLINE',
  'BIBLE',
  'KEYWORD',
  'ORIGINAL',
]);

export const OrganizationTagCategory = pgEnum('organization_tag_category', [
  'DENOMINATION',
  'DOCTRINE',
  'ESCHATOLOGY',
  'WORSHIP',
  'CONFESSION',
  'GOVERNMENT',
  'OTHER',
]);

export const AddressType = pgEnum('address_type', [
  'MAILING',
  'MEETING',
  'OFFICE',
  'OTHER',
]);

export const OrganizationLeaderType = pgEnum('organization_leader_type', [
  'ELDER',
  'DEACON',
  'OTHER',
]);

export const ChannelVisibility = pgEnum('channel_visibility', [
  'PUBLIC',
  'PRIVATE',
  'UNLISTED',
]);

export const UploadLicense = pgEnum('upload_license', [
  'STANDARD',
  'PUBLIC_DOMAIN',
  'CC_BY',
  'CC_BY_SA',
  'CC_BY_NC',
  'CC_BY_NC_SA',
  'CC_BY_ND',
  'CC_BY_NC_ND',
  'CC0',
]);

// Lifecycle of an automated moderation screen (see upload_moderation).
//   CLEAR      screened, not flagged
//   PENDING    flagged, waiting for an admin
//   DISMISSED  an admin found it compliant
//   ACTIONED   an admin confirmed a violation (and may have made it private)
export const UploadModerationStatus = pgEnum('upload_moderation_status', [
  'CLEAR',
  'PENDING',
  'DISMISSED',
  'ACTIONED',
]);

// The background check on a new channel or organization
// (docs/approval-research.md).
export const ApprovalResearchStatus = pgEnum('approval_research_status', [
  'PENDING',
  'COMPLETE',
  'FAILED',
]);

// Whether followers have been told about an upload (docs/notifications.md).
// SUPPRESSED: never announce it (backdated uploads, and everything that
// existed before notifications did).
export const UploadAnnouncement = pgEnum('upload_announcement', [
  'PENDING',
  'ANNOUNCED',
  'SUPPRESSED',
]);

export const NotificationKind = pgEnum('notification_kind', [
  'NEW_UPLOAD',
  'COMMENT_REPLY',
  'UPLOAD_COMMENT',
  'PROCESSING_FAILED',
  'SERIES_SUGGESTED',
]);

export const PushPlatform = pgEnum('push_platform', ['WEB', 'IOS']);

export const UploadVisibility = pgEnum('upload_visibility', [
  'PUBLIC',
  'PRIVATE',
  'UNLISTED',
]);

export const UploadVariant = pgEnum('upload_variant', [
  'VIDEO_4K',
  'VIDEO_4K_DOWNLOAD',
  'VIDEO_1080P',
  'VIDEO_1080P_DOWNLOAD',
  'VIDEO_720P',
  'VIDEO_720P_DOWNLOAD',
  'VIDEO_480P',
  'VIDEO_480P_DOWNLOAD',
  'VIDEO_360P',
  'VIDEO_360P_DOWNLOAD',
  'AUDIO',
  'AUDIO_DOWNLOAD',
]);

// Which ffmpeg encoder the most recent transcode used: libx264 (software)
// or h264_ama (AMD MA35 hardware). Named after the actual `-c:v` encoders
// so it extends cleanly if other encoders are added.
export const TranscodeEncoder = pgEnum('transcode_encoder', [
  'libx264',
  'h264_ama',
]);

export const UploadStateType = pgEnum('upload_state_type', [
  'MEDIA',
  'THUMBNAIL',
  'PROFILE_AVATAR',
  'CHANNEL_AVATAR',
  'CHANNEL_COVER',
  'ORGANIZATION_AVATAR',
  'ORGANIZATION_COVER',
  'CHANNEL_DEFAULT_THUMBNAIL',
]);

export const BackupStatus = pgEnum('backup_status', [
  'NOT_BACKED_UP',
  'BACKING_UP',
  'BACKED_UP',
  'BACKUP_FAILED',
]);

export const StorageAuditStatus = pgEnum('storage_audit_status', [
  'RUNNING',
  'COMPLETED',
  'FAILED',
]);

export const StorageMoveKind = pgEnum('storage_move_kind', [
  // Move one upload record's ingest + public objects to another location.
  'UPLOAD_RECORD',
  // Move one channel/org/user's image objects to another location.
  'IMAGES',
  // Parent of many UPLOAD_RECORD moves (admin rebalance / drain).
  'REBALANCE',
]);

export const StorageMoveStatus = pgEnum('storage_move_status', [
  'PENDING',
  'COPYING',
  // Flipped to the target; waiting out the grace period before deleting the
  // source so open players / cached pages keep working.
  'GRACE',
  'CLEANING',
  'PAUSED',
  'COMPLETED',
  'FAILED',
  'CANCELLED',
]);

export const StorageImageOwner = pgEnum('storage_image_owner', [
  'APP_USER',
  'CHANNEL',
  'ORGANIZATION',
]);

export const Rating = pgEnum('rating', ['LIKE', 'DISLIKE']);

export const UploadViewSource = pgEnum('upload_view_source', [
  'WEBSITE',
  'EMBED',
]);

// Where a viewer came from, derived on the server from the referring site's
// hostname (see util/traffic-source in packages/web).
export const UploadViewTrafficSource = pgEnum('upload_view_traffic_source', [
  'SEARCH', // Let's Church search results or AI answers
  'LETS_CHURCH', // any other page on the site
  'EMBED',
  'SEARCH_ENGINE',
  'SOCIAL',
  'EXTERNAL',
  'DIRECT',
]);

export const UploadDownloadKind = pgEnum('upload_download_kind', [
  'PODCAST',
  'AUDIO',
  'VIDEO',
]);

export const ChannelSubscriptionEventKind = pgEnum(
  'channel_subscription_event_kind',
  ['SUBSCRIBED', 'UNSUBSCRIBED'],
);

// RESULTS: the upload was listed in search results. ANSWER: an AI answer cited
// it.
export const SearchImpressionSurface = pgEnum('search_impression_surface', [
  'RESULTS',
  'ANSWER',
]);

export const UploadListType = pgEnum('upload_list_type', [
  'SERIES',
  'PLAYLIST',
]);

export const UploadListVisibility = pgEnum('upload_list_visibility', [
  'PUBLIC',
  'UNLISTED',
]);

export const NewsletterListType = pgEnum('newsletter_list_type', [
  'public',
  'private',
]);

export const NewsletterListOptin = pgEnum('newsletter_list_optin', [
  'single',
  'double',
]);

export const ChannelImportSourceWorkflowStatus = pgEnum(
  'channel_import_source_workflow_status',
  ['NOT_STARTED', 'RUNNING', 'PAUSED', 'FAILED'],
);

export const ChannelImportRunStatus = pgEnum('channel_import_run_status', [
  'IN_PROGRESS',
  'COMPLETED',
  'FAILED',
  'PARTIAL',
]);

export const ChannelImportHistoryBatchStatus = pgEnum(
  'channel_import_history_batch_status',
  ['PENDING', 'RUNNING', 'DONE', 'FAILED'],
);

export const TrackingSalt = pgTable('tracking_salt', {
  id: serial('id').notNull().primaryKey(),
  salt: integer('salt').notNull(),
  createdAt: timestamp('created_at', { precision: 3 }).notNull().defaultNow(),
});

export const AppUser = pgTable('app_user', {
  id: uuid('id').primaryKey().defaultRandom(),
  username: citext('username').notNull().unique(),
  password: text('password'),
  fullName: varchar('full_name', { length: 100 }),
  avatarPath: varchar('avatar_path', { length: 255 }),
  avatarBlurhash: varchar('avatar_blurhash', { length: 255 }),
  createdAt: timestamp('created_at', { precision: 3 }).notNull().defaultNow(),
  updatedAt: timestamp('updated_at', { precision: 3 })
    .notNull()
    .$onUpdate(() => new Date()),
  deletedAt: timestamp('deleted_at', { precision: 3 }),
  role: AppUserRole('role').notNull().default('USER'),
  bannedAt: timestamp('banned_at', { precision: 3 }),
  banReason: text('ban_reason'),
  bannedById: uuid('banned_by_id').references((): AnyPgColumn => AppUser.id),
  statementOfTheologyAcceptedAt: timestamp(
    'statement_of_theology_accepted_at',
    { precision: 3 },
  ),
  termsAcceptedAt: timestamp('terms_accepted_at', { precision: 3 }),
  // Storage location of avatarPath (see @letschurch/s3/locations).
  avatarLocation: text('avatar_location'),
});

export const AppUserEmail = pgTable(
  'app_user_email',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    appUserId: uuid('app_user_id').notNull(),
    email: citext('email').notNull().unique(),
    key: uuid('key').notNull().defaultRandom(),
    verifiedAt: timestamp('verified_at', { precision: 3 }),
  },
  (AppUserEmail) => ({
    app_user_email_appUser_fkey: foreignKey({
      name: 'app_user_email_appUser_fkey',
      columns: [AppUserEmail.appUserId],
      foreignColumns: [AppUser.id],
    })
      .onDelete('cascade')
      .onUpdate('cascade'),
  }),
);

// The listmonk subscriber that stands for an account on the Users list
// (docs/listmonk.md). It lets an email change move the same subscriber, with
// its newsletter subscription and opt-outs. Kept here, not as an attribute in
// listmonk, because updating a subscriber there re-sends the confirmation email
// for any newsletter sign-up they never confirmed.
export const AppUserListmonkSubscriber = pgTable(
  'app_user_listmonk_subscriber',
  {
    appUserId: uuid('app_user_id')
      .primaryKey()
      .references(() => AppUser.id, { onDelete: 'cascade' }),
    subscriberId: integer('subscriber_id').notNull().unique(),
  },
);

// An email change the user asked for but hasn't confirmed yet. It lives apart
// from AppUserEmail so the account's verified address keeps working (sign-in,
// recovery, donations) until the new inbox confirms, and so a typo'd or
// stranger's address is never attached to the account: email sign-in, OIDC
// claims and donor linking only read AppUserEmail. One per user; not unique
// on email, so a pending change can't block anyone from registering.
export const AppUserPendingEmail = pgTable(
  'app_user_pending_email',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    appUserId: uuid('app_user_id').notNull().unique(),
    email: citext('email').notNull(),
    key: uuid('key').notNull().defaultRandom(),
    createdAt: timestamp('created_at', { precision: 3 }).notNull().defaultNow(),
  },
  (AppUserPendingEmail) => ({
    app_user_pending_email_appUser_fkey: foreignKey({
      name: 'app_user_pending_email_appUser_fkey',
      columns: [AppUserPendingEmail.appUserId],
      foreignColumns: [AppUser.id],
    })
      .onDelete('cascade')
      .onUpdate('cascade'),
  }),
);

export const AppSession = pgTable(
  'app_session',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    appUserId: uuid('app_user_id').notNull(),
    expiresAt: timestamp('expires_at', { precision: 3 })
      .notNull()
      .default(sql`(now() + '30 days'::interval)`),
    createdAt: timestamp('created_at', { precision: 3 }).notNull().defaultNow(),
    // When this session's user last proved who they are: signing in, or
    // re-authenticating before a sensitive change (two-factor settings).
    authenticatedAt: timestamp('authenticated_at', { precision: 3 })
      .notNull()
      .defaultNow(),
    updatedAt: timestamp('updated_at', { precision: 3 })
      .notNull()
      .$onUpdate(() => new Date()),
    deletedAt: timestamp('deleted_at', { precision: 3 }),
  },
  (AppSession) => ({
    app_session_appUser_fkey: foreignKey({
      name: 'app_session_appUser_fkey',
      columns: [AppSession.appUserId],
      foreignColumns: [AppUser.id],
    })
      .onDelete('cascade')
      .onUpdate('cascade'),
  }),
);

export const AppAuthToken = pgTable(
  'app_auth_token',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    type: AppAuthTokenType('type').notNull(),
    tokenHash: text('token_hash').notNull().unique(),
    email: citext('email').notNull(),
    appUserId: uuid('app_user_id'),
    returnTo: text('return_to'),
    // REGISTRATION tokens carry the sign-up form (username, password hash,
    // …) here, encrypted, until the inbox owner finishes registering.
    payload: jsonb('payload'),
    expiresAt: timestamp('expires_at', { precision: 3 }).notNull(),
    consumedAt: timestamp('consumed_at', { precision: 3 }),
    createdAt: timestamp('created_at', { precision: 3 }).notNull().defaultNow(),
  },
  (AppAuthToken) => ({
    app_auth_token_appUser_fkey: foreignKey({
      name: 'app_auth_token_appUser_fkey',
      columns: [AppAuthToken.appUserId],
      foreignColumns: [AppUser.id],
    })
      .onDelete('set null')
      .onUpdate('cascade'),
    app_auth_token_email_createdAt_idx: index(
      'app_auth_token_email_createdAt_idx',
    ).on(AppAuthToken.email, AppAuthToken.createdAt),
    app_auth_token_expiresAt_idx: index('app_auth_token_expiresAt_idx').on(
      AppAuthToken.expiresAt,
    ),
  }),
);

// A long-lived credential for the public API (/api/v1). It belongs to one user
// and can do only what that user may do in each channel, never more: `scopes`
// and `channelIds` only narrow that. Only a SHA-256 hash of the token is
// stored, so it can't be shown again after it is created; `tokenPrefix` is its
// first characters, kept so the owner can tell keys apart. A revoked key keeps
// its row (`revokedAt`) rather than being deleted.
export const AppApiKey = pgTable(
  'app_api_key',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    appUserId: uuid('app_user_id').notNull(),
    name: text('name').notNull(),
    tokenHash: text('token_hash').notNull().unique(),
    tokenPrefix: text('token_prefix').notNull(),
    // API scopes (packages/web/src/api/scopes.ts) the key may use.
    scopes: text('scopes').array().notNull(),
    // Channels the key may act in. Null = every channel its owner can use.
    channelIds: uuid('channel_ids').array(),
    createdAt: timestamp('created_at', { precision: 3 }).notNull().defaultNow(),
    lastUsedAt: timestamp('last_used_at', { precision: 3 }),
    // Null = no expiry.
    expiresAt: timestamp('expires_at', { precision: 3 }),
    revokedAt: timestamp('revoked_at', { precision: 3 }),
  },
  (AppApiKey) => ({
    app_api_key_appUser_fkey: foreignKey({
      name: 'app_api_key_appUser_fkey',
      columns: [AppApiKey.appUserId],
      foreignColumns: [AppUser.id],
    })
      .onDelete('cascade')
      .onUpdate('cascade'),
    app_api_key_appUserId_idx: index('app_api_key_appUserId_idx').on(
      AppApiKey.appUserId,
    ),
  }),
);

// A user's authenticator-app (TOTP) second factor; at most one per user.
// `secret` is the base32 shared secret, encrypted (util/server/
// encrypted-payload). A row with no `confirmedAt` is a setup the user started
// but hasn't proven with a code yet: it doesn't count as two-factor until it
// is confirmed. `lastUsedCounter` is the time step of the last accepted code,
// so a code can't be used twice.
export const AppUserTotp = pgTable(
  'app_user_totp',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    appUserId: uuid('app_user_id').notNull().unique(),
    secret: jsonb('secret').notNull(),
    lastUsedCounter: bigint('last_used_counter', { mode: 'number' }),
    createdAt: timestamp('created_at', { precision: 3 }).notNull().defaultNow(),
    confirmedAt: timestamp('confirmed_at', { precision: 3 }),
  },
  (AppUserTotp) => ({
    app_user_totp_appUser_fkey: foreignKey({
      name: 'app_user_totp_appUser_fkey',
      columns: [AppUserTotp.appUserId],
      foreignColumns: [AppUser.id],
    })
      .onDelete('cascade')
      .onUpdate('cascade'),
  }),
);

// A WebAuthn credential (passkey or security key). It signs the user in on
// its own and also serves as a second factor after a password or email link.
// `credentialId` and `publicKey` are base64url; `counter` is the signature
// counter, checked on every use to spot cloned authenticators.
export const AppUserPasskey = pgTable(
  'app_user_passkey',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    appUserId: uuid('app_user_id').notNull(),
    credentialId: text('credential_id').notNull().unique(),
    publicKey: text('public_key').notNull(),
    counter: bigint('counter', { mode: 'number' }).notNull().default(0),
    transports: text('transports').array(),
    deviceType: text('device_type').notNull(),
    backedUp: boolean('backed_up').notNull(),
    name: varchar('name', { length: 100 }).notNull(),
    createdAt: timestamp('created_at', { precision: 3 }).notNull().defaultNow(),
    lastUsedAt: timestamp('last_used_at', { precision: 3 }),
  },
  (AppUserPasskey) => ({
    app_user_passkey_appUser_fkey: foreignKey({
      name: 'app_user_passkey_appUser_fkey',
      columns: [AppUserPasskey.appUserId],
      foreignColumns: [AppUser.id],
    })
      .onDelete('cascade')
      .onUpdate('cascade'),
    app_user_passkey_appUserId_idx: index('app_user_passkey_appUserId_idx').on(
      AppUserPasskey.appUserId,
    ),
  }),
);

// Single-use codes for signing in when the user's second factor is lost.
// Only a SHA-256 hash is stored; a used code keeps its row (`usedAt`).
export const AppUserRecoveryCode = pgTable(
  'app_user_recovery_code',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    appUserId: uuid('app_user_id').notNull(),
    codeHash: text('code_hash').notNull().unique(),
    createdAt: timestamp('created_at', { precision: 3 }).notNull().defaultNow(),
    usedAt: timestamp('used_at', { precision: 3 }),
  },
  (AppUserRecoveryCode) => ({
    app_user_recovery_code_appUser_fkey: foreignKey({
      name: 'app_user_recovery_code_appUser_fkey',
      columns: [AppUserRecoveryCode.appUserId],
      foreignColumns: [AppUser.id],
    })
      .onDelete('cascade')
      .onUpdate('cascade'),
    app_user_recovery_code_appUserId_idx: index(
      'app_user_recovery_code_appUserId_idx',
    ).on(AppUserRecoveryCode.appUserId),
  }),
);

export const WebauthnChallengePurpose = pgEnum('webauthn_challenge_purpose', [
  'REGISTRATION',
  'AUTHENTICATION',
  'REAUTHENTICATION',
]);

// A WebAuthn challenge the server issued, consumed (deleted) by the response
// that answers it so it can't be replayed. `appUserId` is the account it was
// issued for: the signed-in user registering a passkey, or the user mid
// two-factor sign-in. Null for a passkey sign-in, where the account isn't
// known until the response names its credential.
export const WebauthnChallenge = pgTable(
  'webauthn_challenge',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    purpose: WebauthnChallengePurpose('purpose').notNull(),
    challenge: text('challenge').notNull(),
    appUserId: uuid('app_user_id'),
    expiresAt: timestamp('expires_at', { precision: 3 }).notNull(),
  },
  (WebauthnChallenge) => ({
    webauthn_challenge_appUser_fkey: foreignKey({
      name: 'webauthn_challenge_appUser_fkey',
      columns: [WebauthnChallenge.appUserId],
      foreignColumns: [AppUser.id],
    })
      .onDelete('cascade')
      .onUpdate('cascade'),
    webauthn_challenge_expiresAt_idx: index(
      'webauthn_challenge_expiresAt_idx',
    ).on(WebauthnChallenge.expiresAt),
  }),
);

// Replays for retried API mutations (packages/web/src/api/idempotency.ts). A
// client sends the same `idempotencyKey` on every retry of one operation; the
// first request records its result here and the retries get that result
// instead of repeating the work. `principal` names the credential's owner
// (`user:<appUserId>`), so two users' keys never collide. Rows expire.
export const ApiIdempotencyRecord = pgTable(
  'api_idempotency_record',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    principal: text('principal').notNull(),
    procedure: text('procedure').notNull(),
    idempotencyKey: text('idempotency_key').notNull(),
    // SHA-256 of the canonical input, so a reused key with a different body
    // is rejected rather than replayed.
    requestHash: text('request_hash').notNull(),
    // Null while the first request is still running.
    response: jsonb('response'),
    completedAt: timestamp('completed_at', { precision: 3 }),
    createdAt: timestamp('created_at', { precision: 3 }).notNull().defaultNow(),
    expiresAt: timestamp('expires_at', { precision: 3 }).notNull(),
  },
  (ApiIdempotencyRecord) => ({
    api_idempotency_record_unique_idx: uniqueIndex(
      'api_idempotency_record_unique_idx',
    ).on(
      ApiIdempotencyRecord.principal,
      ApiIdempotencyRecord.procedure,
      ApiIdempotencyRecord.idempotencyKey,
    ),
    api_idempotency_record_expiresAt_idx: index(
      'api_idempotency_record_expiresAt_idx',
    ).on(ApiIdempotencyRecord.expiresAt),
  }),
);

export const DonationDonor = pgTable(
  'donation_donor',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    appUserId: uuid('app_user_id'),
    // Checkout and account-linking paths normalize emails to lowercase before
    // insert. NULL supports historical offline gifts that have no email.
    email: citext('email').unique(),
    name: text('name'),
    stripeCustomerId: text('stripe_customer_id').unique(),
    createdAt: timestamp('created_at', { precision: 3 }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { precision: 3 }).notNull(),
  },
  (DonationDonor) => ({
    donation_donor_appUser_fkey: foreignKey({
      name: 'donation_donor_appUser_fkey',
      columns: [DonationDonor.appUserId],
      foreignColumns: [AppUser.id],
    })
      .onDelete('set null')
      .onUpdate('cascade'),
    donation_donor_appUserId_idx: index('donation_donor_appUserId_idx').on(
      DonationDonor.appUserId,
    ),
  }),
);

export const DonationImportBatch = pgTable(
  'donation_import_batch',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    type: DonationImportType('type').notNull(),
    status: DonationImportStatus('status').notNull(),
    filename: text('filename').notNull(),
    rowCount: integer('row_count').notNull().default(0),
    readyCount: integer('ready_count').notNull().default(0),
    skippedCount: integer('skipped_count').notNull().default(0),
    importedCount: integer('imported_count').notNull().default(0),
    duplicateCount: integer('duplicate_count').notNull().default(0),
    error: text('error'),
    summary: jsonb('summary')
      .$type<Record<string, string | number | boolean | null>>()
      .notNull()
      .default({}),
    createdById: uuid('created_by_id').notNull(),
    createdAt: timestamp('created_at', { precision: 3 }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { precision: 3 }).notNull(),
    completedAt: timestamp('completed_at', { precision: 3 }),
  },
  (DonationImportBatch) => ({
    donation_import_batch_createdBy_fkey: foreignKey({
      name: 'donation_import_batch_createdBy_fkey',
      columns: [DonationImportBatch.createdById],
      foreignColumns: [AppUser.id],
    })
      .onDelete('restrict')
      .onUpdate('cascade'),
    donation_import_batch_createdAt_idx: index(
      'donation_import_batch_createdAt_idx',
    ).on(DonationImportBatch.createdAt),
    donation_import_batch_counts_nonnegative: check(
      'donation_import_batch_counts_nonnegative',
      sql`${DonationImportBatch.rowCount} >= 0
        and ${DonationImportBatch.readyCount} >= 0
        and ${DonationImportBatch.skippedCount} >= 0
        and ${DonationImportBatch.importedCount} >= 0
        and ${DonationImportBatch.duplicateCount} >= 0`,
    ),
  }),
);

export const DonationCheckout = pgTable(
  'donation_checkout',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    donorId: uuid('donor_id').notNull(),
    stripeCheckoutSessionId: text('stripe_checkout_session_id').unique(),
    frequency: DonationFrequency('frequency').notNull(),
    baseAmountCents: integer('base_amount_cents').notNull(),
    feeCoverageCents: integer('fee_coverage_cents').notNull().default(0),
    amountCents: integer('amount_cents').notNull(),
    currency: text('currency').notNull().default('usd'),
    status: DonationCheckoutStatus('status').notNull().default('OPEN'),
    expiresAt: timestamp('expires_at', { precision: 3 }),
    completedAt: timestamp('completed_at', { precision: 3 }),
    createdAt: timestamp('created_at', { precision: 3 }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { precision: 3 }).notNull(),
  },
  (DonationCheckout) => ({
    donation_checkout_donor_fkey: foreignKey({
      name: 'donation_checkout_donor_fkey',
      columns: [DonationCheckout.donorId],
      foreignColumns: [DonationDonor.id],
    })
      .onDelete('restrict')
      .onUpdate('cascade'),
    donation_checkout_donorId_idx: index('donation_checkout_donorId_idx').on(
      DonationCheckout.donorId,
    ),
    donation_checkout_amount_positive: check(
      'donation_checkout_amount_positive',
      sql`${DonationCheckout.amountCents} > 0`,
    ),
    donation_checkout_amounts_consistent: check(
      'donation_checkout_amounts_consistent',
      sql`${DonationCheckout.baseAmountCents} > 0
        and ${DonationCheckout.feeCoverageCents} >= 0
        and ${DonationCheckout.amountCents} = ${DonationCheckout.baseAmountCents} + ${DonationCheckout.feeCoverageCents}`,
    ),
  }),
);

export const DonationSubscription = pgTable(
  'donation_subscription',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    donorId: uuid('donor_id').notNull(),
    checkoutId: uuid('checkout_id').unique(),
    legacyExternalId: text('legacy_external_id').unique(),
    stripeSubscriptionId: text('stripe_subscription_id').notNull().unique(),
    stripeCustomerId: text('stripe_customer_id').notNull(),
    stripePriceId: text('stripe_price_id'),
    frequency: DonationFrequency('frequency').notNull().default('MONTHLY'),
    status: DonationSubscriptionStatus('status').notNull(),
    baseAmountCents: integer('base_amount_cents').notNull(),
    feeCoverageCents: integer('fee_coverage_cents').notNull().default(0),
    amountCents: integer('amount_cents').notNull(),
    currency: text('currency').notNull().default('usd'),
    currentPeriodStart: timestamp('current_period_start', { precision: 3 }),
    currentPeriodEnd: timestamp('current_period_end', { precision: 3 }),
    cancelAtPeriodEnd: boolean('cancel_at_period_end').notNull().default(false),
    canceledAt: timestamp('canceled_at', { precision: 3 }),
    endedAt: timestamp('ended_at', { precision: 3 }),
    lastPaymentFailedAt: timestamp('last_payment_failed_at', { precision: 3 }),
    // Admin switch for special arrangements: leave this plan out of the
    // public budget's monthly giving.
    excludeFromBudget: boolean('exclude_from_budget').notNull().default(false),
    createdAt: timestamp('created_at', { precision: 3 }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { precision: 3 }).notNull(),
  },
  (DonationSubscription) => ({
    donation_subscription_donor_fkey: foreignKey({
      name: 'donation_subscription_donor_fkey',
      columns: [DonationSubscription.donorId],
      foreignColumns: [DonationDonor.id],
    })
      .onDelete('restrict')
      .onUpdate('cascade'),
    donation_subscription_checkout_fkey: foreignKey({
      name: 'donation_subscription_checkout_fkey',
      columns: [DonationSubscription.checkoutId],
      foreignColumns: [DonationCheckout.id],
    })
      .onDelete('set null')
      .onUpdate('cascade'),
    donation_subscription_donorId_idx: index(
      'donation_subscription_donorId_idx',
    ).on(DonationSubscription.donorId),
    donation_subscription_recurring_frequency: check(
      'donation_subscription_recurring_frequency',
      sql`${DonationSubscription.frequency} <> 'ONE_TIME'`,
    ),
    donation_subscription_amounts_consistent: check(
      'donation_subscription_amounts_consistent',
      sql`${DonationSubscription.baseAmountCents} > 0
        and ${DonationSubscription.feeCoverageCents} >= 0
        and ${DonationSubscription.amountCents} = ${DonationSubscription.baseAmountCents} + ${DonationSubscription.feeCoverageCents}`,
    ),
  }),
);

export const Donation = pgTable(
  'donation',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    donorId: uuid('donor_id').notNull(),
    checkoutId: uuid('checkout_id'),
    subscriptionId: uuid('subscription_id'),
    source: DonationSource('source').notNull(),
    externalId: text('external_id').notNull().unique(),
    frequency: DonationFrequency('frequency').notNull(),
    status: DonationStatus('status').notNull(),
    baseAmountCents: integer('base_amount_cents').notNull(),
    feeCoverageCents: integer('fee_coverage_cents').notNull().default(0),
    amountCents: integer('amount_cents').notNull(),
    processingFeeCents: integer('processing_fee_cents'),
    netAmountCents: integer('net_amount_cents'),
    refundedAmountCents: integer('refunded_amount_cents').notNull().default(0),
    currency: text('currency').notNull().default('usd'),
    stripePaymentIntentId: text('stripe_payment_intent_id').unique(),
    stripeChargeId: text('stripe_charge_id').unique(),
    stripeInvoiceId: text('stripe_invoice_id').unique(),
    receiptUrl: text('receipt_url'),
    disputeStatus: text('dispute_status'),
    donatedAt: timestamp('donated_at', { precision: 3 }).notNull(),
    createdAt: timestamp('created_at', { precision: 3 }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { precision: 3 }).notNull(),
  },
  (Donation) => ({
    donation_donor_fkey: foreignKey({
      name: 'donation_donor_fkey',
      columns: [Donation.donorId],
      foreignColumns: [DonationDonor.id],
    })
      .onDelete('restrict')
      .onUpdate('cascade'),
    donation_checkout_fkey: foreignKey({
      name: 'donation_checkout_fkey',
      columns: [Donation.checkoutId],
      foreignColumns: [DonationCheckout.id],
    })
      .onDelete('set null')
      .onUpdate('cascade'),
    donation_subscription_fkey: foreignKey({
      name: 'donation_subscription_fkey',
      columns: [Donation.subscriptionId],
      foreignColumns: [DonationSubscription.id],
    })
      .onDelete('set null')
      .onUpdate('cascade'),
    donation_donorId_donatedAt_idx: index('donation_donorId_donatedAt_idx').on(
      Donation.donorId,
      Donation.donatedAt,
    ),
    donation_status_donatedAt_idx: index('donation_status_donatedAt_idx').on(
      Donation.status,
      Donation.donatedAt,
    ),
    donation_amount_positive: check(
      'donation_amount_positive',
      sql`${Donation.amountCents} > 0`,
    ),
    donation_amounts_consistent: check(
      'donation_amounts_consistent',
      sql`${Donation.baseAmountCents} > 0
        and ${Donation.feeCoverageCents} >= 0
        and ${Donation.amountCents} = ${Donation.baseAmountCents} + ${Donation.feeCoverageCents}
        and ${Donation.refundedAmountCents} >= 0
        and ${Donation.refundedAmountCents} <= ${Donation.amountCents}`,
    ),
    donation_fees_nonnegative: check(
      'donation_fees_nonnegative',
      sql`(${Donation.processingFeeCents} is null or ${Donation.processingFeeCents} >= 0)
        and (${Donation.netAmountCents} is null or ${Donation.netAmountCents} >= 0)`,
    ),
  }),
);

export const DonationPaymentAdjustment = pgTable(
  'donation_payment_adjustment',
  {
    stripeChargeId: text('stripe_charge_id').primaryKey(),
    stripePaymentIntentId: text('stripe_payment_intent_id'),
    chargeAmountCents: integer('charge_amount_cents'),
    refundedAmountCents: integer('refunded_amount_cents'),
    disputeStatus: text('dispute_status'),
    createdAt: timestamp('created_at', { precision: 3 }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { precision: 3 }).notNull(),
  },
  (DonationPaymentAdjustment) => ({
    donation_payment_adjustment_paymentIntent_idx: index(
      'donation_payment_adjustment_paymentIntent_idx',
    ).on(DonationPaymentAdjustment.stripePaymentIntentId),
    donation_payment_adjustment_amounts_valid: check(
      'donation_payment_adjustment_amounts_valid',
      sql`(${DonationPaymentAdjustment.chargeAmountCents} is null or ${DonationPaymentAdjustment.chargeAmountCents} > 0)
        and (${DonationPaymentAdjustment.refundedAmountCents} is null or ${DonationPaymentAdjustment.refundedAmountCents} >= 0)
        and (${DonationPaymentAdjustment.chargeAmountCents} is null
          or ${DonationPaymentAdjustment.refundedAmountCents} is null
          or ${DonationPaymentAdjustment.refundedAmountCents} <= ${DonationPaymentAdjustment.chargeAmountCents})`,
    ),
  }),
);

export const DonationWebhookEvent = pgTable('donation_webhook_event', {
  id: text('id').primaryKey(),
  type: text('type').notNull(),
  stripeCreatedAt: timestamp('stripe_created_at', {
    precision: 3,
  }).notNull(),
  processedAt: timestamp('processed_at', { precision: 3 })
    .notNull()
    .defaultNow(),
});

// Problems an admin should see on the donations dashboard: declined checkout
// payments, failed renewals and webhook events that could not be applied. One
// row per Stripe object (payment intent, invoice or event); repeats bump
// `occurrences`. Rows resolve on their own when the problem clears (the
// checkout completes, the invoice is paid, the event applies) or when an
// admin dismisses them. Donor details stay in Stripe, not here.
export const DonationAlert = pgTable(
  'donation_alert',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    kind: DonationAlertKind('kind').notNull(),
    stripeObjectId: text('stripe_object_id').notNull().unique(),
    stripeCheckoutSessionId: text('stripe_checkout_session_id'),
    subscriptionId: uuid('subscription_id'),
    amountCents: integer('amount_cents'),
    currency: text('currency'),
    message: text('message'),
    occurrences: integer('occurrences').notNull().default(1),
    livemode: boolean('livemode').notNull(),
    createdAt: timestamp('created_at', { precision: 3 }).notNull().defaultNow(),
    lastSeenAt: timestamp('last_seen_at', { precision: 3 })
      .notNull()
      .defaultNow(),
    resolvedAt: timestamp('resolved_at', { precision: 3 }),
  },
  (DonationAlert) => ({
    donation_alert_subscription_fkey: foreignKey({
      name: 'donation_alert_subscription_fkey',
      columns: [DonationAlert.subscriptionId],
      foreignColumns: [DonationSubscription.id],
    })
      .onDelete('cascade')
      .onUpdate('cascade'),
    donation_alert_checkout_session_idx: index(
      'donation_alert_checkout_session_idx',
    ).on(DonationAlert.stripeCheckoutSessionId),
    donation_alert_resolved_at_idx: index('donation_alert_resolved_at_idx').on(
      DonationAlert.resolvedAt,
    ),
  }),
);

// One row per donor per year whose year-end giving statement email went out,
// so a rerun of the January job never emails a donor twice, however long ago
// the earlier run was.
export const DonationYearEndStatement = pgTable(
  'donation_year_end_statement',
  {
    donorId: uuid('donor_id').notNull(),
    year: integer('year').notNull(),
    status: DonationYearEndStatementStatus('status').notNull().default('SENT'),
    sentAt: timestamp('sent_at', { precision: 3 }).notNull().defaultNow(),
  },
  (DonationYearEndStatement) => ({
    donation_year_end_statement_donor_fkey: foreignKey({
      name: 'donation_year_end_statement_donor_fkey',
      columns: [DonationYearEndStatement.donorId],
      foreignColumns: [DonationDonor.id],
    })
      .onDelete('cascade')
      .onUpdate('cascade'),
    DonationYearEndStatement_cpk: primaryKey({
      name: 'DonationYearEndStatement_cpk',
      columns: [
        DonationYearEndStatement.donorId,
        DonationYearEndStatement.year,
      ],
    }),
  }),
);

// Gifts that succeeded since the last daily admin digest. A row is added in the
// ledger transaction that marks the gift SUCCEEDED and removed once a digest
// listing it has gone out.
export const DonationAdminDigest = pgTable(
  'donation_admin_digest',
  {
    donationId: uuid('donation_id').primaryKey(),
    queuedAt: timestamp('queued_at', { precision: 3 }).notNull().defaultNow(),
  },
  (DonationAdminDigest) => ({
    donation_admin_digest_donation_fkey: foreignKey({
      name: 'donation_admin_digest_donation_fkey',
      columns: [DonationAdminDigest.donationId],
      foreignColumns: [Donation.id],
    })
      .onDelete('cascade')
      .onUpdate('cascade'),
  }),
);

// Public "where your gift goes" breakdown on the donate page. Each category is
// a monthly expense line set by admins.
export const DonationBudgetCategory = pgTable(
  'donation_budget_category',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    name: text('name').notNull(),
    description: text('description'),
    monthlyAmountCents: integer('monthly_amount_cents').notNull(),
    sortOrder: integer('sort_order').notNull().default(0),
    createdAt: timestamp('created_at', { precision: 3 }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { precision: 3 }).notNull(),
  },
  (DonationBudgetCategory) => ({
    donation_budget_category_amount_nonnegative: check(
      'donation_budget_category_amount_nonnegative',
      sql`${DonationBudgetCategory.monthlyAmountCents} >= 0`,
    ),
  }),
);

// Monthly giving that doesn't run through Stripe (checks, transfers, pledges),
// counted toward the public budget's monthly intake.
export const DonationUntrackedGift = pgTable(
  'donation_untracked_gift',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    label: text('label').notNull(),
    monthlyAmountCents: integer('monthly_amount_cents').notNull(),
    createdAt: timestamp('created_at', { precision: 3 }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { precision: 3 }).notNull(),
  },
  (DonationUntrackedGift) => ({
    donation_untracked_gift_amount_positive: check(
      'donation_untracked_gift_amount_positive',
      sql`${DonationUntrackedGift.monthlyAmountCents} > 0`,
    ),
  }),
);

export const OidcAuthorizationCode = pgTable(
  'oidc_authorization_code',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    // SHA-256 hash of the opaque code; the raw code is never stored.
    codeHash: text('code_hash').notNull().unique(),
    appUserId: uuid('app_user_id').notNull(),
    clientId: text('client_id').notNull(),
    redirectUri: text('redirect_uri').notNull(),
    scope: text('scope').notNull(),
    nonce: text('nonce'),
    codeChallenge: text('code_challenge').notNull(),
    codeChallengeMethod: text('code_challenge_method')
      .notNull()
      .default('S256'),
    authTime: timestamp('auth_time', { precision: 3 }).notNull(),
    expiresAt: timestamp('expires_at', { precision: 3 }).notNull(),
    consumedAt: timestamp('consumed_at', { precision: 3 }),
    createdAt: timestamp('created_at', { precision: 3 }).notNull().defaultNow(),
  },
  (OidcAuthorizationCode) => ({
    oidc_authorization_code_appUser_fkey: foreignKey({
      name: 'oidc_authorization_code_appUser_fkey',
      columns: [OidcAuthorizationCode.appUserId],
      foreignColumns: [AppUser.id],
    })
      .onDelete('cascade')
      .onUpdate('cascade'),
  }),
);

export const OidcRefreshToken = pgTable(
  'oidc_refresh_token',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    // SHA-256 hash of the opaque refresh token; the raw token is never stored.
    tokenHash: text('token_hash').notNull().unique(),
    // Tokens minted from one authorization share a family; reuse of a rotated
    // token revokes the entire family.
    familyId: uuid('family_id').notNull(),
    appUserId: uuid('app_user_id').notNull(),
    clientId: text('client_id').notNull(),
    scope: text('scope').notNull(),
    authTime: timestamp('auth_time', { precision: 3 }).notNull(),
    expiresAt: timestamp('expires_at', { precision: 3 }).notNull(),
    rotatedAt: timestamp('rotated_at', { precision: 3 }),
    revokedAt: timestamp('revoked_at', { precision: 3 }),
    createdAt: timestamp('created_at', { precision: 3 }).notNull().defaultNow(),
  },
  (OidcRefreshToken) => ({
    oidc_refresh_token_appUser_fkey: foreignKey({
      name: 'oidc_refresh_token_appUser_fkey',
      columns: [OidcRefreshToken.appUserId],
      foreignColumns: [AppUser.id],
    })
      .onDelete('cascade')
      .onUpdate('cascade'),
    oidc_refresh_token_family_idx: index('oidc_refresh_token_family_idx').on(
      OidcRefreshToken.familyId,
    ),
  }),
);

export const ChannelSubscription = pgTable(
  'channel_subscription',
  {
    appUserId: uuid('app_user_id').notNull(),
    channelId: uuid('channel_id').notNull(),
  },
  (ChannelSubscription) => ({
    channel_subscription_appUser_fkey: foreignKey({
      name: 'channel_subscription_appUser_fkey',
      columns: [ChannelSubscription.appUserId],
      foreignColumns: [AppUser.id],
    })
      .onDelete('cascade')
      .onUpdate('cascade'),
    channel_subscription_channel_fkey: foreignKey({
      name: 'channel_subscription_channel_fkey',
      columns: [ChannelSubscription.channelId],
      foreignColumns: [Channel.id],
    })
      .onDelete('cascade')
      .onUpdate('cascade'),
    ChannelSubscription_cpk: primaryKey({
      name: 'ChannelSubscription_cpk',
      columns: [ChannelSubscription.appUserId, ChannelSubscription.channelId],
    }),
  }),
);

export const OrganizationTag = pgTable('organization_tag', {
  slug: citext('slug').notNull().primaryKey(),
  label: text('label').notNull(),
  description: text('description'),
  moreInfoLink: text('more_info_link'),
  category: OrganizationTagCategory('category').notNull(),
  color: TagColor('color').notNull().default('GRAY'),
});

export const OrganizationTagSuggestion = pgTable(
  'organization_tag_suggestion',
  {
    parentSlug: citext('parent_slug').notNull(),
    suggestedSlug: citext('recommended_slug').notNull(),
  },
  (OrganizationTagSuggestion) => ({
    organization_tag_suggestion_parent_fkey: foreignKey({
      name: 'organization_tag_suggestion_parent_fkey',
      columns: [OrganizationTagSuggestion.parentSlug],
      foreignColumns: [OrganizationTag.slug],
    })
      .onDelete('cascade')
      .onUpdate('cascade'),
    organization_tag_suggestion_suggested_fkey: foreignKey({
      name: 'organization_tag_suggestion_suggested_fkey',
      columns: [OrganizationTagSuggestion.suggestedSlug],
      foreignColumns: [OrganizationTag.slug],
    })
      .onDelete('cascade')
      .onUpdate('cascade'),
    OrganizationTagSuggestion_cpk: primaryKey({
      name: 'OrganizationTagSuggestion_cpk',
      columns: [
        OrganizationTagSuggestion.parentSlug,
        OrganizationTagSuggestion.suggestedSlug,
      ],
    }),
  }),
);

export const OrganizationTagInstance = pgTable(
  'organization_tag_instance',
  {
    organizationId: uuid('organization_id').notNull(),
    tagSlug: citext('tag_slug').notNull(),
  },
  (OrganizationTagInstance) => ({
    organization_tag_instance_organization_fkey: foreignKey({
      name: 'organization_tag_instance_organization_fkey',
      columns: [OrganizationTagInstance.organizationId],
      foreignColumns: [Organization.id],
    })
      .onDelete('cascade')
      .onUpdate('cascade'),
    organization_tag_instance_tag_fkey: foreignKey({
      name: 'organization_tag_instance_tag_fkey',
      columns: [OrganizationTagInstance.tagSlug],
      foreignColumns: [OrganizationTag.slug],
    })
      .onDelete('cascade')
      .onUpdate('cascade'),
    OrganizationTagInstance_cpk: primaryKey({
      name: 'OrganizationTagInstance_cpk',
      columns: [
        OrganizationTagInstance.organizationId,
        OrganizationTagInstance.tagSlug,
      ],
    }),
  }),
);

export const Organization = pgTable(
  'organization',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    type: OrganizationType('type').notNull().default('MINISTRY'),
    name: text('name').notNull(),
    slug: citext('slug').notNull().unique(),
    avatarPath: text('avatar_path'),
    coverPath: text('cover_path'),
    primaryEmail: text('primary_email'),
    primaryPhoneNumber: text('primary_phone_number'),
    websiteUrl: text('website_url'),
    facebookUrl: text('facebook_url'),
    instagramUrl: text('instagram_url'),
    xUrl: text('x_url'),
    youtubeUrl: text('youtube_url'),
    tiktokUrl: text('tiktok_url'),
    linkedinUrl: text('linkedin_url'),
    threadsUrl: text('threads_url'),
    applePodcastsUrl: text('apple_podcasts_url'),
    spotifyUrl: text('spotify_url'),
    rssUrl: text('rss_url'),
    description: text('description'),
    automaticallyApproveOrganizationAssociations: boolean(
      'automatically_approve_organization_associations',
    )
      .notNull()
      .default(false),
    approvedById: uuid('approved_by_id'),
    approvedAt: timestamp('approved_at', { precision: 3 }),
    createdAt: timestamp('created_at', { precision: 3 }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { precision: 3 })
      .notNull()
      .$onUpdate(() => new Date()),
    // Storage locations of avatarPath / coverPath (see @letschurch/s3/locations).
    avatarLocation: text('avatar_location'),
    coverLocation: text('cover_location'),
  },
  (Organization) => ({
    organization_approvedBy_fkey: foreignKey({
      name: 'organization_approvedBy_fkey',
      columns: [Organization.approvedById],
      foreignColumns: [AppUser.id],
    })
      .onDelete('set null')
      .onUpdate('cascade'),
  }),
);

export const OrganizationAddress = pgTable(
  'organization_address',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    organizationId: uuid('organization_id').notNull(),
    type: AddressType('type').notNull(),
    name: text('name'),
    query: text('query'),
    geocodingJson: jsonb('geocoding_json'),
    country: text('country'),
    locality: text('locality'),
    region: text('region'),
    postOfficeBoxNumber: text('post_office_box_number'),
    postalCode: text('postal_code'),
    streetAddress: text('street_address'),
    latitude: doublePrecision('latitude'),
    longitude: doublePrecision('longitude'),
  },
  (OrganizationAddress) => ({
    organization_address_organization_fkey: foreignKey({
      name: 'organization_address_organization_fkey',
      columns: [OrganizationAddress.organizationId],
      foreignColumns: [Organization.id],
    })
      .onDelete('cascade')
      .onUpdate('cascade'),
  }),
);

export const OrganizationLeader = pgTable(
  'organization_leader',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    organizationId: uuid('organization_id').notNull(),
    type: OrganizationLeaderType('type').notNull(),
    name: text('name'),
    email: text('email'),
    phoneNumber: text('phone_number'),
  },
  (OrganizationLeader) => ({
    organization_leader_organization_fkey: foreignKey({
      name: 'organization_leader_organization_fkey',
      columns: [OrganizationLeader.organizationId],
      foreignColumns: [Organization.id],
    })
      .onDelete('cascade')
      .onUpdate('cascade'),
  }),
);

export const OrganizationMembership = pgTable(
  'organization_membership',
  {
    organizationId: uuid('organization_id').notNull(),
    appUserId: uuid('app_user_id').notNull(),
    isAdmin: boolean('is_admin').notNull().default(false),
    canEdit: boolean('can_edit').notNull().default(false),
    createdAt: timestamp('created_at', { precision: 3 }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { precision: 3 })
      .notNull()
      .$onUpdate(() => new Date()),
  },
  (OrganizationMembership) => ({
    organization_membership_organization_fkey: foreignKey({
      name: 'organization_membership_organization_fkey',
      columns: [OrganizationMembership.organizationId],
      foreignColumns: [Organization.id],
    })
      .onDelete('cascade')
      .onUpdate('cascade'),
    organization_membership_appUser_fkey: foreignKey({
      name: 'organization_membership_appUser_fkey',
      columns: [OrganizationMembership.appUserId],
      foreignColumns: [AppUser.id],
    })
      .onDelete('cascade')
      .onUpdate('cascade'),
    OrganizationMembership_cpk: primaryKey({
      name: 'OrganizationMembership_cpk',
      columns: [
        OrganizationMembership.organizationId,
        OrganizationMembership.appUserId,
      ],
    }),
  }),
);

export const OrganizationInvitation = pgTable(
  'organization_invitation',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    organizationId: uuid('organization_id').notNull(),
    email: citext('email').notNull(),
    token: uuid('token').notNull().unique().defaultRandom(),
    status: InvitationStatus('status').notNull().default('PENDING'),
    isAdmin: boolean('is_admin').notNull().default(false),
    canEdit: boolean('can_edit').notNull().default(false),
    invitedById: uuid('invited_by_id'),
    createdAt: timestamp('created_at', { precision: 3 }).notNull().defaultNow(),
    expiresAt: timestamp('expires_at', { precision: 3 }).notNull(),
    respondedAt: timestamp('responded_at', { precision: 3 }),
  },
  (OrganizationInvitation) => ({
    organization_invitation_organization_fkey: foreignKey({
      name: 'organization_invitation_organization_fkey',
      columns: [OrganizationInvitation.organizationId],
      foreignColumns: [Organization.id],
    })
      .onDelete('cascade')
      .onUpdate('cascade'),
    organization_invitation_invitedBy_fkey: foreignKey({
      name: 'organization_invitation_invitedBy_fkey',
      columns: [OrganizationInvitation.invitedById],
      foreignColumns: [AppUser.id],
    })
      .onDelete('set null')
      .onUpdate('cascade'),
    OrganizationInvitation_organizationId_email_unique_idx: uniqueIndex(
      'OrganizationInvitation_organizationId_email_key',
    ).on(OrganizationInvitation.organizationId, OrganizationInvitation.email),
    organization_invitation_email_idx: index(
      'organization_invitation_email_idx',
    ).on(OrganizationInvitation.email),
    organization_invitation_status_expires_at_idx: index(
      'organization_invitation_status_expires_at_idx',
    ).on(OrganizationInvitation.status, OrganizationInvitation.expiresAt),
  }),
);

export const OrganizationOrganizationAssociation = pgTable(
  'organization_organization_association',
  {
    upstreamOrganizationId: uuid('upstream_organization_id').notNull(),
    downstreamOrganizationId: uuid('downstream_organization_id').notNull(),
    upstreamApproved: boolean('upstream_approved').notNull().default(false),
    downstreamApproved: boolean('downstream_approved').notNull().default(false),
    createdAt: timestamp('created_at', { precision: 3 }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { precision: 3 })
      .notNull()
      .$onUpdate(() => new Date()),
  },
  (OrganizationOrganizationAssociation) => ({
    organization_organization_association_upstreamOrganization_fkey: foreignKey(
      {
        name: 'organization_organization_association_upstreamOrganization_fkey',
        columns: [OrganizationOrganizationAssociation.upstreamOrganizationId],
        foreignColumns: [Organization.id],
      },
    )
      .onDelete('cascade')
      .onUpdate('cascade'),
    organization_organization_association_downstreamOrganization_fkey:
      foreignKey({
        name: 'organization_organization_association_downstreamOrganization_fkey',
        columns: [OrganizationOrganizationAssociation.downstreamOrganizationId],
        foreignColumns: [Organization.id],
      })
        .onDelete('cascade')
        .onUpdate('cascade'),
    OrganizationOrganizationAssociation_cpk: primaryKey({
      name: 'OrganizationOrganizationAssociation_cpk',
      columns: [
        OrganizationOrganizationAssociation.upstreamOrganizationId,
        OrganizationOrganizationAssociation.downstreamOrganizationId,
      ],
    }),
  }),
);

export const OrganizationChannelAssociation = pgTable(
  'organization_channel_association',
  {
    organizationId: uuid('organization_id').notNull(),
    channelId: uuid('channel_id').notNull(),
    officialChannel: boolean('official_channel').notNull().default(false),
    createdAt: timestamp('created_at', { precision: 3 }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { precision: 3 })
      .notNull()
      .$onUpdate(() => new Date()),
  },
  (OrganizationChannelAssociation) => ({
    organization_channel_association_organization_fkey: foreignKey({
      name: 'organization_channel_association_organization_fkey',
      columns: [OrganizationChannelAssociation.organizationId],
      foreignColumns: [Organization.id],
    })
      .onDelete('cascade')
      .onUpdate('cascade'),
    organization_channel_association_channel_fkey: foreignKey({
      name: 'organization_channel_association_channel_fkey',
      columns: [OrganizationChannelAssociation.channelId],
      foreignColumns: [Channel.id],
    })
      .onDelete('cascade')
      .onUpdate('cascade'),
    OrganizationChannelAssociation_cpk: primaryKey({
      name: 'OrganizationChannelAssociation_cpk',
      columns: [
        OrganizationChannelAssociation.organizationId,
        OrganizationChannelAssociation.channelId,
      ],
    }),
  }),
);

// Review state for detected organization/channel link suggestions. The
// suggestions themselves are computed on demand; this only records which pairs
// an admin dismissed and which pairs the weekly digest already reported.
export const OrganizationChannelLinkSuggestion = pgTable(
  'organization_channel_link_suggestion',
  {
    organizationId: uuid('organization_id').notNull(),
    channelId: uuid('channel_id').notNull(),
    notifiedAt: timestamp('notified_at', { precision: 3 }),
    dismissedAt: timestamp('dismissed_at', { precision: 3 }),
    dismissedById: uuid('dismissed_by_id'),
    createdAt: timestamp('created_at', { precision: 3 }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { precision: 3 })
      .notNull()
      .defaultNow()
      .$onUpdate(() => new Date()),
  },
  (OrganizationChannelLinkSuggestion) => ({
    organization_channel_link_suggestion_organization_fkey: foreignKey({
      name: 'organization_channel_link_suggestion_organization_fkey',
      columns: [OrganizationChannelLinkSuggestion.organizationId],
      foreignColumns: [Organization.id],
    })
      .onDelete('cascade')
      .onUpdate('cascade'),
    organization_channel_link_suggestion_channel_fkey: foreignKey({
      name: 'organization_channel_link_suggestion_channel_fkey',
      columns: [OrganizationChannelLinkSuggestion.channelId],
      foreignColumns: [Channel.id],
    })
      .onDelete('cascade')
      .onUpdate('cascade'),
    organization_channel_link_suggestion_dismissed_by_fkey: foreignKey({
      name: 'organization_channel_link_suggestion_dismissed_by_fkey',
      columns: [OrganizationChannelLinkSuggestion.dismissedById],
      foreignColumns: [AppUser.id],
    })
      .onDelete('set null')
      .onUpdate('cascade'),
    OrganizationChannelLinkSuggestion_cpk: primaryKey({
      name: 'OrganizationChannelLinkSuggestion_cpk',
      columns: [
        OrganizationChannelLinkSuggestion.organizationId,
        OrganizationChannelLinkSuggestion.channelId,
      ],
    }),
  }),
);

export const Channel = pgTable(
  'channel',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    name: text('name').notNull(),
    visibility: ChannelVisibility('visibility').notNull().default('PUBLIC'),
    avatarPath: varchar('avatar_path', { length: 255 }),
    avatarBlurhash: varchar('avatar_blurhash', { length: 255 }),
    coverPath: varchar('cover_path', { length: 255 }),
    coverBlurhash: varchar('cover_blurhash', { length: 255 }),
    slug: citext('slug').notNull().unique(),
    description: text('description'),
    websiteUrl: text('website_url'),
    facebookUrl: text('facebook_url'),
    instagramUrl: text('instagram_url'),
    xUrl: text('x_url'),
    youtubeUrl: text('youtube_url'),
    tiktokUrl: text('tiktok_url'),
    linkedinUrl: text('linkedin_url'),
    threadsUrl: text('threads_url'),
    applePodcastsUrl: text('apple_podcasts_url'),
    spotifyUrl: text('spotify_url'),
    rssUrl: text('rss_url'),
    approvedById: uuid('approved_by_id'),
    approvedAt: timestamp('approved_at', { precision: 3 }),
    // Set by site admins only: the automatic post-transcribe moderation
    // screen skips this channel's uploads (e.g. an admin's research channel
    // that collects material the policy prohibits). The library backfill and
    // an admin's manual re-screen still cover it.
    excludeFromModeration: boolean('exclude_from_moderation')
      .notNull()
      .default(false),
    // Set by site admins only: this channel's uploads always use Whisper, for
    // material Transcribe 2 gets wrong without reporting it (Koine Greek
    // lessons came back as other languages).
    alwaysWhisper: boolean('always_whisper').notNull().default(false),
    createdAt: timestamp('created_at', { precision: 3 }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { precision: 3 })
      .notNull()
      .$onUpdate(() => new Date()),
    deletedAt: timestamp('deleted_at', { precision: 3 }),
    defaultThumbnailPath: varchar('default_thumbnail_path', { length: 255 }),
    defaultThumbnailBlurhash: varchar('default_thumbnail_blurhash', {
      length: 255,
    }),
    defaultUploadVisibility: UploadVisibility('default_upload_visibility'),
    defaultUploadLicense: UploadLicense('default_upload_license'),
    defaultUploadCommentsEnabled: boolean('default_upload_comments_enabled'),
    defaultUploadDownloadsEnabled: boolean('default_upload_downloads_enabled'),
    // ISO 639-1 code search falls back to for uploads with no detected or
    // overridden language (no transcript). Never passed to Whisper.
    defaultLanguage: text('default_language'),
    // Storage locations of the image paths (see @letschurch/s3/locations).
    avatarLocation: text('avatar_location'),
    coverLocation: text('cover_location'),
    defaultThumbnailLocation: text('default_thumbnail_location'),
  },
  (Channel) => ({
    channel_approvedBy_fkey: foreignKey({
      name: 'channel_approvedBy_fkey',
      columns: [Channel.approvedById],
      foreignColumns: [AppUser.id],
    })
      .onDelete('set null')
      .onUpdate('cascade'),
  }),
);

export const ChannelMembership = pgTable(
  'channel_membership',
  {
    channelId: uuid('channel_id').notNull(),
    appUserId: uuid('app_user_id').notNull(),
    isAdmin: boolean('is_admin').notNull().default(false),
    canEdit: boolean('can_edit').notNull().default(false),
    canUpload: boolean('can_upload').notNull().default(true),
    canDownload: boolean('can_download').notNull().default(false),
    createdAt: timestamp('created_at', { precision: 3 }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { precision: 3 })
      .notNull()
      .$onUpdate(() => new Date()),
  },
  (ChannelMembership) => ({
    channel_membership_channel_fkey: foreignKey({
      name: 'channel_membership_channel_fkey',
      columns: [ChannelMembership.channelId],
      foreignColumns: [Channel.id],
    })
      .onDelete('cascade')
      .onUpdate('cascade'),
    channel_membership_appUser_fkey: foreignKey({
      name: 'channel_membership_appUser_fkey',
      columns: [ChannelMembership.appUserId],
      foreignColumns: [AppUser.id],
    })
      .onDelete('cascade')
      .onUpdate('cascade'),
    ChannelMembership_cpk: primaryKey({
      name: 'ChannelMembership_cpk',
      columns: [ChannelMembership.channelId, ChannelMembership.appUserId],
    }),
  }),
);

export const ChannelInvitation = pgTable(
  'channel_invitation',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    channelId: uuid('channel_id').notNull(),
    email: citext('email').notNull(),
    token: uuid('token').notNull().unique().defaultRandom(),
    status: InvitationStatus('status').notNull().default('PENDING'),
    isAdmin: boolean('is_admin').notNull().default(false),
    canEdit: boolean('can_edit').notNull().default(false),
    canUpload: boolean('can_upload').notNull().default(true),
    canDownload: boolean('can_download').notNull().default(false),
    invitedById: uuid('invited_by_id'),
    createdAt: timestamp('created_at', { precision: 3 }).notNull().defaultNow(),
    expiresAt: timestamp('expires_at', { precision: 3 }).notNull(),
    respondedAt: timestamp('responded_at', { precision: 3 }),
  },
  (ChannelInvitation) => ({
    channel_invitation_channel_fkey: foreignKey({
      name: 'channel_invitation_channel_fkey',
      columns: [ChannelInvitation.channelId],
      foreignColumns: [Channel.id],
    })
      .onDelete('cascade')
      .onUpdate('cascade'),
    channel_invitation_invitedBy_fkey: foreignKey({
      name: 'channel_invitation_invitedBy_fkey',
      columns: [ChannelInvitation.invitedById],
      foreignColumns: [AppUser.id],
    })
      .onDelete('set null')
      .onUpdate('cascade'),
    ChannelInvitation_channelId_email_unique_idx: uniqueIndex(
      'ChannelInvitation_channelId_email_key',
    ).on(ChannelInvitation.channelId, ChannelInvitation.email),
    channel_invitation_email_idx: index('channel_invitation_email_idx').on(
      ChannelInvitation.email,
    ),
    channel_invitation_status_expires_at_idx: index(
      'channel_invitation_status_expires_at_idx',
    ).on(ChannelInvitation.status, ChannelInvitation.expiresAt),
  }),
);

// Persistent, per-channel Mux live stream. One row per channel that has
// provisioned live streaming. The Mux live stream id + stream key are
// reused across an unlimited number of broadcasts (like a YouTube channel
// key); each RTMP session creates a fresh Mux asset that we later import.
export const ChannelLiveStream = pgTable(
  'channel_live_stream',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    channelId: uuid('channel_id').notNull().unique(),
    // Mux Live Stream id. The (sensitive) RTMP stream key is NOT stored — it's
    // fetched from the Mux API on demand when an admin views the config.
    muxLiveStreamId: text('mux_live_stream_id').notNull().unique(),
    // Playback id for the live HLS manifest (stream.mux.com/{id}.m3u8).
    muxPlaybackId: text('mux_playback_id'),
    latencyMode: text('latency_mode').notNull().default('standard'),
    reconnectWindow: integer('reconnect_window').notNull().default(60),
    // Mux live-stream status, kept in sync via webhooks: idle | active |
    // disconnected | disabled.
    status: text('status').notNull().default('idle'),
    // Metadata applied to the UploadRecord created when the stream next goes
    // active. Null fields fall back to the channel's upload defaults.
    nextTitle: text('next_title'),
    nextDescription: text('next_description'),
    nextVisibility: UploadVisibility('next_visibility'),
    nextLicense: UploadLicense('next_license'),
    nextCommentsEnabled: boolean('next_comments_enabled'),
    nextDownloadsEnabled: boolean('next_downloads_enabled'),
    // Optional series (upload_list) to add the next broadcast to. Stored as a
    // plain id (no FK — upload_list is declared later in this file); the
    // webhook verifies it still belongs to the channel before using it.
    nextSeriesId: uuid('next_series_id'),
    createdById: uuid('created_by_id'),
    createdAt: timestamp('created_at', { precision: 3 }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { precision: 3 }).notNull(),
  },
  (ChannelLiveStream) => ({
    channel_live_stream_channel_fkey: foreignKey({
      name: 'channel_live_stream_channel_fkey',
      columns: [ChannelLiveStream.channelId],
      foreignColumns: [Channel.id],
    })
      .onDelete('cascade')
      .onUpdate('cascade'),
    channel_live_stream_createdBy_fkey: foreignKey({
      name: 'channel_live_stream_createdBy_fkey',
      columns: [ChannelLiveStream.createdById],
      foreignColumns: [AppUser.id],
    })
      .onDelete('set null')
      .onUpdate('cascade'),
  }),
);

// Simulcast (restream) targets for a channel's live stream. Mux passes the
// ingested feed through to each enabled RTMP/RTMPS target (YouTube, Facebook,
// etc.) — up to six per live stream.
export const ChannelSimulcastTarget = pgTable(
  'channel_simulcast_target',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    channelLiveStreamId: uuid('channel_live_stream_id').notNull(),
    muxSimulcastTargetId: text('mux_simulcast_target_id').notNull(),
    label: text('label'),
    url: text('url').notNull(),
    // Stream key is sent to Mux on creation and not stored (Mux treats it as
    // write-only and never returns it).
    enabled: boolean('enabled').notNull().default(true),
    // Mux simulcast target status, synced via webhooks: idle | starting |
    // broadcasting | errored.
    status: text('status').notNull().default('idle'),
    createdAt: timestamp('created_at', { precision: 3 }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { precision: 3 }).notNull(),
  },
  (ChannelSimulcastTarget) => ({
    channel_simulcast_target_liveStream_fkey: foreignKey({
      name: 'channel_simulcast_target_liveStream_fkey',
      columns: [ChannelSimulcastTarget.channelLiveStreamId],
      foreignColumns: [ChannelLiveStream.id],
    })
      .onDelete('cascade')
      .onUpdate('cascade'),
  }),
);

export const UploadState = pgTable(
  'upload_state',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    s3Key: text('s3_key').notNull().unique(),
    s3Bucket: text('s3_bucket').notNull(),
    uploadType: UploadStateType('upload_type').notNull(),
    sizeBytes: bigint('size_bytes', { mode: 'bigint' }),
    uploadRecordId: uuid('upload_record_id'),
    appUserId: uuid('app_user_id'),
    channelId: uuid('channel_id'),
    organizationId: uuid('organization_id'),
    backupStatus: BackupStatus('backup_status')
      .notNull()
      .default('NOT_BACKED_UP'),
    backupKey: text('backup_key'),
    backedUpAt: timestamp('backed_up_at', { precision: 3 }),
    createdAt: timestamp('created_at', { precision: 3 }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { precision: 3 })
      .notNull()
      .$onUpdate(() => new Date()),
    // Storage location holding s3Key (see @letschurch/s3/locations).
    storageLocation: text('storage_location').notNull(),
  },
  (UploadState) => ({
    upload_state_uploadRecord_fkey: foreignKey({
      name: 'upload_state_uploadRecord_fkey',
      columns: [UploadState.uploadRecordId],
      foreignColumns: [UploadRecord.id],
    })
      .onDelete('set null')
      .onUpdate('cascade'),
    upload_state_appUser_fkey: foreignKey({
      name: 'upload_state_appUser_fkey',
      columns: [UploadState.appUserId],
      foreignColumns: [AppUser.id],
    })
      .onDelete('set null')
      .onUpdate('cascade'),
    upload_state_channel_fkey: foreignKey({
      name: 'upload_state_channel_fkey',
      columns: [UploadState.channelId],
      foreignColumns: [Channel.id],
    })
      .onDelete('set null')
      .onUpdate('cascade'),
    upload_state_organization_fkey: foreignKey({
      name: 'upload_state_organization_fkey',
      columns: [UploadState.organizationId],
      foreignColumns: [Organization.id],
    })
      .onDelete('set null')
      .onUpdate('cascade'),
    upload_state_backup_status_idx: index('upload_state_backup_status_idx').on(
      UploadState.backupStatus,
    ),
    upload_state_upload_type_idx: index('upload_state_upload_type_idx').on(
      UploadState.uploadType,
    ),
    upload_state_storage_location_idx: index(
      'upload_state_storage_location_idx',
    ).on(UploadState.storageLocation),
  }),
);

// One row per storage-audit run (admin-triggered, read-only S3 reconciliation).
// Holds run status, a compact JSON summary (counts + capped sample findings),
// and the S3 key of the full report. Powers the admin storage-audit page and
// keeps run history. See storageAuditWorkflow.
export const StorageAudit = pgTable(
  'storage_audit',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    status: StorageAuditStatus('status').notNull().default('RUNNING'),
    triggeredById: uuid('triggered_by_id'),
    startedAt: timestamp('started_at', { precision: 3 }).notNull().defaultNow(),
    finishedAt: timestamp('finished_at', { precision: 3 }),
    // Compact summary: per-bucket/category counts + capped sample findings.
    // The full, uncapped findings live in the S3 report at reportS3Key.
    summary: jsonb('summary'),
    reportS3Key: text('report_s3_key'),
    error: text('error'),
    createdAt: timestamp('created_at', { precision: 3 }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { precision: 3 }).notNull(),
  },
  (StorageAudit) => ({
    storage_audit_triggeredBy_fkey: foreignKey({
      name: 'storage_audit_triggeredBy_fkey',
      columns: [StorageAudit.triggeredById],
      foreignColumns: [AppUser.id],
    })
      .onDelete('set null')
      .onUpdate('cascade'),
  }),
);

// Admin-editable placement policy per storage location. Locations themselves
// (buckets, credentials, caps) come from env; a location with no row here
// gets the column defaults.
export const StorageLocationPolicy = pgTable('storage_location_policy', {
  locationId: text('location_id').primaryKey(),
  // Relative share of new uploads among eligible locations; 0 = none.
  weight: integer('weight').notNull().default(1),
  // False drains the location: existing objects keep serving, nothing new
  // is placed there.
  acceptingUploads: boolean('accepting_uploads').notNull().default(true),
  updatedById: uuid('updated_by_id').references((): AnyPgColumn => AppUser.id, {
    onDelete: 'set null',
  }),
  createdAt: timestamp('created_at', { precision: 3 }).notNull().defaultNow(),
  updatedAt: timestamp('updated_at', { precision: 3 })
    .notNull()
    .defaultNow()
    .$onUpdate(() => new Date()),
});

// One row per storage move: a single upload record, one owner's images, or a
// rebalance (parent of many record moves). Tracks progress for the admin UI.
export const StorageMove = pgTable(
  'storage_move',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    kind: StorageMoveKind('kind').notNull(),
    status: StorageMoveStatus('status').notNull().default('PENDING'),
    parentId: uuid('parent_id').references((): AnyPgColumn => StorageMove.id, {
      onDelete: 'cascade',
    }),
    sourceLocation: text('source_location').notNull(),
    // Null for a drain whose children each pick a target via placement.
    targetLocation: text('target_location'),
    uploadRecordId: uuid('upload_record_id').references(
      (): AnyPgColumn => UploadRecord.id,
      { onDelete: 'set null' },
    ),
    imageOwner: StorageImageOwner('image_owner'),
    imageOwnerId: uuid('image_owner_id'),
    // Rebalance goal + options, e.g. { type: 'bytes', bytes, concurrency }.
    goal: jsonb('goal'),
    totalBytes: bigint('total_bytes', { mode: 'bigint' })
      .notNull()
      .default(sql`0`),
    copiedBytes: bigint('copied_bytes', { mode: 'bigint' })
      .notNull()
      .default(sql`0`),
    totalItems: integer('total_items').notNull().default(0),
    completedItems: integer('completed_items').notNull().default(0),
    failedItems: integer('failed_items').notNull().default(0),
    workflowId: text('workflow_id'),
    triggeredById: uuid('triggered_by_id').references(
      (): AnyPgColumn => AppUser.id,
      { onDelete: 'set null' },
    ),
    error: text('error'),
    startedAt: timestamp('started_at', { precision: 3 }),
    finishedAt: timestamp('finished_at', { precision: 3 }),
    createdAt: timestamp('created_at', { precision: 3 }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { precision: 3 })
      .notNull()
      .defaultNow()
      .$onUpdate(() => new Date()),
  },
  (StorageMove) => ({
    storage_move_parent_idx: index('storage_move_parent_idx').on(
      StorageMove.parentId,
    ),
    storage_move_status_idx: index('storage_move_status_idx').on(
      StorageMove.status,
    ),
  }),
);

export const UploadRecord = pgTable(
  'upload_record',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    creationOperationId: text('creation_operation_id'),
    creationRequestFingerprint: text('creation_request_fingerprint'),
    title: text('title'),
    description: text('description'),
    // When an editor last changed the title or description. Moderation
    // treats it as new content, like a new transcript.
    metadataEditedAt: timestamp('metadata_edited_at', { precision: 3 }),
    appUserId: uuid('app_user_id').notNull(),
    license: UploadLicense('license').notNull(),
    channelId: uuid('channel_id').notNull(),
    visibility: UploadVisibility('visibility').notNull(),
    uploadSizeBytes: bigint('upload_size_bytes', { mode: 'bigint' }),
    // Storage location of this record's ingest source and public artifacts
    // (always paired; see @letschurch/s3/locations). Thumbnail paths live here.
    storageLocation: text('storage_location').notNull(),
    // Measured bytes under `{id}/` in the public bucket (null until measured).
    publicSizeBytes: bigint('public_size_bytes', { mode: 'bigint' }),
    // Estimated public bytes held against the location's cap until the
    // processed output is measured.
    publicReservedBytes: bigint('public_reserved_bytes', { mode: 'bigint' }),
    // Set while a storage move is copying this record; blocks re-uploads and
    // re-processing until the move flips or rolls back.
    storageMoveId: uuid('storage_move_id'),
    // Set while processing is parked because no location can fit this
    // record's processed output; cleared once it proceeds.
    storageWaitingSince: timestamp('storage_waiting_since', { precision: 3 }),
    uploadFinalized: boolean('upload_finalized').notNull().default(false),
    uploadFinalizedAt: timestamp('upload_finalized_at', { precision: 3 }),
    uploadFinalizedById: uuid('upload_finalized_by_id'),
    finalizedUploadKey: text('finalized_upload_key'),
    originalFileName: text('original_file_name'),
    probe: jsonb('probe'),
    defaultThumbnailPath: text('default_thumbnail_path'),
    defaultThumbnailBlurhash: text('default_thumbnail_blurhash'),
    overrideThumbnailPath: text('override_thumbnail_path'),
    overrideThumbnailBlurhash: text('override_thumbnail_blurhash'),
    // The frame transcoding picked as this upload's automatic thumbnail, kept
    // even while the editor shows the channel default instead (when
    // `defaultThumbnailPath` is null) so they can switch back to it. Null on
    // rows transcoded before this existed; `defaultThumbnailPath` then still
    // holds the automatic frame until a revert copies it here.
    autoThumbnailPath: text('auto_thumbnail_path'),
    autoThumbnailBlurhash: text('auto_thumbnail_blurhash'),
    // The editor's last uploaded custom image, kept while another thumbnail
    // is shown so they can switch back to it. Null on rows whose upload
    // predates this; their override (if it's an uploaded image, not a picked
    // frame) is copied here when the editor switches away from it.
    customThumbnailPath: text('custom_thumbnail_path'),
    customThumbnailBlurhash: text('custom_thumbnail_blurhash'),
    // Set when a channel editor reverts the upload to the channel's default
    // thumbnail. Reprocessing then keeps generating frames but no longer
    // installs an auto-generated default; picking or uploading a thumbnail
    // clears it.
    useChannelDefaultThumbnail: boolean('use_channel_default_thumbnail')
      .notNull()
      .default(false),
    // When an editor last chose this upload's thumbnail (uploaded an image,
    // picked a frame, or reset it). A custom image finishing processing after
    // a later choice is discarded rather than overwriting it.
    thumbnailChosenAt: timestamp('thumbnail_chosen_at', { precision: 3 }),
    thumbnailCount: integer('thumbnail_count'),
    // When the timeline storyboard (storyboard.vtt + storyboard_NNN.jpg sprite
    // sheets in the public bucket) was last generated. Null until then; the
    // player only asks for the storyboard once it exists.
    storyboardGeneratedAt: timestamp('storyboard_generated_at', {
      precision: 3,
    }),
    // When backfillAnnotationsWorkflow last finished every step for the
    // upload, reindexing included; null if it never has. Lets a stopped
    // backfill resume without repeating or missing uploads.
    annotationsBackfilledAt: timestamp('annotations_backfilled_at', {
      precision: 3,
    }),
    lengthSeconds: doublePrecision('length_seconds'),
    createdAt: timestamp('created_at', { precision: 3 }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { precision: 3 })
      .notNull()
      .$onUpdate(() => new Date()),
    publishedAt: timestamp('published_at', { precision: 3 })
      .notNull()
      .defaultNow(),
    // Scheduled publishing: while set, the upload stays PRIVATE and
    // scheduledPublishUploadWorkflow flips `visibility` to
    // `scheduledVisibility` at this time, then clears both columns. These
    // columns are the source of truth; the workflow is only the timer and
    // re-reads them before acting.
    scheduledPublishAt: timestamp('scheduled_publish_at', { precision: 3 }),
    scheduledVisibility: UploadVisibility('scheduled_visibility'),
    transcodingStartedAt: timestamp('transcoding_started_at', { precision: 3 }),
    transcodingFinishedAt: timestamp('transcoding_finished_at', {
      precision: 3,
    }),
    transcodingProgress: doublePrecision('transcoding_progress')
      .notNull()
      .default(0),
    transcribingStartedAt: timestamp('transcribing_started_at', {
      precision: 3,
    }),
    transcribingFinishedAt: timestamp('transcribing_finished_at', {
      precision: 3,
    }),
    transcribingProgress: doublePrecision('transcribing_progress')
      .notNull()
      .default(0),
    // ISO 639-1 code Whisper detected for the audio (e.g. 'en', 'sv', 'el').
    // Null until transcribed. Transcripts from before detection was restored
    // (Dec 2026) say 'en' even when the speech wasn't.
    transcriptLanguage: text('transcript_language'),
    // ISO 639-1 code an editor set because Whisper detected the wrong
    // language. Transcription is forced to it, and search uses it in place of
    // transcriptLanguage. Null means detect.
    languageOverride: text('language_override'),
    // The speech model that wrote the transcript (util/transcript-engine.ts
    // names them). Null for transcripts from before this was tracked, which
    // are all Whisper's.
    transcriptEngine: text('transcript_engine'),
    deletedAt: timestamp('deleted_at', { precision: 3 }),
    variants: UploadVariant('variants').array().notNull(),
    score: doublePrecision('score').notNull().default(0),
    scoreStaleAt: timestamp('score_stale_at', { precision: 3 }).defaultNow(),
    scoreInvalidationVersion: integer('score_invalidation_version')
      .notNull()
      .default(0),
    userCommentsEnabled: boolean('user_comments_enabled')
      .notNull()
      .default(true),
    downloadsEnabled: boolean('downloads_enabled').notNull().default(true),
    // Replaced by transcodePipelineVersion. Kept so servers from before that can
    // still write it during a deploy; drop it in a later one.
    pipelineVersion: integer('pipeline_version').notNull().default(2),
    // Recorded by the transcode.
    transcodePipelineVersion: integer('transcode_pipeline_version')
      .notNull()
      .default(2),
    // Recorded once the transcript, annotations and summary are all done.
    transcriptPipelineVersion: integer('transcript_pipeline_version')
      .notNull()
      .default(1),
    // How the most recent transcode encoded this upload.
    //   transcodeEncoder — 'libx264' (software) or 'h264_ama' (MA35
    //     hardware); null for uploads transcoded before this was tracked
    //     (their encoder is genuinely unknown).
    transcodeEncoder: TranscodeEncoder('transcode_encoder'),
    // Display summary (frontend Summary tab). Populated by the summarize-upload
    // activity after transcript paragraphs land.
    summary: text('summary'),
    // Search-optimized restatement (concepts/entities/scripture refs); never
    // rendered to users, exists only to be embedded for similarity search.
    searchSummary: text('search_summary'),
    // 1536-dim OpenAI text-embedding-3-small vectors. Stored only: OpenSearch
    // does the similarity search, so there's no vector index. The `_vec`
    // column names are left from the move off JSONB (2026-12), which added
    // them beside the JSONB columns to avoid rewriting the tables.
    summaryEmbedding: vector('summary_embedding_vec', { dimensions: 1536 }),
    searchSummaryEmbedding: vector('search_summary_embedding_vec', {
      dimensions: 1536,
    }),
    summarizedAt: timestamp('summarized_at', { precision: 3 }),
    // YouTube-style outline panel: per-section description tied to one
    // OUTLINE annotation. Populated by the summarize activity, which
    // reads outlines from `annotation` (written by annotate first) and
    // generates a 2-3 sentence description for each section. Empty
    // array when the upload has no outlines or summarize hasn't run.
    //   { id: <annotation.id>, description: string }
    // Frontend joins this with the annotation table for titles +
    // paragraph anchors (which give the start/end timestamps).
    sections: jsonb('sections')
      .$type<Array<{ id: string; description: string }>>()
      .notNull()
      .default([]),
    // Live broadcast (Mux) fields. A broadcast is a single UploadRecord that
    // plays Mux's live HLS while `is_live_broadcast` is true and the CDN
    // variants haven't landed yet; once the recording is imported and
    // transcoded, the same record serves our CDN exactly like any other VOD.
    //   muxAssetId — the per-broadcast Mux asset (the recording).
    //   muxPlaybackId — playback id for the live HLS manifest.
    isLiveBroadcast: boolean('is_live_broadcast').notNull().default(false),
    // Set when a record is created together with its multipart upload (the
    // public API and the mirror extension). If the upload still isn't
    // finalized by then, the stale-upload sweeper deletes the record and
    // releases its storage reservation. Null (dashboard drafts, live
    // broadcasts) is never swept.
    abandonAfter: timestamp('abandon_after', { precision: 3 }),
    muxAssetId: text('mux_asset_id'),
    muxPlaybackId: text('mux_playback_id'),
    liveStartedAt: timestamp('live_started_at', { precision: 3 }),
    liveEndedAt: timestamp('live_ended_at', { precision: 3 }),
    announcement: UploadAnnouncement('announcement')
      .notNull()
      .default('PENDING'),
    // The title is still a guess from the file name: nobody has saved the
    // details yet. Followers aren't told about it until then.
    awaitingDetails: boolean('awaiting_details').notNull().default(false),
    // While `announcement` is PENDING: since when it could have been announced,
    // if not for waiting to be screened and saved. Set by the announcer,
    // which stops waiting after a day.
    announceableSince: timestamp('announceable_since', { precision: 3 }),
  },
  (UploadRecord) => ({
    // For finding a channel's few uploads not announced yet.
    upload_record_announcement_pending_idx: index(
      'upload_record_announcement_pending_idx',
    )
      .on(UploadRecord.publishedAt)
      .where(sql`${UploadRecord.announcement} = 'PENDING'`),
    upload_record_storageMove_fkey: foreignKey({
      name: 'upload_record_storageMove_fkey',
      columns: [UploadRecord.storageMoveId],
      foreignColumns: [StorageMove.id],
    }).onDelete('set null'),
    upload_record_storage_location_idx: index(
      'upload_record_storage_location_idx',
    ).on(UploadRecord.storageLocation),
    upload_record_createdBy_fkey: foreignKey({
      name: 'upload_record_createdBy_fkey',
      columns: [UploadRecord.appUserId],
      foreignColumns: [AppUser.id],
    })
      .onDelete('restrict')
      .onUpdate('cascade'),
    upload_record_channel_fkey: foreignKey({
      name: 'upload_record_channel_fkey',
      columns: [UploadRecord.channelId],
      foreignColumns: [Channel.id],
    })
      .onDelete('cascade')
      .onUpdate('cascade'),
    upload_record_uploadFinalizedBy_fkey: foreignKey({
      name: 'upload_record_uploadFinalizedBy_fkey',
      columns: [UploadRecord.uploadFinalizedById],
      foreignColumns: [AppUser.id],
    })
      .onDelete('set null')
      .onUpdate('cascade'),
    upload_record_created_at_id_idx: index(
      'upload_record_created_at_id_idx',
    ).on(UploadRecord.createdAt, UploadRecord.id),
    upload_record_mux_asset_id_unique_idx: uniqueIndex(
      'upload_record_mux_asset_id_unique_idx',
    ).on(UploadRecord.muxAssetId),
    upload_record_creation_operation_id_unique_idx: uniqueIndex(
      'upload_record_creation_operation_id_unique_idx',
    ).on(UploadRecord.creationOperationId),
    upload_record_score_idx: index('upload_record_score_idx').on(
      UploadRecord.score,
    ),
    upload_record_score_stale_at_idx: index(
      'upload_record_score_stale_at_idx',
    ).on(UploadRecord.scoreStaleAt),
  }),
);

export const TranscriptParagraph = pgTable(
  'transcript_paragraph',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    uploadRecordId: uuid('upload_record_id').notNull(),
    // Paragraph order within the upload.
    order: integer('order').notNull(),
    // Seconds (matches the worker's transcript.json word/segment timings).
    start: doublePrecision('start').notNull(),
    end: doublePrecision('end').notNull(),
    // Worker-local speaker label (e.g. SPEAKER_00); not yet surfaced in the UI.
    speaker: text('speaker'),
    // 192-dim titanet embedding for this paragraph's speaker (denormalized;
    // speaker identity/dedup is a later concern).
    speakerEmbedding: vector('speaker_embedding_vec', { dimensions: 192 }),
    text: text('text').notNull(),
    // Per-word timings for in-player word-level highlighting.
    words: jsonb('words')
      .$type<Array<{ word: string; start: number; end: number }>>()
      .notNull(),
    // 1536-dim OpenAI text-embedding-3-small vector for this paragraph's text
    // (semantic search signal). Stored only, like UploadRecord's embeddings.
    embedding: vector('embedding_vec', { dimensions: 1536 }),
  },
  (TranscriptParagraph) => ({
    transcript_paragraph_uploadRecord_fkey: foreignKey({
      name: 'transcript_paragraph_uploadRecord_fkey',
      columns: [TranscriptParagraph.uploadRecordId],
      foreignColumns: [UploadRecord.id],
    })
      .onDelete('cascade')
      .onUpdate('cascade'),
    TranscriptParagraph_uploadRecordId_order_idx: uniqueIndex(
      'transcript_paragraph_upload_record_id_order_idx',
    ).on(TranscriptParagraph.uploadRecordId, TranscriptParagraph.order),
  }),
);

// A machine translation of one transcript paragraph (today only into English,
// for non-English transcripts). Paragraph order and timing are shared with the
// original, so captions and the transcript view can switch languages without
// re-segmenting. Translated words have no audio timings of their own: `words`
// spreads the paragraph's duration over them by character length.
//
// Annotations stay single rows on the original paragraph (their scripture
// reference is language-neutral). `annotations` places them in this
// translation: the word range an inline annotation (BIBLE/KEYWORD) covers
// here, and the translated title of an OUTLINE heading. An annotation missing
// from the list just isn't shown in this language.
export const TranscriptParagraphTranslation = pgTable(
  'transcript_paragraph_translation',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    paragraphId: uuid('paragraph_id').notNull(),
    // ISO 639-1 target language, e.g. 'en'.
    language: text('language').notNull(),
    text: text('text').notNull(),
    words: jsonb('words')
      .$type<Array<{ word: string; start: number; end: number }>>()
      .notNull(),
    annotations: jsonb('annotations')
      .$type<
        Array<{
          annotationId: string;
          startWord: number | null;
          endWord: number | null;
          title?: string;
          // Kind and original word range, to re-match an annotation that a
          // rewrite gave a new id (the Scripture backfill re-inserts BIBLE).
          kind?: 'OUTLINE' | 'BIBLE' | 'KEYWORD';
          sourceStartWord?: number | null;
          sourceEndWord?: number | null;
        }>
      >()
      .notNull(),
    model: text('model').notNull(),
    createdAt: timestamp('created_at', { precision: 3 }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { precision: 3 }).notNull(),
  },
  (TranscriptParagraphTranslation) => ({
    transcript_paragraph_translation_paragraph_fkey: foreignKey({
      name: 'transcript_paragraph_translation_paragraph_fkey',
      columns: [TranscriptParagraphTranslation.paragraphId],
      foreignColumns: [TranscriptParagraph.id],
    })
      .onDelete('cascade')
      .onUpdate('cascade'),
    transcript_paragraph_translation_paragraph_language_idx: uniqueIndex(
      'transcript_paragraph_translation_paragraph_language_idx',
    ).on(
      TranscriptParagraphTranslation.paragraphId,
      TranscriptParagraphTranslation.language,
    ),
  }),
);

// An upload's title, description and summary in another language (English
// for now), so search matches a non-English sermon's metadata with an English
// query. `sourceHash` hashes the original text the translation was made from
// (see temporal/src/util/upload-metadata-hash.ts): when it no longer matches,
// the translation is stale.
export const UploadTranslation = pgTable(
  'upload_translation',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    uploadRecordId: uuid('upload_record_id').notNull(),
    // ISO 639-1 target language, e.g. 'en'.
    language: text('language').notNull(),
    title: text('title'),
    description: text('description'),
    summary: text('summary'),
    sourceHash: text('source_hash').notNull(),
    // Hash of upload_record.search_summary once it was put into English in
    // place (uploads summarized before the summary prompt wrote it in
    // English). Null until then: the metadata backfill lists those.
    searchSummaryHash: text('search_summary_hash'),
    model: text('model').notNull(),
    createdAt: timestamp('created_at', { precision: 3 }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { precision: 3 }).notNull(),
  },
  (UploadTranslation) => ({
    upload_translation_upload_record_fkey: foreignKey({
      name: 'upload_translation_upload_record_fkey',
      columns: [UploadTranslation.uploadRecordId],
      foreignColumns: [UploadRecord.id],
    })
      .onDelete('cascade')
      .onUpdate('cascade'),
    upload_translation_upload_record_language_idx: uniqueIndex(
      'upload_translation_upload_record_language_idx',
    ).on(UploadTranslation.uploadRecordId, UploadTranslation.language),
  }),
);

// Persisted "story window" embeddings. A window concatenates WINDOW_SIZE
// consecutive paragraphs (see temporal/src/util/windows.ts); its text has no
// vector of its own, so before this table every reindex re-embedded every
// window of every upload from scratch — the dominant cost of a full pass.
//
// `textHash` makes reuse self-invalidating: the cache key is the window's
// concatenated text, so any paragraph rewrite (re-transcribe, diarization
// merge) changes the hash and forces a re-embed without the paragraph writers
// needing to know this table exists. Rows for windows that no longer exist are
// pruned at index time.
export const TranscriptWindow = pgTable(
  'transcript_window',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    uploadRecordId: uuid('upload_record_id').notNull(),
    // Paragraph `order` bounds of the window, inclusive. `startOrder` is the
    // stable per-upload identity of a window (stride is fixed).
    startOrder: integer('start_order').notNull(),
    endOrder: integer('end_order').notNull(),
    // Seconds, mirroring transcript_paragraph.start/end.
    start: doublePrecision('start').notNull(),
    end: doublePrecision('end').notNull(),
    // sha256 of the window's concatenated text — the reuse key (see above).
    textHash: text('text_hash').notNull(),
    // 1536-dim OpenAI text-embedding-3-small vector. Stored only, like
    // UploadRecord's embeddings. Nullable only because making it NOT NULL
    // would lock the table for a full scan; every writer sets it.
    embedding: vector('embedding_vec', { dimensions: 1536 }),
  },
  (TranscriptWindow) => ({
    transcript_window_uploadRecord_fkey: foreignKey({
      name: 'transcript_window_uploadRecord_fkey',
      columns: [TranscriptWindow.uploadRecordId],
      foreignColumns: [UploadRecord.id],
    })
      .onDelete('cascade')
      .onUpdate('cascade'),
    TranscriptWindow_uploadRecordId_startOrder_idx: uniqueIndex(
      'transcript_window_upload_record_id_start_order_idx',
    ).on(TranscriptWindow.uploadRecordId, TranscriptWindow.startOrder),
  }),
);

export const Annotation = pgTable(
  'annotation',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    paragraphId: uuid('paragraph_id').notNull(),
    kind: AnnotationKind('kind').notNull(),
    // Half-open word range [startWord, endWord) into paragraph.words[].
    // Set for inline kinds (BIBLE, KEYWORD, ORIGINAL); null for block kinds (OUTLINE
    // attaches to the whole paragraph as "this paragraph opens a section").
    // Word-level (not char) granularity is robust to the LLM lightly editing
    // surrounding text — at worst we lose an annotation, never cut a word.
    startWord: integer('start_word'),
    endWord: integer('end_word'),
    // The LLM's verbatim span (as it returned it). Debug-only: the canonical
    // text-of-record for an inline annotation is `words[startWord..endWord]`
    // on the parent paragraph, and OUTLINE titles live in `metadata.title`.
    // We keep `rawSpan` so SELECT statements show what each row covers
    // without joining + slicing, and so we can audit cases where the LLM's
    // span drifts from the canonical word-tokenization. Null for OUTLINE
    // (no span exists).
    rawSpan: text('raw_span'),
    // The only multiplexed column — kind-specific payload. Typed at usage
    // sites with a small zod schema:
    //   OUTLINE: { level: 1 | 2 | 3, title: string }
    //   BIBLE:   { book: string /* OSIS, e.g. "1Cor" */, chapter: number,
    //              verse?: number, endChapter?: number, endVerse?: number }
    //   KEYWORD: {} (placeholder for future per-keyword metadata)
    //   ORIGINAL: { language: 'el' | 'he' | 'arc', text: string, words: Array<{
    //              word, transliteration, strongs, lemma, meaning }> } — what was
    //              said in Greek, Hebrew or Aramaic over the words as heard.
    //              Written with the transcript, not by annotateTranscript.
    metadata: jsonb('metadata').$type<Record<string, unknown>>().notNull(),
    createdAt: timestamp('created_at', { precision: 3 }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { precision: 3 }).notNull(),
  },
  (Annotation) => ({
    annotation_paragraph_fkey: foreignKey({
      name: 'annotation_paragraph_fkey',
      columns: [Annotation.paragraphId],
      foreignColumns: [TranscriptParagraph.id],
    })
      .onDelete('cascade')
      .onUpdate('cascade'),
    annotation_paragraph_kind_idx: index('annotation_paragraph_kind_idx').on(
      Annotation.paragraphId,
      Annotation.kind,
    ),
  }),
);

// One automated moderation screen per upload, against the Terms and the
// Statement of Theology. `moderateUploadWorkflow` writes the Jev screen
// (decision + per-policy-area probabilities); when that flags the upload it
// adds an LLM second opinion (`llm*`) and the row waits in the admin queue
// (`status = PENDING`). The automatic post-transcribe run skips uploads the
// current policy already screened since their latest transcript; an admin
// re-screen replaces the screen, the LLM judgement and any review.
// `policyVersion` is a hash of the policy text, so screens from an older
// policy can be told apart.
export const UploadModeration = pgTable(
  'upload_moderation',
  {
    uploadRecordId: uuid('upload_record_id').primaryKey(),
    status: UploadModerationStatus('status').notNull(),
    policyVersion: text('policy_version').notNull(),
    screenModel: text('screen_model').notNull(),
    // 'allow' | 'review' | 'reject'
    screenDecision: text('screen_decision').notNull(),
    screenDecisionProbabilities: jsonb('screen_decision_probabilities')
      .$type<Record<string, number>>()
      .notNull(),
    // Policy area id -> probability of a violation (max over chunks).
    screenAreas: jsonb('screen_areas')
      .$type<Record<string, number>>()
      .notNull(),
    screenChunks: integer('screen_chunks').notNull(),
    screenedAt: timestamp('screened_at', { precision: 3 }).notNull(),
    // When the screen that follows processing began: the first sure to have
    // read the whole transcript. An edit's screen can come before it.
    transcriptScreenedAt: timestamp('transcript_screened_at', { precision: 3 }),
    llmModel: text('llm_model'),
    // 'allow' | 'review' | 'reject'
    llmDecision: text('llm_decision'),
    llmAreas: jsonb('llm_areas').$type<string[]>(),
    llmConfidence: doublePrecision('llm_confidence'),
    llmRationale: text('llm_rationale'),
    llmEvidence: text('llm_evidence'),
    llmJudgedAt: timestamp('llm_judged_at', { precision: 3 }),
    reviewedById: uuid('reviewed_by_id'),
    reviewedAt: timestamp('reviewed_at', { precision: 3 }),
    reviewNote: text('review_note'),
    // When the site admin was last emailed about this upload, so it's
    // announced once between admin decisions and alerts can be capped.
    alertedAt: timestamp('alerted_at', { precision: 3 }),
    createdAt: timestamp('created_at', { precision: 3 }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { precision: 3 }).notNull(),
  },
  (UploadModeration) => ({
    upload_moderation_uploadRecord_fkey: foreignKey({
      name: 'upload_moderation_uploadRecord_fkey',
      columns: [UploadModeration.uploadRecordId],
      foreignColumns: [UploadRecord.id],
    })
      .onDelete('cascade')
      .onUpdate('cascade'),
    upload_moderation_reviewedBy_fkey: foreignKey({
      name: 'upload_moderation_reviewedBy_fkey',
      columns: [UploadModeration.reviewedById],
      foreignColumns: [AppUser.id],
    })
      .onDelete('set null')
      .onUpdate('cascade'),
    upload_moderation_status_screened_at_idx: index(
      'upload_moderation_status_screened_at_idx',
    ).on(UploadModeration.status, UploadModeration.screenedAt),
  }),
);

// One automated moderation screen per comment, like UploadModeration: the
// Jev screen, an LLM second opinion when it flags the comment, and the admin
// review. Confirming a violation hides the comment (UploadUserComment
// .hiddenAt); nothing is hidden automatically.
export const CommentModeration = pgTable(
  'comment_moderation',
  {
    commentId: uuid('comment_id').primaryKey(),
    status: UploadModerationStatus('status').notNull(),
    policyVersion: text('policy_version').notNull(),
    screenModel: text('screen_model').notNull(),
    // 'allow' | 'review' | 'reject'
    screenDecision: text('screen_decision').notNull(),
    screenDecisionProbabilities: jsonb('screen_decision_probabilities')
      .$type<Record<string, number>>()
      .notNull(),
    // Policy area id -> probability of a violation.
    screenAreas: jsonb('screen_areas')
      .$type<Record<string, number>>()
      .notNull(),
    screenedAt: timestamp('screened_at', { precision: 3 }).notNull(),
    llmModel: text('llm_model'),
    llmDecision: text('llm_decision'),
    llmAreas: jsonb('llm_areas').$type<string[]>(),
    llmConfidence: doublePrecision('llm_confidence'),
    llmRationale: text('llm_rationale'),
    llmJudgedAt: timestamp('llm_judged_at', { precision: 3 }),
    reviewedById: uuid('reviewed_by_id'),
    reviewedAt: timestamp('reviewed_at', { precision: 3 }),
    reviewNote: text('review_note'),
    // When the site admin was emailed about this comment.
    alertedAt: timestamp('alerted_at', { precision: 3 }),
    createdAt: timestamp('created_at', { precision: 3 }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { precision: 3 }).notNull(),
  },
  (CommentModeration) => ({
    comment_moderation_comment_fkey: foreignKey({
      name: 'comment_moderation_comment_fkey',
      columns: [CommentModeration.commentId],
      foreignColumns: [UploadUserComment.id],
    })
      .onDelete('cascade')
      .onUpdate('cascade'),
    comment_moderation_reviewedBy_fkey: foreignKey({
      name: 'comment_moderation_reviewedBy_fkey',
      columns: [CommentModeration.reviewedById],
      foreignColumns: [AppUser.id],
    })
      .onDelete('set null')
      .onUpdate('cascade'),
    comment_moderation_status_screened_at_idx: index(
      'comment_moderation_status_screened_at_idx',
    ).on(CommentModeration.status, CommentModeration.screenedAt),
  }),
);

// What an admin has to go on when approving a channel or organization: the
// creator's private notes and the background research
// (docs/approval-research.md). Exactly one owner is set. Kept off the owner's
// own row, which public queries read. Owners created before this existed have
// no row until an admin runs the research.
export const ApprovalRequest = pgTable(
  'approval_request',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    channelId: uuid('channel_id').unique('approval_request_channel_id_key'),
    organizationId: uuid('organization_id').unique(
      'approval_request_organization_id_key',
    ),
    // Who sent it in. They can leave the channel or church while it waits.
    creatorId: uuid('creator_id'),
    // Shown only to site admins (and given to the research agent).
    reviewerNotes: text('reviewer_notes'),
    researchStatus: ApprovalResearchStatus('research_status')
      .notNull()
      .default('PENDING'),
    // Parse with approvalReportSchema / approvalChecksSchema
    // (@letschurch/temporal/util/approval-report).
    report: jsonb('report').$type<unknown>(),
    checks: jsonb('checks').$type<unknown>(),
    // Approval question id -> probability, from Jev.
    screen: jsonb('screen').$type<Record<string, number>>(),
    researchModel: text('research_model'),
    // Which hosted browser read the pages; null when none was available.
    browserProvider: text('browser_provider'),
    researchedAt: timestamp('researched_at', { precision: 3 }),
    createdAt: timestamp('created_at', { precision: 3 }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { precision: 3 })
      .notNull()
      .$onUpdate(() => new Date()),
  },
  (ApprovalRequest) => ({
    approval_request_channel_fkey: foreignKey({
      name: 'approval_request_channel_fkey',
      columns: [ApprovalRequest.channelId],
      foreignColumns: [Channel.id],
    })
      .onDelete('cascade')
      .onUpdate('cascade'),
    approval_request_organization_fkey: foreignKey({
      name: 'approval_request_organization_fkey',
      columns: [ApprovalRequest.organizationId],
      foreignColumns: [Organization.id],
    })
      .onDelete('cascade')
      .onUpdate('cascade'),
    approval_request_creator_fkey: foreignKey({
      name: 'approval_request_creator_fkey',
      columns: [ApprovalRequest.creatorId],
      foreignColumns: [AppUser.id],
    })
      .onDelete('set null')
      .onUpdate('cascade'),
    approval_request_one_owner: check(
      'approval_request_one_owner',
      sql`num_nonnulls(${ApprovalRequest.channelId}, ${ApprovalRequest.organizationId}) = 1`,
    ),
  }),
);

// One automated moderation screen per uploaded image (avatar, cover or custom
// thumbnail), keyed by the image's path in the public bucket, which is unique
// to each upload of it. Exactly one owner is set, by `imageType`. The owner's
// own path column says whether the image is still in use. A replaced avatar or
// cover leaves the queue; a replaced thumbnail stays, since its file does too.
// Images go live before they are screened; an admin's removal clears the
// owner's path.
export const ImageModeration = pgTable(
  'image_moderation',
  {
    path: text('path').primaryKey(),
    imageType: UploadStateType('image_type').notNull(),
    uploadRecordId: uuid('upload_record_id'),
    channelId: uuid('channel_id'),
    organizationId: uuid('organization_id'),
    appUserId: uuid('app_user_id'),
    status: UploadModerationStatus('status').notNull(),
    policyVersion: text('policy_version').notNull(),
    screenModel: text('screen_model').notNull(),
    // 'allow' | 'review' | 'reject'
    screenDecision: text('screen_decision').notNull(),
    screenDecisionProbabilities: jsonb('screen_decision_probabilities')
      .$type<Record<string, number>>()
      .notNull(),
    // Image policy area id -> probability of a violation.
    screenAreas: jsonb('screen_areas')
      .$type<Record<string, number>>()
      .notNull(),
    screenedAt: timestamp('screened_at', { precision: 3 }).notNull(),
    reviewedById: uuid('reviewed_by_id'),
    reviewedAt: timestamp('reviewed_at', { precision: 3 }),
    reviewNote: text('review_note'),
    // When the site admin was emailed about this image.
    alertedAt: timestamp('alerted_at', { precision: 3 }),
    createdAt: timestamp('created_at', { precision: 3 }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { precision: 3 }).notNull(),
  },
  (ImageModeration) => ({
    image_moderation_uploadRecord_fkey: foreignKey({
      name: 'image_moderation_uploadRecord_fkey',
      columns: [ImageModeration.uploadRecordId],
      foreignColumns: [UploadRecord.id],
    })
      .onDelete('cascade')
      .onUpdate('cascade'),
    image_moderation_channel_fkey: foreignKey({
      name: 'image_moderation_channel_fkey',
      columns: [ImageModeration.channelId],
      foreignColumns: [Channel.id],
    })
      .onDelete('cascade')
      .onUpdate('cascade'),
    image_moderation_organization_fkey: foreignKey({
      name: 'image_moderation_organization_fkey',
      columns: [ImageModeration.organizationId],
      foreignColumns: [Organization.id],
    })
      .onDelete('cascade')
      .onUpdate('cascade'),
    image_moderation_appUser_fkey: foreignKey({
      name: 'image_moderation_appUser_fkey',
      columns: [ImageModeration.appUserId],
      foreignColumns: [AppUser.id],
    })
      .onDelete('cascade')
      .onUpdate('cascade'),
    image_moderation_reviewedBy_fkey: foreignKey({
      name: 'image_moderation_reviewedBy_fkey',
      columns: [ImageModeration.reviewedById],
      foreignColumns: [AppUser.id],
    })
      .onDelete('set null')
      .onUpdate('cascade'),
    image_moderation_status_screened_at_idx: index(
      'image_moderation_status_screened_at_idx',
    ).on(ImageModeration.status, ImageModeration.screenedAt),
    image_moderation_upload_record_id_idx: index(
      'image_moderation_upload_record_id_idx',
    ).on(ImageModeration.uploadRecordId),
    image_moderation_channel_id_idx: index(
      'image_moderation_channel_id_idx',
    ).on(ImageModeration.channelId),
  }),
);

// A printable study guide for one upload, generated on first request by
// `generateStudyGuideWorkflow` and rendered to PDF on each download. `content`
// is the validated `StudyGuideContent` from @letschurch/temporal's
// util/study-guide, with verse text and timestamps already resolved so the
// renderer needs nothing else. `version` is the generator's content version;
// a guide older than the current one is regenerated on its next request.
export const StudyGuide = pgTable(
  'study_guide',
  {
    uploadRecordId: uuid('upload_record_id').primaryKey(),
    content: jsonb('content').$type<Record<string, unknown>>().notNull(),
    version: integer('version').notNull(),
    model: text('model').notNull(),
    createdAt: timestamp('created_at', { precision: 3 }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { precision: 3 }).notNull(),
  },
  (StudyGuide) => ({
    study_guide_uploadRecord_fkey: foreignKey({
      name: 'study_guide_uploadRecord_fkey',
      columns: [StudyGuide.uploadRecordId],
      foreignColumns: [UploadRecord.id],
    })
      .onDelete('cascade')
      .onUpdate('cascade'),
  }),
);

// A named speaker identity owned by a channel. Diarized paragraph labels
// (transcript_paragraph.speaker, e.g. SPEAKER_00) are attributed to these via
// speaker_attribution; the 192-dim titanet embeddings power kNN candidate
// suggestions. slug/bio/avatar are reserved so a public profile page can be
// added later without a migration.
export const Speaker = pgTable(
  'speaker',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    channelId: uuid('channel_id').notNull(),
    name: text('name').notNull(),
    slug: text('slug').notNull(),
    bio: text('bio'),
    avatarPath: text('avatar_path'),
    avatarBlurhash: text('avatar_blurhash'),
    createdById: uuid('created_by_id'),
    createdAt: timestamp('created_at', { precision: 3 }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { precision: 3 }).notNull(),
    deletedAt: timestamp('deleted_at', { precision: 3 }),
  },
  (Speaker) => ({
    speaker_channel_fkey: foreignKey({
      name: 'speaker_channel_fkey',
      columns: [Speaker.channelId],
      foreignColumns: [Channel.id],
    })
      .onDelete('cascade')
      .onUpdate('cascade'),
    speaker_createdBy_fkey: foreignKey({
      name: 'speaker_createdBy_fkey',
      columns: [Speaker.createdById],
      foreignColumns: [AppUser.id],
    })
      .onDelete('set null')
      .onUpdate('cascade'),
    Speaker_channelId_slug_idx: uniqueIndex('speaker_channel_id_slug_key').on(
      Speaker.channelId,
      Speaker.slug,
    ),
    Speaker_channelId_idx: index('speaker_channel_id_idx').on(
      Speaker.channelId,
    ),
  }),
);

// Per-paragraph effective-label override. Lets a user reassign an individual
// paragraph to a different (or new) speaker label before attributing — fixing
// diarization splits/merges. Absent => effective label is the paragraph's
// diarization speaker. Reset on reprocess (delete+insert of paragraphs), same
// as annotations.
export const SpeakerParagraphLabel = pgTable(
  'speaker_paragraph_label',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    paragraphId: uuid('paragraph_id').notNull(),
    label: text('label').notNull(),
    createdById: uuid('created_by_id'),
    createdAt: timestamp('created_at', { precision: 3 }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { precision: 3 }).notNull(),
  },
  (SpeakerParagraphLabel) => ({
    speaker_paragraph_label_paragraph_fkey: foreignKey({
      name: 'speaker_paragraph_label_paragraph_fkey',
      columns: [SpeakerParagraphLabel.paragraphId],
      foreignColumns: [TranscriptParagraph.id],
    })
      .onDelete('cascade')
      .onUpdate('cascade'),
    speaker_paragraph_label_createdBy_fkey: foreignKey({
      name: 'speaker_paragraph_label_createdBy_fkey',
      columns: [SpeakerParagraphLabel.createdById],
      foreignColumns: [AppUser.id],
    })
      .onDelete('set null')
      .onUpdate('cascade'),
    SpeakerParagraphLabel_paragraphId_idx: uniqueIndex(
      'speaker_paragraph_label_paragraph_id_key',
    ).on(SpeakerParagraphLabel.paragraphId),
  }),
);

// Maps an (upload, effective-label) pair to a speaker identity. Labeling one
// paragraph names every paragraph with that effective label in the upload. The
// speakerId may belong to another channel only when an ACCEPTED speaker_link
// authorizes it (enforced in the tRPC layer, not by a DB constraint).
export const SpeakerAttribution = pgTable(
  'speaker_attribution',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    uploadRecordId: uuid('upload_record_id').notNull(),
    speakerLabel: text('speaker_label').notNull(),
    speakerId: uuid('speaker_id').notNull(),
    createdById: uuid('created_by_id'),
    createdAt: timestamp('created_at', { precision: 3 }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { precision: 3 }).notNull(),
  },
  (SpeakerAttribution) => ({
    speaker_attribution_uploadRecord_fkey: foreignKey({
      name: 'speaker_attribution_uploadRecord_fkey',
      columns: [SpeakerAttribution.uploadRecordId],
      foreignColumns: [UploadRecord.id],
    })
      .onDelete('cascade')
      .onUpdate('cascade'),
    speaker_attribution_speaker_fkey: foreignKey({
      name: 'speaker_attribution_speaker_fkey',
      columns: [SpeakerAttribution.speakerId],
      foreignColumns: [Speaker.id],
    })
      .onDelete('cascade')
      .onUpdate('cascade'),
    speaker_attribution_createdBy_fkey: foreignKey({
      name: 'speaker_attribution_createdBy_fkey',
      columns: [SpeakerAttribution.createdById],
      foreignColumns: [AppUser.id],
    })
      .onDelete('set null')
      .onUpdate('cascade'),
    SpeakerAttribution_uploadRecordId_speakerLabel_idx: uniqueIndex(
      'speaker_attribution_upload_record_id_speaker_label_key',
    ).on(SpeakerAttribution.uploadRecordId, SpeakerAttribution.speakerLabel),
    SpeakerAttribution_speakerId_idx: index(
      'speaker_attribution_speaker_id_idx',
    ).on(SpeakerAttribution.speakerId),
  }),
);

// A cross-channel grant: requestingChannel asks to attribute its uploads to
// another channel's speaker, approved by the owning channel (mirrors
// channel_invitation). Scope is decided at approval time: grantedUploadId set =>
// that upload only; null + ACCEPTED => channel-wide. requestedForUploadId
// records the upload the requester was labeling when they asked.
export const SpeakerLink = pgTable(
  'speaker_link',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    speakerId: uuid('speaker_id').notNull(),
    requestingChannelId: uuid('requesting_channel_id').notNull(),
    status: InvitationStatus('status').notNull().default('PENDING'),
    requestedForUploadId: uuid('requested_for_upload_id'),
    grantedUploadId: uuid('granted_upload_id'),
    requestedById: uuid('requested_by_id'),
    respondedById: uuid('responded_by_id'),
    createdAt: timestamp('created_at', { precision: 3 }).notNull().defaultNow(),
    respondedAt: timestamp('responded_at', { precision: 3 }),
  },
  (SpeakerLink) => ({
    speaker_link_speaker_fkey: foreignKey({
      name: 'speaker_link_speaker_fkey',
      columns: [SpeakerLink.speakerId],
      foreignColumns: [Speaker.id],
    })
      .onDelete('cascade')
      .onUpdate('cascade'),
    speaker_link_requestingChannel_fkey: foreignKey({
      name: 'speaker_link_requestingChannel_fkey',
      columns: [SpeakerLink.requestingChannelId],
      foreignColumns: [Channel.id],
    })
      .onDelete('cascade')
      .onUpdate('cascade'),
    speaker_link_requestedForUpload_fkey: foreignKey({
      name: 'speaker_link_requestedForUpload_fkey',
      columns: [SpeakerLink.requestedForUploadId],
      foreignColumns: [UploadRecord.id],
    })
      .onDelete('set null')
      .onUpdate('cascade'),
    speaker_link_grantedUpload_fkey: foreignKey({
      name: 'speaker_link_grantedUpload_fkey',
      columns: [SpeakerLink.grantedUploadId],
      foreignColumns: [UploadRecord.id],
    })
      .onDelete('set null')
      .onUpdate('cascade'),
    speaker_link_requestedBy_fkey: foreignKey({
      name: 'speaker_link_requestedBy_fkey',
      columns: [SpeakerLink.requestedById],
      foreignColumns: [AppUser.id],
    })
      .onDelete('set null')
      .onUpdate('cascade'),
    speaker_link_respondedBy_fkey: foreignKey({
      name: 'speaker_link_respondedBy_fkey',
      columns: [SpeakerLink.respondedById],
      foreignColumns: [AppUser.id],
    })
      .onDelete('set null')
      .onUpdate('cascade'),
    SpeakerLink_speakerId_requestingChannelId_idx: uniqueIndex(
      'speaker_link_speaker_id_requesting_channel_id_key',
    ).on(SpeakerLink.speakerId, SpeakerLink.requestingChannelId),
    SpeakerLink_requestingChannelId_idx: index(
      'speaker_link_requesting_channel_id_idx',
    ).on(SpeakerLink.requestingChannelId),
  }),
);

// A request from a speaker's OWNING channel asking the channel that owns an
// upload to tag that speaker on a specific (upload, effective-label) segment.
// The reverse of speaker_link: here the speaker owner initiates after spotting
// an untagged appearance, and the content channel (the upload's channel)
// approves — which performs the attribution. Reuses InvitationStatus.
export const SpeakerTagRequest = pgTable(
  'speaker_tag_request',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    speakerId: uuid('speaker_id').notNull(),
    uploadRecordId: uuid('upload_record_id').notNull(),
    speakerLabel: text('speaker_label').notNull(),
    status: InvitationStatus('status').notNull().default('PENDING'),
    requestedById: uuid('requested_by_id'),
    respondedById: uuid('responded_by_id'),
    createdAt: timestamp('created_at', { precision: 3 }).notNull().defaultNow(),
    respondedAt: timestamp('responded_at', { precision: 3 }),
  },
  (SpeakerTagRequest) => ({
    speaker_tag_request_speaker_fkey: foreignKey({
      name: 'speaker_tag_request_speaker_fkey',
      columns: [SpeakerTagRequest.speakerId],
      foreignColumns: [Speaker.id],
    })
      .onDelete('cascade')
      .onUpdate('cascade'),
    speaker_tag_request_uploadRecord_fkey: foreignKey({
      name: 'speaker_tag_request_uploadRecord_fkey',
      columns: [SpeakerTagRequest.uploadRecordId],
      foreignColumns: [UploadRecord.id],
    })
      .onDelete('cascade')
      .onUpdate('cascade'),
    speaker_tag_request_requestedBy_fkey: foreignKey({
      name: 'speaker_tag_request_requestedBy_fkey',
      columns: [SpeakerTagRequest.requestedById],
      foreignColumns: [AppUser.id],
    })
      .onDelete('set null')
      .onUpdate('cascade'),
    speaker_tag_request_respondedBy_fkey: foreignKey({
      name: 'speaker_tag_request_respondedBy_fkey',
      columns: [SpeakerTagRequest.respondedById],
      foreignColumns: [AppUser.id],
    })
      .onDelete('set null')
      .onUpdate('cascade'),
    SpeakerTagRequest_speaker_upload_label_idx: uniqueIndex(
      'speaker_tag_request_speaker_upload_label_key',
    ).on(
      SpeakerTagRequest.speakerId,
      SpeakerTagRequest.uploadRecordId,
      SpeakerTagRequest.speakerLabel,
    ),
    SpeakerTagRequest_uploadRecordId_idx: index(
      'speaker_tag_request_upload_record_id_idx',
    ).on(SpeakerTagRequest.uploadRecordId),
  }),
);

export const UploadUserRating = pgTable(
  'upload_user_rating',
  {
    appUserId: uuid('app_user_id').notNull(),
    uploadRecordId: uuid('upload_id').notNull(),
    rating: Rating('rating').notNull(),
    createdAt: timestamp('created_at', { precision: 3 }).notNull().defaultNow(),
  },
  (UploadUserRating) => ({
    upload_user_rating_appUser_fkey: foreignKey({
      name: 'upload_user_rating_appUser_fkey',
      columns: [UploadUserRating.appUserId],
      foreignColumns: [AppUser.id],
    })
      .onDelete('cascade')
      .onUpdate('cascade'),
    upload_user_rating_uploadRecord_fkey: foreignKey({
      name: 'upload_user_rating_uploadRecord_fkey',
      columns: [UploadUserRating.uploadRecordId],
      foreignColumns: [UploadRecord.id],
    })
      .onDelete('cascade')
      .onUpdate('cascade'),
    UploadUserRating_cpk: primaryKey({
      name: 'UploadUserRating_cpk',
      columns: [UploadUserRating.appUserId, UploadUserRating.uploadRecordId],
    }),
    upload_user_rating_upload_id_rating_idx: index(
      'upload_user_rating_upload_id_rating_idx',
    ).on(UploadUserRating.uploadRecordId, UploadUserRating.rating),
    upload_user_rating_app_user_id_rating_idx: index(
      'upload_user_rating_app_user_id_rating_idx',
    ).on(UploadUserRating.appUserId, UploadUserRating.rating),
  }),
);

export const UploadUserComment = pgTable(
  'upload_user_comment',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    createdAt: timestamp('created_at', { precision: 3 }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { precision: 3 })
      .notNull()
      .$onUpdate(() => new Date()),
    authorId: uuid('author_id').notNull(),
    uploadRecordId: uuid('upload_id').notNull(),
    replyingToId: uuid('replying_to_id'),
    text: text('text').notNull(),
    // Set when an admin confirms the comment violates the policy (comment
    // moderation): hidden from every listing, kept for the record.
    hiddenAt: timestamp('hidden_at', { precision: 3 }),
    score: doublePrecision('score').notNull().default(0),
    scoreStaleAt: timestamp('score_stale_at', { precision: 3 }).defaultNow(),
    scoreInvalidationVersion: integer('score_invalidation_version')
      .notNull()
      .default(0),
  },
  (UploadUserComment) => ({
    upload_user_comment_author_fkey: foreignKey({
      name: 'upload_user_comment_author_fkey',
      columns: [UploadUserComment.authorId],
      foreignColumns: [AppUser.id],
    })
      .onDelete('cascade')
      .onUpdate('cascade'),
    upload_user_comment_replying_to_id_idx: index(
      'upload_user_comment_replying_to_id_idx',
    ).on(UploadUserComment.replyingToId),
    upload_user_comment_score_idx: index('upload_user_comment_score_idx').on(
      UploadUserComment.score,
    ),
    upload_user_comment_score_stale_at_idx: index(
      'upload_user_comment_score_stale_at_idx',
    ).on(UploadUserComment.scoreStaleAt),
    upload_user_comment_upload_fkey: foreignKey({
      name: 'upload_user_comment_upload_fkey',
      columns: [UploadUserComment.uploadRecordId],
      foreignColumns: [UploadRecord.id],
    })
      .onDelete('cascade')
      .onUpdate('cascade'),
    upload_user_comment_replyingTo_fkey: foreignKey({
      name: 'upload_user_comment_replyingTo_fkey',
      columns: [UploadUserComment.replyingToId],
      foreignColumns: [UploadUserComment.id],
    })
      .onDelete('set null')
      .onUpdate('cascade'),
  }),
);

// One row per recipient. It is the in-app notification and also the delivery
// queue: `emailDueAt` / `pushDueAt` are set while that channel still owes the
// recipient a message, and cleared once it is sent or no longer wanted. Text
// isn't stored; it is rendered from the linked rows, and rows whose subject the
// recipient can no longer see are left out. See docs/notifications.md.
export const Notification = pgTable(
  'notification',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    appUserId: uuid('app_user_id').notNull(),
    kind: NotificationKind('kind').notNull(),
    // False when the recipient turned the in-app channel off for this kind and
    // the row exists only to deliver email or push.
    inApp: boolean('in_app').notNull().default(true),
    channelId: uuid('channel_id').notNull(),
    // Null for a failed import, which has no upload, and for NEW_UPLOAD.
    uploadRecordId: uuid('upload_record_id'),
    // NEW_UPLOAD: the uploads it groups, oldest first. Which of them to show is
    // decided when reading, since any of them can go private or be deleted.
    uploadRecordIds: uuid('upload_record_ids').array(),
    commentId: uuid('comment_id'),
    actorId: uuid('actor_id'),
    // Makes creation idempotent, per recipient.
    dedupeKey: text('dedupe_key').notNull(),
    emailDueAt: timestamp('email_due_at', { precision: 3 }),
    pushDueAt: timestamp('push_due_at', { precision: 3 }),
    readAt: timestamp('read_at', { precision: 3 }),
    createdAt: timestamp('created_at', { precision: 3 }).notNull().defaultNow(),
  },
  (Notification) => ({
    notification_appUser_fkey: foreignKey({
      name: 'notification_appUser_fkey',
      columns: [Notification.appUserId],
      foreignColumns: [AppUser.id],
    })
      .onDelete('cascade')
      .onUpdate('cascade'),
    notification_channel_fkey: foreignKey({
      name: 'notification_channel_fkey',
      columns: [Notification.channelId],
      foreignColumns: [Channel.id],
    })
      .onDelete('cascade')
      .onUpdate('cascade'),
    notification_uploadRecord_fkey: foreignKey({
      name: 'notification_uploadRecord_fkey',
      columns: [Notification.uploadRecordId],
      foreignColumns: [UploadRecord.id],
    })
      .onDelete('cascade')
      .onUpdate('cascade'),
    notification_comment_fkey: foreignKey({
      name: 'notification_comment_fkey',
      columns: [Notification.commentId],
      foreignColumns: [UploadUserComment.id],
    })
      .onDelete('cascade')
      .onUpdate('cascade'),
    notification_actor_fkey: foreignKey({
      name: 'notification_actor_fkey',
      columns: [Notification.actorId],
      foreignColumns: [AppUser.id],
    })
      .onDelete('cascade')
      .onUpdate('cascade'),
    notification_appUserId_dedupeKey_key: uniqueIndex(
      'notification_appUserId_dedupeKey_key',
    ).on(Notification.appUserId, Notification.dedupeKey),
    notification_appUserId_createdAt_idx: index(
      'notification_appUserId_createdAt_idx',
    ).on(Notification.appUserId, Notification.createdAt, Notification.id),
    notification_unread_idx: index('notification_unread_idx')
      .on(Notification.appUserId)
      .where(sql`${Notification.readAt} is null and ${Notification.inApp}`),
    notification_emailDueAt_idx: index('notification_emailDueAt_idx')
      .on(Notification.emailDueAt)
      .where(sql`${Notification.emailDueAt} is not null`),
    notification_pushDueAt_idx: index('notification_pushDueAt_idx')
      .on(Notification.pushDueAt)
      .where(sql`${Notification.pushDueAt} is not null`),
    // Postgres doesn't index foreign keys; these keep cascading deletes of
    // uploads, channels, comments and the retention sweep from scanning.
    notification_uploadRecordId_idx: index(
      'notification_uploadRecordId_idx',
    ).on(Notification.uploadRecordId),
    notification_channelId_idx: index('notification_channelId_idx').on(
      Notification.channelId,
    ),
    notification_commentId_idx: index('notification_commentId_idx').on(
      Notification.commentId,
    ),
    notification_createdAt_idx: index('notification_createdAt_idx').on(
      Notification.createdAt,
    ),
  }),
);

// A user's choices for one kind. No row means the defaults in
// @letschurch/temporal's util/notifications.
export const NotificationPreference = pgTable(
  'notification_preference',
  {
    appUserId: uuid('app_user_id').notNull(),
    kind: NotificationKind('kind').notNull(),
    inApp: boolean('in_app').notNull(),
    email: boolean('email').notNull(),
    push: boolean('push').notNull(),
    updatedAt: timestamp('updated_at', { precision: 3 }).notNull().defaultNow(),
  },
  (NotificationPreference) => ({
    NotificationPreference_cpk: primaryKey({
      name: 'NotificationPreference_cpk',
      columns: [NotificationPreference.appUserId, NotificationPreference.kind],
    }),
    notification_preference_appUser_fkey: foreignKey({
      name: 'notification_preference_appUser_fkey',
      columns: [NotificationPreference.appUserId],
      foreignColumns: [AppUser.id],
    })
      .onDelete('cascade')
      .onUpdate('cascade'),
  }),
);

// A browser (later: a device) that agreed to push. Tied to the sign-in session
// that registered it: nothing is sent once that session is signed out, revoked
// or expired.
export const PushSubscription = pgTable(
  'push_subscription',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    appUserId: uuid('app_user_id').notNull(),
    sessionId: uuid('session_id').notNull(),
    platform: PushPlatform('platform').notNull(),
    // Web: the push service URL the browser gave us. Untrusted: only ever
    // requested through safeFetch.
    endpoint: text('endpoint').notNull().unique(),
    p256dh: text('p256dh').notNull(),
    auth: text('auth').notNull(),
    createdAt: timestamp('created_at', { precision: 3 }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { precision: 3 }).notNull().defaultNow(),
  },
  (PushSubscription) => ({
    push_subscription_appUser_fkey: foreignKey({
      name: 'push_subscription_appUser_fkey',
      columns: [PushSubscription.appUserId],
      foreignColumns: [AppUser.id],
    })
      .onDelete('cascade')
      .onUpdate('cascade'),
    push_subscription_session_fkey: foreignKey({
      name: 'push_subscription_session_fkey',
      columns: [PushSubscription.sessionId],
      foreignColumns: [AppSession.id],
    })
      .onDelete('cascade')
      .onUpdate('cascade'),
    push_subscription_appUserId_idx: index(
      'push_subscription_appUserId_idx',
    ).on(PushSubscription.appUserId),
  }),
);

export const UploadUserCommentRating = pgTable(
  'upload_user_comment_rating',
  {
    appUserId: uuid('app_user_id').notNull(),
    uploadUserCommentId: uuid('upload_user_comment_id').notNull(),
    rating: Rating('rating').notNull(),
    createdAt: timestamp('created_at', { precision: 3 }).notNull().defaultNow(),
  },
  (UploadUserCommentRating) => ({
    upload_user_comment_rating_appUser_fkey: foreignKey({
      name: 'upload_user_comment_rating_appUser_fkey',
      columns: [UploadUserCommentRating.appUserId],
      foreignColumns: [AppUser.id],
    })
      .onDelete('cascade')
      .onUpdate('cascade'),
    upload_user_comment_rating_uploadUserComment_fkey: foreignKey({
      name: 'upload_user_comment_rating_uploadUserComment_fkey',
      columns: [UploadUserCommentRating.uploadUserCommentId],
      foreignColumns: [UploadUserComment.id],
    })
      .onDelete('cascade')
      .onUpdate('cascade'),
    UploadUserCommentRating_cpk: primaryKey({
      name: 'UploadUserCommentRating_cpk',
      columns: [
        UploadUserCommentRating.appUserId,
        UploadUserCommentRating.uploadUserCommentId,
      ],
    }),
    upload_user_comment_rating_upload_user_comment_id_rating_idx: index(
      'upload_user_comment_rating_upload_user_comment_id_rating_idx',
    ).on(
      UploadUserCommentRating.uploadUserCommentId,
      UploadUserCommentRating.rating,
    ),
    upload_user_comment_rating_app_user_id_rating_idx: index(
      'upload_user_comment_rating_app_user_id_rating_idx',
    ).on(UploadUserCommentRating.appUserId, UploadUserCommentRating.rating),
  }),
);

/**
 * How many distinct seconds someone must play for it to count as a play, which
 * is what the site shows as a "view". Short enough to count people who come for
 * a snippet, long enough to leave out page opens and quick exits. Changing it
 * means recomputing `upload_view.is_play` for existing rows.
 */
export const PLAY_SECONDS = 10;

export const UploadView = pgTable(
  'upload_view',
  {
    uploadRecordId: uuid('upload_record_id').notNull(),
    viewHash: bigint('view_hash', { mode: 'bigint' }).notNull(),
    appUserId: uuid('app_user_id'),
    createdAt: timestamp('created_at', { precision: 3 }).notNull().defaultNow(),
    count: integer('count').notNull().default(1),
    source: UploadViewSource('source').default('WEBSITE'),
    // How many distinct seconds this viewer played that day: the number of
    // `upload_view_second` rows, kept here so counting plays doesn't have to
    // read them.
    playedSeconds: integer('played_seconds').notNull().default(0),
    // Seconds watched of a live broadcast. Kept apart because they have no place
    // on the timeline of the recording it becomes.
    liveSeconds: integer('live_seconds').notNull().default(0),
    // Whether they played enough to count as a view: PLAY_SECONDS, or nearly
    // all of something shorter. See `secondsForPlay` in packages/web.
    isPlay: boolean('is_play').notNull().default(false),
    // Null for views from before these were recorded.
    trafficSource: UploadViewTrafficSource('traffic_source'),
    referrerHost: text('referrer_host'),
    // The time a link asked to start at (#t=…), if it did.
    startSecond: integer('start_second'),
  },
  (UploadView) => ({
    upload_view_upload_fkey: foreignKey({
      name: 'upload_view_upload_fkey',
      columns: [UploadView.uploadRecordId],
      foreignColumns: [UploadRecord.id],
    })
      .onDelete('cascade')
      .onUpdate('cascade'),
    upload_view_user_fkey: foreignKey({
      name: 'upload_view_user_fkey',
      columns: [UploadView.appUserId],
      foreignColumns: [AppUser.id],
    })
      .onDelete('set null')
      .onUpdate('cascade'),
    UploadView_cpk: primaryKey({
      name: 'UploadView_cpk',
      columns: [UploadView.uploadRecordId, UploadView.viewHash],
    }),
    upload_view_app_user_id_upload_record_id_idx: index(
      'upload_view_app_user_id_upload_record_id_idx',
    ).on(UploadView.appUserId, UploadView.uploadRecordId),
    upload_view_created_at_idx: index('upload_view_created_at_idx').on(
      UploadView.createdAt,
    ),
    // Most rows are page opens that never played, so plays get their own small
    // indexes.
    upload_view_play_upload_idx: index('upload_view_play_upload_idx')
      .on(UploadView.uploadRecordId, UploadView.createdAt)
      .where(sql`${UploadView.isPlay}`),
    upload_view_play_created_at_idx: index('upload_view_play_created_at_idx')
      .on(UploadView.createdAt)
      .where(sql`${UploadView.isPlay}`),
  }),
);

export const UploadViewSecond = pgTable(
  'upload_view_second',
  {
    uploadRecordId: uuid('upload_record_id').notNull(),
    viewHash: bigint('view_hash', { mode: 'bigint' }).notNull(),
    second: integer('second').notNull(),
  },
  (UploadViewSecond) => ({
    upload_view_second_view_fkey: foreignKey({
      name: 'upload_view_second_view_fkey',
      columns: [UploadViewSecond.uploadRecordId, UploadViewSecond.viewHash],
      foreignColumns: [UploadView.uploadRecordId, UploadView.viewHash],
    })
      .onDelete('cascade')
      .onUpdate('cascade'),
    UploadViewSecond_cpk: primaryKey({
      name: 'UploadViewSecond_cpk',
      columns: [
        UploadViewSecond.uploadRecordId,
        UploadViewSecond.viewHash,
        UploadViewSecond.second,
      ],
    }),
    upload_view_second_upload_record_id_second_idx: index(
      'upload_view_second_upload_record_id_second_idx',
    ).on(UploadViewSecond.uploadRecordId, UploadViewSecond.second),
  }),
);

export const UploadListEntry = pgTable(
  'upload_list_entry',
  {
    uploadListId: uuid('upload_list_id').notNull(),
    uploadRecordId: uuid('upload_record_id').notNull(),
    createdAt: timestamp('created_at', { precision: 3 }).notNull().defaultNow(),
    rank: integer('rank'),
  },
  (UploadListEntry) => ({
    upload_list_entry_uploadList_fkey: foreignKey({
      name: 'upload_list_entry_uploadList_fkey',
      columns: [UploadListEntry.uploadListId],
      foreignColumns: [UploadList.id],
    })
      .onDelete('cascade')
      .onUpdate('cascade'),
    upload_list_entry_upload_fkey: foreignKey({
      name: 'upload_list_entry_upload_fkey',
      columns: [UploadListEntry.uploadRecordId],
      foreignColumns: [UploadRecord.id],
    })
      .onDelete('cascade')
      .onUpdate('cascade'),
    UploadListEntry_cpk: primaryKey({
      name: 'UploadListEntry_cpk',
      columns: [UploadListEntry.uploadListId, UploadListEntry.uploadRecordId],
    }),
    upload_list_entry_upload_list_id_rank_created_at_idx: index(
      'upload_list_entry_upload_list_id_rank_created_at_idx',
    ).on(
      UploadListEntry.uploadListId,
      UploadListEntry.rank,
      UploadListEntry.createdAt,
    ),
  }),
);

export const UploadList = pgTable(
  'upload_list',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    createdAt: timestamp('created_at', { precision: 3 }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { precision: 3 })
      .notNull()
      .$onUpdate(() => new Date()),
    title: text('title').notNull(),
    authorId: uuid('author_id').notNull(),
    channelId: uuid('channel_id'),
    type: UploadListType('type').notNull(),
    visibility: UploadListVisibility('visibility').notNull().default('PUBLIC'),
  },
  (UploadList) => ({
    upload_list_author_fkey: foreignKey({
      name: 'upload_list_author_fkey',
      columns: [UploadList.authorId],
      foreignColumns: [AppUser.id],
    })
      .onDelete('cascade')
      .onUpdate('cascade'),
    upload_list_channel_fkey: foreignKey({
      name: 'upload_list_channel_fkey',
      columns: [UploadList.channelId],
      foreignColumns: [Channel.id],
    })
      .onDelete('set null')
      .onUpdate('cascade'),
    UploadList_createdAt_id_unique_idx: uniqueIndex(
      'UploadList_createdAt_id_key',
    ).on(UploadList.createdAt, UploadList.id),
  }),
);

// The series Jev picked for an upload that isn't in one yet, after its
// transcript is annotated (docs/series-suggestion-eval.md). Only kept when
// the pick is a series, not "none", at SERIES_SUGGESTION_MIN_PROBABILITY or
// above. Dismissing it keeps the row, and the upload gets no more suggestions.
export const UploadSeriesSuggestion = pgTable(
  'upload_series_suggestion',
  {
    uploadRecordId: uuid('upload_record_id').primaryKey(),
    uploadListId: uuid('upload_list_id').notNull(),
    probability: doublePrecision('probability').notNull(),
    model: text('model').notNull(),
    dismissedAt: timestamp('dismissed_at', { precision: 3 }),
    dismissedById: uuid('dismissed_by_id'),
    createdAt: timestamp('created_at', { precision: 3 }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { precision: 3 }).notNull(),
  },
  (UploadSeriesSuggestion) => ({
    upload_series_suggestion_uploadRecord_fkey: foreignKey({
      name: 'upload_series_suggestion_uploadRecord_fkey',
      columns: [UploadSeriesSuggestion.uploadRecordId],
      foreignColumns: [UploadRecord.id],
    })
      .onDelete('cascade')
      .onUpdate('cascade'),
    upload_series_suggestion_uploadList_fkey: foreignKey({
      name: 'upload_series_suggestion_uploadList_fkey',
      columns: [UploadSeriesSuggestion.uploadListId],
      foreignColumns: [UploadList.id],
    })
      .onDelete('cascade')
      .onUpdate('cascade'),
    upload_series_suggestion_dismissedBy_fkey: foreignKey({
      name: 'upload_series_suggestion_dismissedBy_fkey',
      columns: [UploadSeriesSuggestion.dismissedById],
      foreignColumns: [AppUser.id],
    })
      .onDelete('set null')
      .onUpdate('cascade'),
    upload_series_suggestion_upload_list_id_idx: index(
      'upload_series_suggestion_upload_list_id_idx',
    ).on(UploadSeriesSuggestion.uploadListId),
  }),
);

export const SearchLogEntry = pgTable(
  'search_log_entry',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    query: text('query').notNull(),
    params: jsonb('params').notNull().default('{}'),
    createdAt: timestamp('created_at', { precision: 3 }).notNull().defaultNow(),
    appUserId: uuid('app_user_id'),
    userDeletedAt: timestamp('user_deleted_at', { precision: 3 }),
    mediaCount: integer('media_count').notNull().default(0),
    transcriptCount: integer('transcript_count').notNull().default(0),
    channelCount: integer('channel_count').notNull().default(0),
  },
  (SearchLogEntry) => ({
    search_log_entry_appUser_fkey: foreignKey({
      name: 'search_log_entry_appUser_fkey',
      columns: [SearchLogEntry.appUserId],
      foreignColumns: [AppUser.id],
    })
      .onDelete('set null')
      .onUpdate('cascade'),
    search_log_entry_app_user_id_user_deleted_at_created_at_idx: index(
      'search_log_entry_app_user_id_user_deleted_at_created_at_idx',
    ).on(
      SearchLogEntry.appUserId,
      SearchLogEntry.userDeletedAt,
      SearchLogEntry.createdAt.desc().nullsFirst(),
    ),
    search_log_entry_created_at_idx: index(
      'search_log_entry_created_at_idx',
    ).on(SearchLogEntry.createdAt.desc().nullsFirst()),
  }),
);

// A download of an upload, or a podcast app fetching its episode: one row per
// upload, kind, and downloader per day (`viewHash`, as in `upload_view`).
export const UploadDownload = pgTable(
  'upload_download',
  {
    uploadRecordId: uuid('upload_record_id')
      .notNull()
      .references(() => UploadRecord.id, {
        onDelete: 'cascade',
        onUpdate: 'cascade',
      }),
    kind: UploadDownloadKind('kind').notNull(),
    viewHash: bigint('view_hash', { mode: 'bigint' }).notNull(),
    createdAt: timestamp('created_at', { precision: 3 }).notNull().defaultNow(),
  },
  (t) => [
    primaryKey({
      name: 'upload_download_pkey',
      columns: [t.uploadRecordId, t.kind, t.viewHash],
    }),
    index('upload_download_created_at_idx').on(t.createdAt),
  ],
);

// Follows and unfollows, for charting growth. Deliberately doesn't say who.
export const ChannelSubscriptionEvent = pgTable(
  'channel_subscription_event',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    channelId: uuid('channel_id')
      .notNull()
      .references(() => Channel.id, {
        onDelete: 'cascade',
        onUpdate: 'cascade',
      }),
    kind: ChannelSubscriptionEventKind('kind').notNull(),
    createdAt: timestamp('created_at', { precision: 3 }).notNull().defaultNow(),
  },
  (t) => [
    index('channel_subscription_event_channel_id_created_at_idx').on(
      t.channelId,
      t.createdAt,
    ),
  ],
);

// An upload turning up in a search, with the parts of it that matched.
export const SearchImpression = pgTable(
  'search_impression',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    uploadRecordId: uuid('upload_record_id')
      .notNull()
      .references(() => UploadRecord.id, {
        onDelete: 'cascade',
        onUpdate: 'cascade',
      }),
    // The search's logged query. Null for AI answers outside a search.
    searchLogEntryId: uuid('search_log_entry_id').references(
      () => SearchLogEntry.id,
      { onDelete: 'cascade', onUpdate: 'cascade' },
    ),
    surface: SearchImpressionSurface('surface').notNull(),
    // Who searched, as in `upload_view.view_hash`: it changes daily, and only
    // serves to tell how many different people used a search term.
    searcherHash: bigint('searcher_hash', { mode: 'bigint' }).notNull(),
    // The matching passages, in whole seconds. Parallel arrays; empty when only
    // the title or description matched.
    segmentStarts: integer('segment_starts').array().notNull(),
    segmentEnds: integer('segment_ends').array().notNull(),
    createdAt: timestamp('created_at', { precision: 3 }).notNull().defaultNow(),
  },
  (t) => [
    index('search_impression_upload_record_id_created_at_idx').on(
      t.uploadRecordId,
      t.createdAt,
    ),
    // Once per search, though its results can arrive in several lists. (Rows
    // without a search are all distinct.)
    uniqueIndex('search_impression_search_upload_surface_key').on(
      t.searchLogEntryId,
      t.uploadRecordId,
      t.surface,
    ),
    index('search_impression_created_at_idx').on(t.createdAt),
  ],
);

// Which AI answer surface produced an `ai_answer` row.
export const AiAnswerSource = pgEnum('ai_answer_source', [
  'SEARCH',
  'DIG_DEEPER',
]);

// One AI answer a user was shown: a search overview (or a single-video ask on
// the media page) or a Dig Deeper turn. Holds the question, the answer as
// streamed (with its [upload:…] citation tokens), and the cited sources. The
// row's random id is handed to the viewing browser in the stream's terminal
// frame and is what a rating targets, so feedback always refers to an answer
// the server produced. Cached search answers get a row per showing.
export const AiAnswer = pgTable(
  'ai_answer',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    source: AiAnswerSource('source').notNull(),
    question: text('question').notNull(),
    answer: text('answer').notNull(),
    sources: jsonb('sources').notNull().default('[]'),
    model: text('model').notNull(),
    // The video a single-video ask was scoped to, if any.
    uploadRecordId: uuid('upload_record_id'),
    // Signed-in viewer, if any. Only they may rate it; anonymous answers are
    // rated by whoever holds the id.
    appUserId: uuid('app_user_id'),
    // Caller-supplied browser/tab ids, kept for correlation only (never trusted
    // as identity).
    resourceId: text('resource_id').notNull(),
    threadId: text('thread_id').notNull(),
    rating: Rating('rating'),
    ratedAt: timestamp('rated_at', { precision: 3 }),
    createdAt: timestamp('created_at', { precision: 3 }).notNull().defaultNow(),
  },
  (AiAnswer) => ({
    ai_answer_appUser_fkey: foreignKey({
      name: 'ai_answer_appUser_fkey',
      columns: [AiAnswer.appUserId],
      foreignColumns: [AppUser.id],
    })
      .onDelete('set null')
      .onUpdate('cascade'),
    ai_answer_uploadRecord_fkey: foreignKey({
      name: 'ai_answer_uploadRecord_fkey',
      columns: [AiAnswer.uploadRecordId],
      foreignColumns: [UploadRecord.id],
    })
      .onDelete('set null')
      .onUpdate('cascade'),
    ai_answer_created_at_idx: index('ai_answer_created_at_idx').on(
      AiAnswer.createdAt.desc(),
    ),
    ai_answer_source_rating_rated_at_idx: index(
      'ai_answer_source_rating_rated_at_idx',
    ).on(AiAnswer.source, AiAnswer.rating, AiAnswer.ratedAt.desc()),
  }),
);

export const SavedMedia = pgTable(
  'saved_media',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    appUserId: uuid('app_user_id').notNull(),
    uploadRecordId: uuid('upload_record_id').notNull(),
    createdAt: timestamp('created_at', { precision: 3 }).notNull().defaultNow(),
  },
  (SavedMedia) => ({
    saved_media_appUser_fkey: foreignKey({
      name: 'saved_media_appUser_fkey',
      columns: [SavedMedia.appUserId],
      foreignColumns: [AppUser.id],
    })
      .onDelete('cascade')
      .onUpdate('cascade'),
    saved_media_uploadRecord_fkey: foreignKey({
      name: 'saved_media_uploadRecord_fkey',
      columns: [SavedMedia.uploadRecordId],
      foreignColumns: [UploadRecord.id],
    })
      .onDelete('cascade')
      .onUpdate('cascade'),
    SavedMedia_appUserId_uploadRecordId_unique_idx: uniqueIndex(
      'SavedMedia_appUserId_uploadRecordId_key',
    ).on(SavedMedia.appUserId, SavedMedia.uploadRecordId),
    saved_media_app_user_id_created_at_idx: index(
      'saved_media_app_user_id_created_at_idx',
    ).on(SavedMedia.appUserId, SavedMedia.createdAt),
  }),
);

export const FeaturedUpload = pgTable(
  'featured_upload',
  {
    uploadRecordId: uuid('upload_record_id').notNull().primaryKey(),
    rank: integer('rank').notNull(),
    createdAt: timestamp('created_at', { precision: 3 }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { precision: 3 })
      .notNull()
      .$onUpdate(() => new Date()),
  },
  (FeaturedUpload) => ({
    featured_upload_uploadRecord_fkey: foreignKey({
      name: 'featured_upload_uploadRecord_fkey',
      columns: [FeaturedUpload.uploadRecordId],
      foreignColumns: [UploadRecord.id],
    })
      .onDelete('cascade')
      .onUpdate('cascade'),
    FeaturedUpload_cpk: primaryKey({
      name: 'FeaturedUpload_cpk',
      columns: [FeaturedUpload.uploadRecordId],
    }),
    featured_upload_rank_idx: uniqueIndex('featured_upload_rank_idx').on(
      FeaturedUpload.rank,
    ),
  }),
);

// Global, site-wide configuration. This is a singleton table: at most one row
// (enforced by a CHECK that pins the primary key to 1). Read it via the cached
// helper in the web app (`util/maintenance`) rather than querying on every
// request.
export const SiteConfig = pgTable(
  'site_config',
  {
    id: integer('id').notNull().primaryKey().default(1),
    maintenanceMode: boolean('maintenance_mode').notNull().default(false),
    maintenanceMessage: text('maintenance_message'),
    updatedById: uuid('updated_by_id'),
    updatedAt: timestamp('updated_at', { precision: 3 }).notNull().defaultNow(),
  },
  (SiteConfig) => ({
    site_config_singleton: check(
      'site_config_singleton',
      sql`${SiteConfig.id} = 1`,
    ),
  }),
);

export const NewsletterMailingList = pgTable('newsletter_mailing_list', {
  listmonkUuid: uuid('listmonk_uuid').notNull().primaryKey(),
  name: text('name').notNull(),
  type: NewsletterListType('type').notNull().default('public'),
  optin: NewsletterListOptin('optin').notNull().default('single'),
  enabled: boolean('enabled').notNull().default(true),
  subscribeOnRegistration: boolean('subscribe_on_registration')
    .notNull()
    .default(false),
  createdAt: timestamp('created_at', { precision: 3 }).notNull().defaultNow(),
  updatedAt: timestamp('updated_at', { precision: 3 })
    .notNull()
    .$onUpdate(() => new Date()),
});

export const ChannelImportSource = pgTable(
  'channel_import_source',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    channelId: uuid('channel_id').notNull(),
    url: text('url').notNull(),
    enabled: boolean('enabled').notNull().default(true),
    cronSchedule: text('cron_schedule').notNull().default('0 1 * * *'),
    timezone: text('timezone').notNull().default('America/New_York'),
    lastImportedAt: timestamp('last_imported_at', { precision: 3 }),
    lastSuccessfulImportAt: timestamp('last_successful_import_at', {
      precision: 3,
    }),
    lastErrorAt: timestamp('last_error_at', { precision: 3 }),
    lastErrorMessage: text('last_error_message'),
    earliestImportDate: timestamp('earliest_import_date', { precision: 3 }),
    lastImportedUploadDate: timestamp('last_imported_upload_date', {
      precision: 3,
    }),
    deduplicationEnabled: boolean('deduplication_enabled')
      .notNull()
      .default(false),
    deduplicationFields: jsonb('deduplication_fields'),
    workflowId: varchar('workflow_id', { length: 255 }),
    workflowStatus: ChannelImportSourceWorkflowStatus('workflow_status')
      .notNull()
      .default('NOT_STARTED'),
    createdAt: timestamp('created_at', { precision: 3 }).notNull().defaultNow(),
    createdById: uuid('created_by_id'),
    updatedAt: timestamp('updated_at', { precision: 3 })
      .notNull()
      .$onUpdate(() => new Date()),
    updatedById: uuid('updated_by_id'),
  },
  (ChannelImportSource) => ({
    channel_import_source_channel_fkey: foreignKey({
      name: 'channel_import_source_channel_fkey',
      columns: [ChannelImportSource.channelId],
      foreignColumns: [Channel.id],
    })
      .onDelete('cascade')
      .onUpdate('cascade'),
    channel_import_source_createdBy_fkey: foreignKey({
      name: 'channel_import_source_createdBy_fkey',
      columns: [ChannelImportSource.createdById],
      foreignColumns: [AppUser.id],
    })
      .onDelete('set null')
      .onUpdate('cascade'),
    channel_import_source_updatedBy_fkey: foreignKey({
      name: 'channel_import_source_updatedBy_fkey',
      columns: [ChannelImportSource.updatedById],
      foreignColumns: [AppUser.id],
    })
      .onDelete('set null')
      .onUpdate('cascade'),
    channel_import_source_channel_id_idx: index(
      'channel_import_source_channel_id_idx',
    ).on(ChannelImportSource.channelId),
    channel_import_source_enabled_idx: index(
      'channel_import_source_enabled_idx',
    ).on(ChannelImportSource.enabled),
    channel_import_source_workflow_status_idx: index(
      'channel_import_source_workflow_status_idx',
    ).on(ChannelImportSource.workflowStatus),
  }),
);

export const ChannelImportHistoryBatch = pgTable(
  'channel_import_history_batch',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    importSourceId: uuid('import_source_id').notNull(),
    status: ChannelImportHistoryBatchStatus('status')
      .notNull()
      .default('PENDING'),
    totalItems: integer('total_items').notNull(),
    processedItems: integer('processed_items').notNull().default(0),
    lastError: text('last_error'),
    startedAt: timestamp('started_at', { precision: 3 }),
    completedAt: timestamp('completed_at', { precision: 3 }),
    failedAt: timestamp('failed_at', { precision: 3 }),
    createdAt: timestamp('created_at', { precision: 3 }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { precision: 3 })
      .notNull()
      .$onUpdate(() => new Date()),
  },
  (ChannelImportHistoryBatch) => ({
    channel_import_history_batch_import_source_fkey: foreignKey({
      name: 'channel_import_history_batch_import_source_fkey',
      columns: [ChannelImportHistoryBatch.importSourceId],
      foreignColumns: [ChannelImportSource.id],
    })
      .onDelete('cascade')
      .onUpdate('cascade'),
    channel_import_history_batch_source_created_idx: index(
      'channel_import_history_batch_source_created_idx',
    ).on(
      ChannelImportHistoryBatch.importSourceId,
      ChannelImportHistoryBatch.createdAt,
    ),
    channel_import_history_batch_status_idx: index(
      'channel_import_history_batch_status_idx',
    ).on(ChannelImportHistoryBatch.status),
    channel_import_history_batch_progress_check: check(
      'channel_import_history_batch_progress_check',
      sql`${ChannelImportHistoryBatch.processedItems} >= 0 and ${ChannelImportHistoryBatch.processedItems} <= ${ChannelImportHistoryBatch.totalItems}`,
    ),
  }),
);

export const ChannelImportHistoryItem = pgTable(
  'channel_import_history_item',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    batchId: uuid('batch_id').notNull(),
    importSourceId: uuid('import_source_id').notNull(),
    ordinal: integer('ordinal').notNull(),
    publishedAt: timestamp('published_at', { precision: 3 }).notNull(),
    source: text('source'),
    title: text('title').notNull(),
    description: text('description'),
    url: text('url'),
    createdAt: timestamp('created_at', { precision: 3 }).notNull().defaultNow(),
  },
  (ChannelImportHistoryItem) => ({
    channel_import_history_item_batch_fkey: foreignKey({
      name: 'channel_import_history_item_batch_fkey',
      columns: [ChannelImportHistoryItem.batchId],
      foreignColumns: [ChannelImportHistoryBatch.id],
    })
      .onDelete('cascade')
      .onUpdate('cascade'),
    channel_import_history_item_import_source_fkey: foreignKey({
      name: 'channel_import_history_item_import_source_fkey',
      columns: [ChannelImportHistoryItem.importSourceId],
      foreignColumns: [ChannelImportSource.id],
    })
      .onDelete('cascade')
      .onUpdate('cascade'),
    channel_import_history_item_batch_ordinal_uidx: uniqueIndex(
      'channel_import_history_item_batch_ordinal_uidx',
    ).on(ChannelImportHistoryItem.batchId, ChannelImportHistoryItem.ordinal),
    channel_import_history_item_ordinal_check: check(
      'channel_import_history_item_ordinal_check',
      sql`${ChannelImportHistoryItem.ordinal} >= 0`,
    ),
  }),
);

export const ChannelImportRun = pgTable(
  'channel_import_run',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    importSourceId: uuid('import_source_id').notNull(),
    startedAt: timestamp('started_at', { precision: 3 }).notNull().defaultNow(),
    completedAt: timestamp('completed_at', { precision: 3 }),
    status: ChannelImportRunStatus('status').notNull(),
    itemsFound: integer('items_found').notNull().default(0),
    itemsImported: integer('items_imported').notNull().default(0),
    itemsSkipped: integer('items_skipped').notNull().default(0),
    itemsFailed: integer('items_failed').notNull().default(0),
    errorMessage: text('error_message'),
    errorDetails: jsonb('error_details'),
  },
  (ChannelImportRun) => ({
    channel_import_run_importSource_fkey: foreignKey({
      name: 'channel_import_run_importSource_fkey',
      columns: [ChannelImportRun.importSourceId],
      foreignColumns: [ChannelImportSource.id],
    })
      .onDelete('cascade')
      .onUpdate('cascade'),
    channel_import_run_import_source_id_started_at_idx: index(
      'channel_import_run_import_source_id_started_at_idx',
    ).on(ChannelImportRun.importSourceId, ChannelImportRun.startedAt),
    channel_import_run_status_idx: index('channel_import_run_status_idx').on(
      ChannelImportRun.status,
    ),
  }),
);

export const ImportHistory = pgTable(
  'import_history',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    importSourceId: uuid('import_source_id').notNull(),
    uploadRecordId: uuid('upload_record_id'),
    title: text('title').notNull(),
    description: text('description'),
    url: text('url'),
    publishedAt: timestamp('published_at', { precision: 3 }).notNull(),
    source: text('source'),
    stagedItemId: uuid('staged_item_id'),
    createdAt: timestamp('created_at', { precision: 3 }).notNull().defaultNow(),
  },
  (ImportHistory) => ({
    import_history_importSource_fkey: foreignKey({
      name: 'import_history_importSource_fkey',
      columns: [ImportHistory.importSourceId],
      foreignColumns: [ChannelImportSource.id],
    })
      .onDelete('cascade')
      .onUpdate('cascade'),
    import_history_uploadRecord_fkey: foreignKey({
      name: 'import_history_uploadRecord_fkey',
      columns: [ImportHistory.uploadRecordId],
      foreignColumns: [UploadRecord.id],
    })
      .onDelete('set null')
      .onUpdate('cascade'),
    import_history_import_source_id_published_at_idx: index(
      'import_history_import_source_id_published_at_idx',
    ).on(ImportHistory.importSourceId, ImportHistory.publishedAt),
    import_history_import_source_id_title_idx: index(
      'import_history_import_source_id_title_idx',
    ).on(ImportHistory.importSourceId, ImportHistory.title),
    import_history_import_source_id_url_idx: index(
      'import_history_import_source_id_url_idx',
    ).on(ImportHistory.importSourceId, ImportHistory.url),
    import_history_staged_item_id_uidx: uniqueIndex(
      'import_history_staged_item_id_uidx',
    ).on(ImportHistory.stagedItemId),
  }),
);

export const AppUserRelations = relations(AppUser, ({ many }) => ({
  emails: many(AppUserEmail, {
    relationName: 'AppUserToAppUserEmail',
  }),
  donationDonors: many(DonationDonor, {
    relationName: 'AppUserToDonationDonor',
  }),
  sessions: many(AppSession, {
    relationName: 'AppSessionToAppUser',
  }),
  apiKeys: many(AppApiKey, {
    relationName: 'AppApiKeyToAppUser',
  }),
  channelMemberships: many(ChannelMembership, {
    relationName: 'AppUserToChannelMembership',
  }),
  organizationMemberships: many(OrganizationMembership, {
    relationName: 'AppUserToOrganizationMembership',
  }),
  organizationInvitations: many(OrganizationInvitation, {
    relationName: 'invitedOrganizations',
  }),
  channelInvitations: many(ChannelInvitation, {
    relationName: 'invitedChannels',
  }),
  createdUploads: many(UploadRecord, {
    relationName: 'createdUploads',
  }),
  finalizedUploads: many(UploadRecord, {
    relationName: 'finalizedUploads',
  }),
  channelSubscriptions: many(ChannelSubscription, {
    relationName: 'AppUserToChannelSubscription',
  }),
  uploadUserComments: many(UploadUserComment, {
    relationName: 'AppUserToUploadUserComment',
  }),
  uploadUserRatings: many(UploadUserRating, {
    relationName: 'AppUserToUploadUserRating',
  }),
  uploadUserCommentRatings: many(UploadUserCommentRating, {
    relationName: 'AppUserToUploadUserCommentRating',
  }),
  uploadViews: many(UploadView, {
    relationName: 'AppUserToUploadView',
  }),
  uploadLists: many(UploadList, {
    relationName: 'AppUserToUploadList',
  }),
  savedMedia: many(SavedMedia, {
    relationName: 'AppUserToSavedMedia',
  }),
  approvedChannels: many(Channel, {
    relationName: 'AppUserToChannel',
  }),
  approvedOrganizations: many(Organization, {
    relationName: 'AppUserToOrganization',
  }),
  searches: many(SearchLogEntry, {
    relationName: 'AppUserToSearchLogEntry',
  }),
  uploadStates: many(UploadState, {
    relationName: 'AppUserToUploadState',
  }),
  createdImportSources: many(ChannelImportSource, {
    relationName: 'createdImportSources',
  }),
  updatedImportSources: many(ChannelImportSource, {
    relationName: 'updatedImportSources',
  }),
}));

export const AppUserEmailRelations = relations(AppUserEmail, ({ one }) => ({
  appUser: one(AppUser, {
    relationName: 'AppUserToAppUserEmail',
    fields: [AppUserEmail.appUserId],
    references: [AppUser.id],
  }),
}));

export const AppSessionRelations = relations(AppSession, ({ one }) => ({
  appUser: one(AppUser, {
    relationName: 'AppSessionToAppUser',
    fields: [AppSession.appUserId],
    references: [AppUser.id],
  }),
}));

export const AppApiKeyRelations = relations(AppApiKey, ({ one }) => ({
  appUser: one(AppUser, {
    relationName: 'AppApiKeyToAppUser',
    fields: [AppApiKey.appUserId],
    references: [AppUser.id],
  }),
}));

export const DonationDonorRelations = relations(
  DonationDonor,
  ({ many, one }) => ({
    appUser: one(AppUser, {
      relationName: 'AppUserToDonationDonor',
      fields: [DonationDonor.appUserId],
      references: [AppUser.id],
    }),
    checkouts: many(DonationCheckout, {
      relationName: 'DonationDonorToDonationCheckout',
    }),
    subscriptions: many(DonationSubscription, {
      relationName: 'DonationDonorToDonationSubscription',
    }),
    donations: many(Donation, {
      relationName: 'DonationDonorToDonation',
    }),
  }),
);

export const DonationCheckoutRelations = relations(
  DonationCheckout,
  ({ many, one }) => ({
    donor: one(DonationDonor, {
      relationName: 'DonationDonorToDonationCheckout',
      fields: [DonationCheckout.donorId],
      references: [DonationDonor.id],
    }),
    subscriptions: many(DonationSubscription, {
      relationName: 'DonationCheckoutToDonationSubscription',
    }),
    donations: many(Donation, {
      relationName: 'DonationCheckoutToDonation',
    }),
  }),
);

export const DonationSubscriptionRelations = relations(
  DonationSubscription,
  ({ many, one }) => ({
    donor: one(DonationDonor, {
      relationName: 'DonationDonorToDonationSubscription',
      fields: [DonationSubscription.donorId],
      references: [DonationDonor.id],
    }),
    checkout: one(DonationCheckout, {
      relationName: 'DonationCheckoutToDonationSubscription',
      fields: [DonationSubscription.checkoutId],
      references: [DonationCheckout.id],
    }),
    donations: many(Donation, {
      relationName: 'DonationSubscriptionToDonation',
    }),
  }),
);

export const DonationRelations = relations(Donation, ({ one }) => ({
  donor: one(DonationDonor, {
    relationName: 'DonationDonorToDonation',
    fields: [Donation.donorId],
    references: [DonationDonor.id],
  }),
  checkout: one(DonationCheckout, {
    relationName: 'DonationCheckoutToDonation',
    fields: [Donation.checkoutId],
    references: [DonationCheckout.id],
  }),
  subscription: one(DonationSubscription, {
    relationName: 'DonationSubscriptionToDonation',
    fields: [Donation.subscriptionId],
    references: [DonationSubscription.id],
  }),
}));

export const OidcAuthorizationCodeRelations = relations(
  OidcAuthorizationCode,
  ({ one }) => ({
    appUser: one(AppUser, {
      relationName: 'AppUserToOidcAuthorizationCode',
      fields: [OidcAuthorizationCode.appUserId],
      references: [AppUser.id],
    }),
  }),
);

export const OidcRefreshTokenRelations = relations(
  OidcRefreshToken,
  ({ one }) => ({
    appUser: one(AppUser, {
      relationName: 'AppUserToOidcRefreshToken',
      fields: [OidcRefreshToken.appUserId],
      references: [AppUser.id],
    }),
  }),
);

export const ChannelSubscriptionRelations = relations(
  ChannelSubscription,
  ({ one }) => ({
    appUser: one(AppUser, {
      relationName: 'AppUserToChannelSubscription',
      fields: [ChannelSubscription.appUserId],
      references: [AppUser.id],
    }),
    channel: one(Channel, {
      relationName: 'ChannelToChannelSubscription',
      fields: [ChannelSubscription.channelId],
      references: [Channel.id],
    }),
  }),
);

export const OrganizationTagRelations = relations(
  OrganizationTag,
  ({ many }) => ({
    organizations: many(OrganizationTagInstance, {
      relationName: 'OrganizationTagToOrganizationTagInstance',
    }),
    suggestedBy: many(OrganizationTagSuggestion, {
      relationName: 'SuggestedBy',
    }),
    suggests: many(OrganizationTagSuggestion, {
      relationName: 'Suggests',
    }),
  }),
);

export const OrganizationTagSuggestionRelations = relations(
  OrganizationTagSuggestion,
  ({ one }) => ({
    parent: one(OrganizationTag, {
      relationName: 'SuggestedBy',
      fields: [OrganizationTagSuggestion.parentSlug],
      references: [OrganizationTag.slug],
    }),
    suggested: one(OrganizationTag, {
      relationName: 'Suggests',
      fields: [OrganizationTagSuggestion.suggestedSlug],
      references: [OrganizationTag.slug],
    }),
  }),
);

export const OrganizationTagInstanceRelations = relations(
  OrganizationTagInstance,
  ({ one }) => ({
    organization: one(Organization, {
      relationName: 'OrganizationToOrganizationTagInstance',
      fields: [OrganizationTagInstance.organizationId],
      references: [Organization.id],
    }),
    tag: one(OrganizationTag, {
      relationName: 'OrganizationTagToOrganizationTagInstance',
      fields: [OrganizationTagInstance.tagSlug],
      references: [OrganizationTag.slug],
    }),
  }),
);

export const OrganizationRelations = relations(
  Organization,
  ({ many, one }) => ({
    addresses: many(OrganizationAddress, {
      relationName: 'OrganizationToOrganizationAddress',
    }),
    leaders: many(OrganizationLeader, {
      relationName: 'OrganizationToOrganizationLeader',
    }),
    memberships: many(OrganizationMembership, {
      relationName: 'OrganizationToOrganizationMembership',
    }),
    invitations: many(OrganizationInvitation, {
      relationName: 'OrganizationToOrganizationInvitation',
    }),
    channelAssociations: many(OrganizationChannelAssociation, {
      relationName: 'OrganizationToOrganizationChannelAssociation',
    }),
    upstreamOrganizationAssociations: many(
      OrganizationOrganizationAssociation,
      {
        relationName: 'downstreamOrganization',
      },
    ),
    downstreamOrganizationAssociations: many(
      OrganizationOrganizationAssociation,
      {
        relationName: 'upstreamOrganization',
      },
    ),
    tags: many(OrganizationTagInstance, {
      relationName: 'OrganizationToOrganizationTagInstance',
    }),
    approvedBy: one(AppUser, {
      relationName: 'AppUserToOrganization',
      fields: [Organization.approvedById],
      references: [AppUser.id],
    }),
    uploadStates: many(UploadState, {
      relationName: 'OrganizationToUploadState',
    }),
  }),
);

export const OrganizationAddressRelations = relations(
  OrganizationAddress,
  ({ one }) => ({
    organization: one(Organization, {
      relationName: 'OrganizationToOrganizationAddress',
      fields: [OrganizationAddress.organizationId],
      references: [Organization.id],
    }),
  }),
);

export const OrganizationLeaderRelations = relations(
  OrganizationLeader,
  ({ one }) => ({
    organization: one(Organization, {
      relationName: 'OrganizationToOrganizationLeader',
      fields: [OrganizationLeader.organizationId],
      references: [Organization.id],
    }),
  }),
);

export const OrganizationMembershipRelations = relations(
  OrganizationMembership,
  ({ one }) => ({
    organization: one(Organization, {
      relationName: 'OrganizationToOrganizationMembership',
      fields: [OrganizationMembership.organizationId],
      references: [Organization.id],
    }),
    appUser: one(AppUser, {
      relationName: 'AppUserToOrganizationMembership',
      fields: [OrganizationMembership.appUserId],
      references: [AppUser.id],
    }),
  }),
);

export const OrganizationInvitationRelations = relations(
  OrganizationInvitation,
  ({ one }) => ({
    organization: one(Organization, {
      relationName: 'OrganizationToOrganizationInvitation',
      fields: [OrganizationInvitation.organizationId],
      references: [Organization.id],
    }),
    invitedBy: one(AppUser, {
      relationName: 'invitedOrganizations',
      fields: [OrganizationInvitation.invitedById],
      references: [AppUser.id],
    }),
  }),
);

export const OrganizationOrganizationAssociationRelations = relations(
  OrganizationOrganizationAssociation,
  ({ one }) => ({
    upstreamOrganization: one(Organization, {
      relationName: 'upstreamOrganization',
      fields: [OrganizationOrganizationAssociation.upstreamOrganizationId],
      references: [Organization.id],
    }),
    downstreamOrganization: one(Organization, {
      relationName: 'downstreamOrganization',
      fields: [OrganizationOrganizationAssociation.downstreamOrganizationId],
      references: [Organization.id],
    }),
  }),
);

export const OrganizationChannelAssociationRelations = relations(
  OrganizationChannelAssociation,
  ({ one }) => ({
    organization: one(Organization, {
      relationName: 'OrganizationToOrganizationChannelAssociation',
      fields: [OrganizationChannelAssociation.organizationId],
      references: [Organization.id],
    }),
    channel: one(Channel, {
      relationName: 'ChannelToOrganizationChannelAssociation',
      fields: [OrganizationChannelAssociation.channelId],
      references: [Channel.id],
    }),
  }),
);

export const ChannelRelations = relations(Channel, ({ many, one }) => ({
  memberships: many(ChannelMembership, {
    relationName: 'ChannelToChannelMembership',
  }),
  invitations: many(ChannelInvitation, {
    relationName: 'ChannelToChannelInvitation',
  }),
  organizationAssociations: many(OrganizationChannelAssociation, {
    relationName: 'ChannelToOrganizationChannelAssociation',
  }),
  approvedBy: one(AppUser, {
    relationName: 'AppUserToChannel',
    fields: [Channel.approvedById],
    references: [AppUser.id],
  }),
  uploadRecords: many(UploadRecord, {
    relationName: 'ChannelToUploadRecord',
  }),
  uploadLists: many(UploadList, {
    relationName: 'ChannelToUploadList',
  }),
  subscribers: many(ChannelSubscription, {
    relationName: 'ChannelToChannelSubscription',
  }),
  uploadStates: many(UploadState, {
    relationName: 'ChannelToUploadState',
  }),
  importSources: many(ChannelImportSource, {
    relationName: 'ChannelToChannelImportSource',
  }),
  speakers: many(Speaker, {
    relationName: 'ChannelToSpeaker',
  }),
  speakerLinkRequests: many(SpeakerLink, {
    relationName: 'ChannelToSpeakerLink',
  }),
  liveStream: one(ChannelLiveStream, {
    relationName: 'ChannelToChannelLiveStream',
    fields: [Channel.id],
    references: [ChannelLiveStream.channelId],
  }),
}));

export const ChannelLiveStreamRelations = relations(
  ChannelLiveStream,
  ({ one, many }) => ({
    channel: one(Channel, {
      relationName: 'ChannelToChannelLiveStream',
      fields: [ChannelLiveStream.channelId],
      references: [Channel.id],
    }),
    createdBy: one(AppUser, {
      relationName: 'AppUserToChannelLiveStream',
      fields: [ChannelLiveStream.createdById],
      references: [AppUser.id],
    }),
    simulcastTargets: many(ChannelSimulcastTarget, {
      relationName: 'ChannelLiveStreamToChannelSimulcastTarget',
    }),
  }),
);

export const ChannelSimulcastTargetRelations = relations(
  ChannelSimulcastTarget,
  ({ one }) => ({
    liveStream: one(ChannelLiveStream, {
      relationName: 'ChannelLiveStreamToChannelSimulcastTarget',
      fields: [ChannelSimulcastTarget.channelLiveStreamId],
      references: [ChannelLiveStream.id],
    }),
  }),
);

export const ChannelMembershipRelations = relations(
  ChannelMembership,
  ({ one }) => ({
    channel: one(Channel, {
      relationName: 'ChannelToChannelMembership',
      fields: [ChannelMembership.channelId],
      references: [Channel.id],
    }),
    appUser: one(AppUser, {
      relationName: 'AppUserToChannelMembership',
      fields: [ChannelMembership.appUserId],
      references: [AppUser.id],
    }),
  }),
);

export const ChannelInvitationRelations = relations(
  ChannelInvitation,
  ({ one }) => ({
    channel: one(Channel, {
      relationName: 'ChannelToChannelInvitation',
      fields: [ChannelInvitation.channelId],
      references: [Channel.id],
    }),
    invitedBy: one(AppUser, {
      relationName: 'invitedChannels',
      fields: [ChannelInvitation.invitedById],
      references: [AppUser.id],
    }),
  }),
);

export const SpeakerRelations = relations(Speaker, ({ many, one }) => ({
  channel: one(Channel, {
    relationName: 'ChannelToSpeaker',
    fields: [Speaker.channelId],
    references: [Channel.id],
  }),
  createdBy: one(AppUser, {
    relationName: 'AppUserToSpeaker',
    fields: [Speaker.createdById],
    references: [AppUser.id],
  }),
  attributions: many(SpeakerAttribution, {
    relationName: 'SpeakerToSpeakerAttribution',
  }),
  links: many(SpeakerLink, {
    relationName: 'SpeakerToSpeakerLink',
  }),
}));

export const SpeakerAttributionRelations = relations(
  SpeakerAttribution,
  ({ one }) => ({
    uploadRecord: one(UploadRecord, {
      relationName: 'UploadRecordToSpeakerAttribution',
      fields: [SpeakerAttribution.uploadRecordId],
      references: [UploadRecord.id],
    }),
    speaker: one(Speaker, {
      relationName: 'SpeakerToSpeakerAttribution',
      fields: [SpeakerAttribution.speakerId],
      references: [Speaker.id],
    }),
  }),
);

export const SpeakerLinkRelations = relations(SpeakerLink, ({ one }) => ({
  speaker: one(Speaker, {
    relationName: 'SpeakerToSpeakerLink',
    fields: [SpeakerLink.speakerId],
    references: [Speaker.id],
  }),
  requestingChannel: one(Channel, {
    relationName: 'ChannelToSpeakerLink',
    fields: [SpeakerLink.requestingChannelId],
    references: [Channel.id],
  }),
}));

export const UploadStateRelations = relations(UploadState, ({ one }) => ({
  uploadRecord: one(UploadRecord, {
    relationName: 'UploadRecordToUploadState',
    fields: [UploadState.uploadRecordId],
    references: [UploadRecord.id],
  }),
  appUser: one(AppUser, {
    relationName: 'AppUserToUploadState',
    fields: [UploadState.appUserId],
    references: [AppUser.id],
  }),
  channel: one(Channel, {
    relationName: 'ChannelToUploadState',
    fields: [UploadState.channelId],
    references: [Channel.id],
  }),
  organization: one(Organization, {
    relationName: 'OrganizationToUploadState',
    fields: [UploadState.organizationId],
    references: [Organization.id],
  }),
}));

export const UploadRecordRelations = relations(
  UploadRecord,
  ({ one, many }) => ({
    createdBy: one(AppUser, {
      relationName: 'createdUploads',
      fields: [UploadRecord.appUserId],
      references: [AppUser.id],
    }),
    channel: one(Channel, {
      relationName: 'ChannelToUploadRecord',
      fields: [UploadRecord.channelId],
      references: [Channel.id],
    }),
    uploadFinalizedBy: one(AppUser, {
      relationName: 'finalizedUploads',
      fields: [UploadRecord.uploadFinalizedById],
      references: [AppUser.id],
    }),
    userRatings: many(UploadUserRating, {
      relationName: 'UploadRecordToUploadUserRating',
    }),
    userComments: many(UploadUserComment, {
      relationName: 'UploadRecordToUploadUserComment',
    }),
    uploadViews: many(UploadView, {
      relationName: 'UploadRecordToUploadView',
    }),
    uploadListEntries: many(UploadListEntry, {
      relationName: 'UploadListEntryToUploadRecord',
    }),
    savedByUsers: many(SavedMedia, {
      relationName: 'SavedMediaToUploadRecord',
    }),
    featuredUpload: one(FeaturedUpload),
    uploadStates: many(UploadState, {
      relationName: 'UploadRecordToUploadState',
    }),
    importHistory: many(ImportHistory, {
      relationName: 'ImportHistoryToUploadRecord',
    }),
  }),
);

export const UploadUserRatingRelations = relations(
  UploadUserRating,
  ({ one }) => ({
    appUser: one(AppUser, {
      relationName: 'AppUserToUploadUserRating',
      fields: [UploadUserRating.appUserId],
      references: [AppUser.id],
    }),
    uploadRecord: one(UploadRecord, {
      relationName: 'UploadRecordToUploadUserRating',
      fields: [UploadUserRating.uploadRecordId],
      references: [UploadRecord.id],
    }),
  }),
);

export const UploadUserCommentRelations = relations(
  UploadUserComment,
  ({ one, many }) => ({
    author: one(AppUser, {
      relationName: 'AppUserToUploadUserComment',
      fields: [UploadUserComment.authorId],
      references: [AppUser.id],
    }),
    upload: one(UploadRecord, {
      relationName: 'UploadRecordToUploadUserComment',
      fields: [UploadUserComment.uploadRecordId],
      references: [UploadRecord.id],
    }),
    replies: many(UploadUserComment, {
      relationName: 'ThreadComments',
    }),
    replyingTo: one(UploadUserComment, {
      relationName: 'ThreadComments',
      fields: [UploadUserComment.replyingToId],
      references: [UploadUserComment.id],
    }),
    userRatings: many(UploadUserCommentRating, {
      relationName: 'UploadUserCommentToUploadUserCommentRating',
    }),
  }),
);

export const UploadUserCommentRatingRelations = relations(
  UploadUserCommentRating,
  ({ one }) => ({
    appUser: one(AppUser, {
      relationName: 'AppUserToUploadUserCommentRating',
      fields: [UploadUserCommentRating.appUserId],
      references: [AppUser.id],
    }),
    uploadUserComment: one(UploadUserComment, {
      relationName: 'UploadUserCommentToUploadUserCommentRating',
      fields: [UploadUserCommentRating.uploadUserCommentId],
      references: [UploadUserComment.id],
    }),
  }),
);

export const UploadViewRelations = relations(UploadView, ({ one, many }) => ({
  upload: one(UploadRecord, {
    relationName: 'UploadRecordToUploadView',
    fields: [UploadView.uploadRecordId],
    references: [UploadRecord.id],
  }),
  user: one(AppUser, {
    relationName: 'AppUserToUploadView',
    fields: [UploadView.appUserId],
    references: [AppUser.id],
  }),
  UploadViewSecond: many(UploadViewSecond, {
    relationName: 'UploadViewToUploadViewSecond',
  }),
}));

export const UploadViewSecondRelations = relations(
  UploadViewSecond,
  ({ one }) => ({
    view: one(UploadView, {
      relationName: 'UploadViewToUploadViewSecond',
      fields: [UploadViewSecond.uploadRecordId, UploadViewSecond.viewHash],
      references: [UploadView.uploadRecordId, UploadView.viewHash],
    }),
  }),
);

export const UploadListEntryRelations = relations(
  UploadListEntry,
  ({ one }) => ({
    uploadList: one(UploadList, {
      relationName: 'UploadListToUploadListEntry',
      fields: [UploadListEntry.uploadListId],
      references: [UploadList.id],
    }),
    upload: one(UploadRecord, {
      relationName: 'UploadListEntryToUploadRecord',
      fields: [UploadListEntry.uploadRecordId],
      references: [UploadRecord.id],
    }),
  }),
);

export const UploadListRelations = relations(UploadList, ({ one, many }) => ({
  author: one(AppUser, {
    relationName: 'AppUserToUploadList',
    fields: [UploadList.authorId],
    references: [AppUser.id],
  }),
  channel: one(Channel, {
    relationName: 'ChannelToUploadList',
    fields: [UploadList.channelId],
    references: [Channel.id],
  }),
  uploads: many(UploadListEntry, {
    relationName: 'UploadListToUploadListEntry',
  }),
}));

export const SearchLogEntryRelations = relations(SearchLogEntry, ({ one }) => ({
  appUser: one(AppUser, {
    relationName: 'AppUserToSearchLogEntry',
    fields: [SearchLogEntry.appUserId],
    references: [AppUser.id],
  }),
}));

export const SavedMediaRelations = relations(SavedMedia, ({ one }) => ({
  appUser: one(AppUser, {
    relationName: 'AppUserToSavedMedia',
    fields: [SavedMedia.appUserId],
    references: [AppUser.id],
  }),
  uploadRecord: one(UploadRecord, {
    relationName: 'SavedMediaToUploadRecord',
    fields: [SavedMedia.uploadRecordId],
    references: [UploadRecord.id],
  }),
}));

export const FeaturedUploadRelations = relations(FeaturedUpload, ({ one }) => ({
  uploadRecord: one(UploadRecord, {
    relationName: 'FeaturedUploadToUploadRecord',
    fields: [FeaturedUpload.uploadRecordId],
    references: [UploadRecord.id],
  }),
}));

export const ChannelImportSourceRelations = relations(
  ChannelImportSource,
  ({ one, many }) => ({
    channel: one(Channel, {
      relationName: 'ChannelToChannelImportSource',
      fields: [ChannelImportSource.channelId],
      references: [Channel.id],
    }),
    createdBy: one(AppUser, {
      relationName: 'createdImportSources',
      fields: [ChannelImportSource.createdById],
      references: [AppUser.id],
    }),
    updatedBy: one(AppUser, {
      relationName: 'updatedImportSources',
      fields: [ChannelImportSource.updatedById],
      references: [AppUser.id],
    }),
    importRuns: many(ChannelImportRun, {
      relationName: 'ChannelImportRunToChannelImportSource',
    }),
    importHistory: many(ImportHistory, {
      relationName: 'ChannelImportSourceToImportHistory',
    }),
    historicalImportBatches: many(ChannelImportHistoryBatch, {
      relationName: 'ChannelImportSourceToChannelImportHistoryBatch',
    }),
    stagedHistoricalImportItems: many(ChannelImportHistoryItem, {
      relationName: 'ChannelImportSourceToChannelImportHistoryItem',
    }),
  }),
);

export const ChannelImportHistoryBatchRelations = relations(
  ChannelImportHistoryBatch,
  ({ one, many }) => ({
    importSource: one(ChannelImportSource, {
      relationName: 'ChannelImportSourceToChannelImportHistoryBatch',
      fields: [ChannelImportHistoryBatch.importSourceId],
      references: [ChannelImportSource.id],
    }),
    items: many(ChannelImportHistoryItem, {
      relationName: 'ChannelImportHistoryBatchToChannelImportHistoryItem',
    }),
  }),
);

export const ChannelImportHistoryItemRelations = relations(
  ChannelImportHistoryItem,
  ({ one }) => ({
    batch: one(ChannelImportHistoryBatch, {
      relationName: 'ChannelImportHistoryBatchToChannelImportHistoryItem',
      fields: [ChannelImportHistoryItem.batchId],
      references: [ChannelImportHistoryBatch.id],
    }),
    importSource: one(ChannelImportSource, {
      relationName: 'ChannelImportSourceToChannelImportHistoryItem',
      fields: [ChannelImportHistoryItem.importSourceId],
      references: [ChannelImportSource.id],
    }),
  }),
);

export const ChannelImportRunRelations = relations(
  ChannelImportRun,
  ({ one }) => ({
    importSource: one(ChannelImportSource, {
      relationName: 'ChannelImportRunToChannelImportSource',
      fields: [ChannelImportRun.importSourceId],
      references: [ChannelImportSource.id],
    }),
  }),
);

export const ImportHistoryRelations = relations(ImportHistory, ({ one }) => ({
  importSource: one(ChannelImportSource, {
    relationName: 'ChannelImportSourceToImportHistory',
    fields: [ImportHistory.importSourceId],
    references: [ChannelImportSource.id],
  }),
  uploadRecord: one(UploadRecord, {
    relationName: 'ImportHistoryToUploadRecord',
    fields: [ImportHistory.uploadRecordId],
    references: [UploadRecord.id],
  }),
}));

// Durable audit log of LLM provider calls. Tracked callers insert an
// `outcome='started'` row before sending the request, then update that row when
// the provider settles — including responses rejected by downstream guards
// (silent-summarization, content-filter). A row left as `started` identifies a
// worker crash or rollout during an in-flight request.
//
// `computedCostUsd` is calculated on our side from `MODEL_PRICING` at
// the time of the call (see `packages/temporal/src/util/llm-pricing.ts`).
// `providerCostUsd` is what OpenRouter returned in `usage.cost` when
// available — kept for reconciliation against our table. The two can
// diverge when the price table is stale or when OpenRouter routes to a
// provider whose price we haven't catalogued; alert when the deltas
// exceed a threshold.
export const LlmCall = pgTable(
  'llm_call',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    // OpenRouter model id, e.g. 'openai/gpt-6-luna'. Stored verbatim
    // because pricing windows are keyed on this exact string.
    model: text('model').notNull(),
    // Logical activity tag — 'annotateTranscript', 'summarizeUpload',
    // 'evalAnnotate', etc. Free-form so new activities don't need a
    // schema migration.
    activity: text('activity').notNull(),
    // Nullable: the admin LLM-eval surface and other non-upload-bound
    // flows have no upload. SET NULL on delete so an upload deletion
    // doesn't shred its cost history (we still want the spend record).
    uploadRecordId: uuid('upload_record_id'),
    promptTokens: integer('prompt_tokens'),
    completionTokens: integer('completion_tokens'),
    // Provider-reported cached-input token count when available
    // (Anthropic prompt caching, OpenAI cache_hits). Null when the
    // provider doesn't expose it — most routes don't today.
    cachedTokens: integer('cached_tokens'),
    // Our-table-computed cost. Numeric (not double) because we're
    // accumulating fractions-of-a-cent values that need to sum exactly.
    computedCostUsd: numeric('computed_cost_usd', {
      precision: 18,
      scale: 8,
    }),
    // OpenRouter's reported usage.cost (when set on the request and
    // returned non-null). Kept for reconciliation against our pricing
    // table.
    providerCostUsd: numeric('provider_cost_usd', {
      precision: 18,
      scale: 8,
    }),
    durationMs: integer('duration_ms').notNull(),
    // The model's finish_reason — 'stop' on success, or 'length' /
    // 'content_filter' on the failure paths that the downstream guards
    // also catch. Null when the provider didn't return one.
    finishReason: text('finish_reason'),
    // Caller-supplied disposition tag. Tracked calls begin as `started`, then
    // transition to `success`, a `guard_*` rejection, or `create_failed`.
    // Distinct from `finish_reason` because a silent-summarization rejection
    // still has `finish_reason='stop'`. Free-form so new guards don't need a
    // migration. The default remains `success` for historical direct inserts;
    // tracked callers always pass an explicit value.
    outcome: text('outcome').notNull().default('success'),
    // Free-form failure detail when `outcome` is a guard rejection
    // (mirrors the thrown Error's message). Null on success.
    errorMessage: text('error_message'),
    // The model's full, verbatim response text — `choices[0].message.content`
    // for chat completions, captured on both the live and batch paths. This
    // is the only place the complete raw completion is retained: the
    // activities parse it down to structured rows (annotations, summary
    // sections) and discard the rest, so keep it here for re-parsing after a
    // parser change, debugging skipped spans, and audit. Null for embeddings
    // (the response is a vector, not text), for historical
    // `batch_request_failed` rows (no response body), and for content-filter
    // rejections (the provider returns no content). Can be large; it's a
    // plain `text` column with no index — query by joining on the other
    // indexed columns (upload, activity, created_at), never by scanning this.
    responseText: text('response_text'),
    // Historical marker retained for existing provider Batch API rows. New
    // processing uses OpenAI Flex and leaves this false.
    viaBatch: boolean('via_batch').notNull().default(false),
    createdAt: timestamp('created_at', { precision: 3 }).notNull().defaultNow(),
  },
  (LlmCall) => ({
    llm_call_uploadRecord_fkey: foreignKey({
      name: 'llm_call_uploadRecord_fkey',
      columns: [LlmCall.uploadRecordId],
      foreignColumns: [UploadRecord.id],
    })
      .onDelete('set null')
      .onUpdate('cascade'),
    llm_call_created_at_idx: index('llm_call_created_at_idx').on(
      LlmCall.createdAt,
    ),
    llm_call_model_created_at_idx: index('llm_call_model_created_at_idx').on(
      LlmCall.model,
      LlmCall.createdAt,
    ),
    llm_call_activity_created_at_idx: index(
      'llm_call_activity_created_at_idx',
    ).on(LlmCall.activity, LlmCall.createdAt),
    // Per-upload cost drill-down: "all spend for upload X" without a
    // seqscan as the table grows.
    llm_call_upload_record_id_idx: index('llm_call_upload_record_id_idx').on(
      LlmCall.uploadRecordId,
    ),
    // Failure-mode aggregation: "last N hours of guard-rejected calls",
    // used while tuning the silent-summarization floor.
    llm_call_outcome_created_at_idx: index(
      'llm_call_outcome_created_at_idx',
    ).on(LlmCall.outcome, LlmCall.createdAt),
  }),
);

/**
 * One finished transcription and how long it took, so the speech models can be
 * compared on the same upload and overall. Reprocessing overwrites the
 * upload's own `transcribing_*` columns, so this is the only history.
 */
export const TranscriptionRun = pgTable(
  'transcription_run',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    uploadRecordId: uuid('upload_record_id').notNull(),
    // Identifies the run across activity retries, which must not count twice.
    runKey: text('run_key').notNull(),
    // 'whisper' or 'cohere-transcribe-2.0'.
    engine: text('engine').notNull(),
    // The weights, when the engine has several (e.g. 'large-v2').
    model: text('model'),
    // What ran:
    //   pipeline — the whole transcribe activity.
    //   reword — speech recognition alone, for new words on old paragraphs.
    //   backfilled — copied from the upload's transcribing_* columns, for a
    //     run from before this table; only `totalSeconds` is known.
    kind: text('kind').$type<'pipeline' | 'reword' | 'backfilled'>().notNull(),
    language: text('language'),
    gpu: text('gpu'),
    audioSeconds: doublePrecision('audio_seconds'),
    // Speech recognition alone: the number to compare engines by.
    recognizeSeconds: doublePrecision('recognize_seconds'),
    // Whisper needs a separate pass for word timings; Transcribe 2 doesn't.
    alignSeconds: doublePrecision('align_seconds'),
    diarizeSeconds: doublePrecision('diarize_seconds'),
    // Wall time of the activity, download and upload included.
    totalSeconds: doublePrecision('total_seconds'),
    finishedAt: timestamp('finished_at', { precision: 3 })
      .notNull()
      .defaultNow(),
  },
  (TranscriptionRun) => ({
    transcription_run_uploadRecord_fkey: foreignKey({
      name: 'transcription_run_uploadRecord_fkey',
      columns: [TranscriptionRun.uploadRecordId],
      foreignColumns: [UploadRecord.id],
    })
      .onDelete('cascade')
      .onUpdate('cascade'),
    transcription_run_upload_record_id_run_key_idx: uniqueIndex(
      'transcription_run_upload_record_id_run_key_idx',
    ).on(TranscriptionRun.uploadRecordId, TranscriptionRun.runKey),
  }),
);

/** One upload's outcome in one retranscription run (docs/cohere-transcribe-2-migration.md). */
export const Retranscription = pgTable(
  'retranscription',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    // The run that picked the upload; a run handles each upload once.
    runId: text('run_id').notNull(),
    uploadRecordId: uuid('upload_record_id').notNull(),
    mode: text('mode')
      .$type<'reconcile' | 'whole-sermon' | 'full' | 'touch-up'>()
      .notNull(),
    //   running — picked, not finished.
    //   done — the transcript was replaced.
    //   checked — a dry run that would have replaced it.
    //   held_back — nothing changed; `reason` says why.
    //   failed — an error; `reason` has it.
    //   restored — replaced, then put back by hand.
    status: text('status')
      .$type<
        'running' | 'done' | 'checked' | 'held_back' | 'failed' | 'restored'
      >()
      .notNull()
      .default('running'),
    dryRun: boolean('dry_run').notNull(),
    reason: text('reason'),
    stats: jsonb('stats').$type<Record<string, unknown>>(),
    startedAt: timestamp('started_at', { precision: 3 }).notNull().defaultNow(),
    finishedAt: timestamp('finished_at', { precision: 3 }),
  },
  (Retranscription) => ({
    retranscription_uploadRecord_fkey: foreignKey({
      name: 'retranscription_uploadRecord_fkey',
      columns: [Retranscription.uploadRecordId],
      foreignColumns: [UploadRecord.id],
    })
      .onDelete('cascade')
      .onUpdate('cascade'),
    retranscription_run_id_upload_record_id_idx: uniqueIndex(
      'retranscription_run_id_upload_record_id_idx',
    ).on(Retranscription.runId, Retranscription.uploadRecordId),
    retranscription_upload_record_id_idx: index(
      'retranscription_upload_record_id_idx',
    ).on(Retranscription.uploadRecordId),
  }),
);
