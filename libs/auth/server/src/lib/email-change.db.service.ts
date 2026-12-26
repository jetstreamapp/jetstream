import { logger, prisma } from '@jetstream/api-config';
import type { PendingEmailChange, StepUpMethod } from '@jetstream/auth/types';
import { requireRow, type DbExecutor, type TransactionClient } from '@jetstream/prisma';
import { AUTH_ERROR_MESSAGES } from '@jetstream/shared/constants';
import { TEAM_MEMBER_STATUS_ACTIVE, type Maybe } from '@jetstream/types';
import { addHours, addMinutes } from 'date-fns';
import {
  EMAIL_CHANGE_MIN_INTERVAL_HOURS,
  EMAIL_CHANGE_TOKEN_DURATION_MINUTES,
  PASSWORD_RESET_EMAIL_CHANGE_COOLDOWN_HOURS,
} from './auth.constants';
import { discoverSsoByEmail, getLoginConfiguration, revokeAllUserSessions, withEmailAddressLock } from './auth.db.service';
import { EmailChangeNotAllowed, InvalidOrExpiredEmailChangeToken } from './auth.errors';
import { generateRandomString } from './auth.service';
import { hashOpaqueToken, timingSafeStringCompare } from './auth.utils';
import { isEmailDomainBlocked } from './blocked-email-domain.db.service';
import { notifySessionsRevoked } from './session-revocation';

export type EmailChangeStatus = 'PENDING' | 'COMPLETED' | 'CANCELLED' | 'EXPIRED' | 'SUPERSEDED' | 'FAILED';
export type EmailChangeResolvedVia = 'USER_PROFILE' | 'EMAIL_LINK' | 'SUPERSEDED' | 'EXPIRED_SWEEP' | 'PASSWORD_CHANGE' | 'PASSWORD_RESET';
type EmailChangeFailureReason = 'EMAIL_IN_USE' | 'STALE_CURRENT_EMAIL' | 'SSO_POLICY' | 'EXPIRED' | 'PASSWORD_CHANGED' | 'INACTIVE_MEMBER';

/**
 * Single message for every rejection of a confirm or cancel token. The specific reason is recorded
 * on the row and logged, but never returned - otherwise the response would distinguish "wrong token"
 * from "expired", "already used", or "that address is taken", which leaks account state to anyone
 * holding a stale link.
 */
const GENERIC_INVALID_TOKEN_MESSAGE = 'This link is invalid or has expired';

interface RequestContext {
  ipAddress?: Maybe<string>;
  userAgent?: Maybe<string>;
}

/**
 * Policy gate for starting an email change.
 *
 * The checks that a token-holder could otherwise wait out - address availability and SSO policy -
 * are re-evaluated by completeEmailChange, so a data or policy change while a request is in flight
 * cannot be exploited by sitting on a token. The blocked-domain check below is deliberately
 * request-time only: exploiting it would mean the sync adding that exact domain inside the token's
 * short validity window, and re-checking would reject a link the user was legitimately sent with
 * the intentionally generic "invalid or expired" message.
 */
export async function assertEmailChangeAllowedOrThrow({
  userId,
  newEmail,
  client = prisma,
}: {
  userId: string;
  newEmail: string;
  client?: DbExecutor;
}) {
  const normalizedEmail = newEmail.trim().toLowerCase();

  const user = await client.orm.public.User.select('email', 'passwordResetAt')
    .include('teamMembership', (teamMembership) => teamMembership.select('teamId'))
    .where({ id: userId })
    .firstOrThrow();

  if (user.email.toLowerCase() === normalizedEmail) {
    throw new EmailChangeNotAllowed('That is already your email address');
  }

  // Same rule as credentials registration: the user freely chooses this address and we mail it, so a
  // burner domain here is the same deliverability problem - and would otherwise be a trivial way to
  // land on one anyway (register with a real address, then change to a burner).
  if (await isEmailDomainBlocked(normalizedEmail)) {
    logger.warn({ userId }, '[EMAIL_CHANGE] Rejected email change to a blocked email domain');
    throw new EmailChangeNotAllowed(AUTH_ERROR_MESSAGES.EmailDomainNotAllowed);
  }

  // When SSO is enabled the identity provider owns the address: a divergent User.email desyncs the
  // account from the IdP and can leave a password/email-OTP login path that survives IdP
  // deprovisioning. Derived from the database, never from the client-supplied ability.
  if (user.teamMembership?.teamId) {
    const loginConfiguration = await getLoginConfiguration({ teamId: user.teamMembership.teamId });
    if (loginConfiguration?.ssoEnabled && loginConfiguration.ssoProvider !== 'NONE') {
      throw new EmailChangeNotAllowed(
        "Your email address is managed by your organization's single sign-on provider. Contact your administrator to change it.",
      );
    }
  }

  // Same rule as credentials registration: a team that verified the new address' domain and turned on
  // SSO refuses password accounts outside the team, and this would otherwise be a trivial way to land
  // on one anyway (register with another address, then change to one on the domain).
  if (await discoverSsoByEmail(normalizedEmail)) {
    logger.warn({ userId }, '[EMAIL_CHANGE] Rejected email change to a domain that requires SSO');
    throw new EmailChangeNotAllowed(
      "That email address is managed by an organization's single sign-on provider. Sign in with single sign-on to use it.",
    );
  }

  if (user.passwordResetAt && user.passwordResetAt > addHours(new Date(), -PASSWORD_RESET_EMAIL_CHANGE_COOLDOWN_HOURS)) {
    throw new EmailChangeNotAllowed(
      `For your security, you cannot change your email address within ${PASSWORD_RESET_EMAIL_CHANGE_COOLDOWN_HOURS} hours of resetting your password.`,
    );
  }

  const recentChange = await client.orm.public.EmailChangeRequest.select('resolvedAt')
    .where({ userId, status: 'COMPLETED' })
    .where((request) => request.resolvedAt.gte(addHours(new Date(), -EMAIL_CHANGE_MIN_INTERVAL_HOURS)))
    .first();
  if (recentChange) {
    throw new EmailChangeNotAllowed(
      `You can only change your email address once every ${EMAIL_CHANGE_MIN_INTERVAL_HOURS} hours. Please try again later.`,
    );
  }

  return { currentEmail: user.email, newEmail: normalizedEmail };
}

/**
 * Whether the address is free to claim. Checks User.email only: that is the column every sign-in and
 * recovery path resolves against (findUsersByEmail, generatePasswordResetToken,
 * getUserAndVerifyPassword, and the final fallback in resolveSsoUser). AuthIdentity.email is never a
 * lookup key - SSO identities are keyed by providerAccountId - so rejecting on it would block
 * legitimate changes without closing anything.
 */
async function isEmailAvailable(email: string, excludeUserId: string, client: DbExecutor) {
  const existing = await client.orm.public.User.select('id')
    .where({ email: email.toLowerCase() })
    .where((user) => user.id.neq(excludeUserId))
    .first();

  if (!existing) {
    // Not a blocker, but worth surfacing: an identity carrying this address belongs to someone else.
    const identity = await client.orm.public.AuthIdentity.select('userId')
      .where({ email: email.toLowerCase() })
      .where((identity) => identity.userId.neq(excludeUserId))
      .first();
    if (identity) {
      logger.warn({ excludeUserId, otherUserId: identity.userId }, '[EMAIL_CHANGE] Target address matches another user identity');
    }
  }

  return !existing;
}

/**
 * Every writer that resolves or creates an email-change request takes the following locks, always in this
 * order. Acquiring them together here is what keeps that order impossible to get wrong.
 *
 * The user lock serializes all writers for one account, so a request cannot interleave with a
 * competing request or a confirm - without it, two requests for different addresses would take
 * different address locks, both supersede nothing, and collide on the "one PENDING row per user"
 * partial unique index. The address lock serializes the availability check against the write that
 * depends on it, across different accounts competing for the same address.
 */
async function lockEmailChangeForUpdate(tx: TransactionClient, userId: string, email: string) {
  // `count(*)` because pg_advisory_xact_lock returns void, which no codec decodes
  await tx.query(
    tx.raw.sql`SELECT count(*)::int AS "locked" FROM pg_advisory_xact_lock(hashtext(${`email-change:user:${userId}`}))`
      .returnsRow({ locked: 'pg/int4@1' })
      .build(),
  );
  await withEmailAddressLock(tx, email);
  // Password changes cancel pending requests under this same row lock. Match the address-first
  // order used by setPasswordForUser and re-read the request only after the lock is acquired.
  await tx.query(tx.raw.sql`SELECT "id" FROM "User" WHERE "id" = ${userId}::uuid FOR UPDATE`.returnsRow({ id: 'pg/uuid@1' }).build());
}

/**
 * Creates a pending request and returns the plaintext tokens for the caller to email.
 *
 * When the address is already taken the request is stored as pending all the same, because the requester
 * can see their pending request and its absence would tell them the address is registered. It can never be
 * confirmed: `confirmToken` is null and must not be sent to anyone, and completeEmailChange checks the
 * address again. `failureReason` marks the row for support, and the caller must respond as on success.
 */
export async function createEmailChangeRequest({
  userId,
  newEmail,
  stepUpMethod,
  ipAddress,
  userAgent,
}: {
  userId: string;
  newEmail: string;
  stepUpMethod?: Maybe<StepUpMethod>;
} & RequestContext): Promise<{
  id: string;
  currentEmail: string;
  newEmail: string;
  confirmToken: string | null;
  cancelToken: string;
  expiresAt: Date;
}> {
  // Use the application clock, as applyPasswordChange does, and include time spent waiting for locks.
  const requestedAt = new Date();
  const { currentEmail, newEmail: normalizedEmail } = await assertEmailChangeAllowedOrThrow({ userId, newEmail });

  const confirmToken = generateRandomString(32);
  const cancelToken = generateRandomString(32);
  const expiresAt = addMinutes(requestedAt, EMAIL_CHANGE_TOKEN_DURATION_MINUTES);

  const { id, isAvailable } = await prisma.transaction(async (tx) => {
    await lockEmailChangeForUpdate(tx, userId, normalizedEmail);

    const isAvailable = await isEmailAvailable(normalizedEmail, userId, tx);

    // Supersede rather than delete - the history is permanent.
    await tx.orm.public.EmailChangeRequest.where({ userId, status: 'PENDING' }).updateAndCount({
      status: 'SUPERSEDED' satisfies EmailChangeStatus,
      resolvedAt: new Date(),
      resolvedVia: 'SUPERSEDED' satisfies EmailChangeResolvedVia,
    });

    const { id } = await tx.orm.public.EmailChangeRequest.select('id').create({
      userId,
      status: 'PENDING' satisfies EmailChangeStatus,
      failureReason: isAvailable ? null : ('EMAIL_IN_USE' satisfies EmailChangeFailureReason),
      currentEmail,
      newEmail: normalizedEmail,
      confirmTokenHash: hashOpaqueToken(confirmToken),
      cancelTokenHash: hashOpaqueToken(cancelToken),
      expiresAt,
      requestedAt,
      requestedIpAddress: ipAddress,
      requestedUserAgent: userAgent,
      stepUpMethod,
    });
    return { id, isAvailable };
  });

  return { id, currentEmail, newEmail: normalizedEmail, confirmToken: isAvailable ? confirmToken : null, cancelToken, expiresAt };
}

async function failRequest(
  tx: TransactionClient,
  id: string,
  status: EmailChangeStatus,
  failureReason: EmailChangeFailureReason,
  { ipAddress, userAgent, resolvedVia }: RequestContext & { resolvedVia: EmailChangeResolvedVia },
) {
  await tx.orm.public.EmailChangeRequest.where({ id, status: 'PENDING' }).updateAndCount({
    status,
    failureReason,
    resolvedAt: new Date(),
    resolvedIpAddress: ipAddress,
    resolvedUserAgent: userAgent,
    resolvedVia,
  });
}

/**
 * Applies a confirmed email change.
 *
 * Everything that must be all-or-nothing happens in one transaction, under the locks taken by
 * lockEmailChangeForUpdate. Third-party calls (Stripe, email) are deliberately left to the caller:
 * holding a database transaction open across them would pin a connection for seconds and let a
 * provider outage cascade into connection exhaustion.
 *
 * A refusal whose reason is recorded on the row returns null from the transaction and is thrown only
 * once it commits - throwing inside would roll back the very update that records the reason.
 */
export async function completeEmailChange({
  confirmToken,
  resolvedVia,
  currentSession,
  ipAddress,
  userAgent,
}: {
  confirmToken: string;
  resolvedVia: EmailChangeResolvedVia;
  /**
   * The session performing the confirmation, if any. It is spared from revocation only when it
   * belongs to the account being changed - the target user is resolved from the token row, so
   * confirming while signed in as somebody else cannot preserve that other session's access.
   */
  currentSession?: Maybe<{ id: string; userId: Maybe<string> }>;
} & RequestContext): Promise<{ requestId: string; userId: string; oldEmail: string; newEmail: string }> {
  const confirmTokenHash = hashOpaqueToken(confirmToken);

  // Advisory only - every field is re-read authoritatively under the lock below.
  const preRead = await prisma.orm.public.EmailChangeRequest.select('userId', 'newEmail').where({ confirmTokenHash }).first();
  if (!preRead) {
    throw new InvalidOrExpiredEmailChangeToken(GENERIC_INVALID_TOKEN_MESSAGE);
  }

  const result = await prisma.transaction(async (tx) => {
    await lockEmailChangeForUpdate(tx, preRead.userId, preRead.newEmail);

    const request = await tx.orm.public.EmailChangeRequest.where({ confirmTokenHash }).first();
    if (!request) {
      throw new InvalidOrExpiredEmailChangeToken(GENERIC_INVALID_TOKEN_MESSAGE);
    }

    const context = { ipAddress, userAgent, resolvedVia };

    if (request.status !== 'PENDING') {
      logger.warn({ requestId: request.id, status: request.status }, '[EMAIL_CHANGE][CONFIRM] Request is not pending');
      throw new InvalidOrExpiredEmailChangeToken(GENERIC_INVALID_TOKEN_MESSAGE);
    }

    if (request.expiresAt < new Date()) {
      await failRequest(tx, request.id, 'EXPIRED', 'EXPIRED', context);
      logger.warn({ requestId: request.id }, '[EMAIL_CHANGE][CONFIRM] Request is expired');
      return null;
    }

    // No per-request attempt counter exists, and none is possible: the token hash is the primary key
    // of the lookup, so a wrong token resolves to no row and there is nothing to charge an attempt
    // against. Guessing is bounded by the 32-byte token and emailChangeTokenRateLimit instead.

    // Belt and braces over the indexed equality lookup that found this row.
    if (!timingSafeStringCompare(request.confirmTokenHash, confirmTokenHash)) {
      throw new InvalidOrExpiredEmailChangeToken(GENERIC_INVALID_TOKEN_MESSAGE);
    }

    const user = await tx.orm.public.User.select('id', 'email', 'passwordResetAt', 'passwordUpdatedAt')
      .include('teamMembership', (teamMembership) => teamMembership.select('teamId', 'status'))
      .where({ id: request.userId })
      .firstOrThrow();

    // If the password was reset or updated after this request was created, refuse to apply it even
    // if a race left the request PENDING.
    if (
      (user.passwordResetAt && user.passwordResetAt > request.requestedAt) ||
      (user.passwordUpdatedAt && user.passwordUpdatedAt > request.requestedAt)
    ) {
      await failRequest(tx, request.id, 'CANCELLED', 'PASSWORD_CHANGED', context);
      logger.warn({ requestId: request.id }, '[EMAIL_CHANGE][CONFIRM] Password changed after request was created');
      return null;
    }

    // A deactivated team member cannot complete a pending email change.
    if (user.teamMembership && user.teamMembership.status !== TEAM_MEMBER_STATUS_ACTIVE) {
      await failRequest(tx, request.id, 'FAILED', 'INACTIVE_MEMBER', context);
      logger.warn({ requestId: request.id }, '[EMAIL_CHANGE][CONFIRM] Team member is inactive');
      return null;
    }

    // Another change (or an admin edit) landed after this request was created, so the "from" address
    // it was authorized against no longer holds.
    if (user.email.toLowerCase() !== request.currentEmail.toLowerCase()) {
      await failRequest(tx, request.id, 'SUPERSEDED', 'STALE_CURRENT_EMAIL', context);
      logger.warn({ requestId: request.id }, '[EMAIL_CHANGE][CONFIRM] Current email no longer matches the request');
      return null;
    }

    // Closes the request-to-confirm race: the address may have been claimed in the interim.
    if (!(await isEmailAvailable(request.newEmail, user.id, tx))) {
      await failRequest(tx, request.id, 'FAILED', 'EMAIL_IN_USE', context);
      logger.warn({ requestId: request.id }, '[EMAIL_CHANGE][CONFIRM] Target address is already in use');
      return null;
    }

    // Re-checked here and not only at request time, so a team enabling SSO mid-flight cannot be
    // sidestepped by holding a token issued beforehand.
    if (user.teamMembership?.teamId) {
      const loginConfiguration = await getLoginConfiguration({ teamId: user.teamMembership.teamId });
      if (loginConfiguration?.ssoEnabled && loginConfiguration.ssoProvider !== 'NONE') {
        await failRequest(tx, request.id, 'FAILED', 'SSO_POLICY', context);
        logger.warn({ requestId: request.id }, '[EMAIL_CHANGE][CONFIRM] Blocked by SSO policy');
        return null;
      }
    }

    // Likewise for the new address' domain, which a team may verify or turn SSO on for mid-flight
    if (await discoverSsoByEmail(request.newEmail)) {
      await failRequest(tx, request.id, 'FAILED', 'SSO_POLICY', context);
      logger.warn({ requestId: request.id }, '[EMAIL_CHANGE][CONFIRM] Blocked by SSO policy on the new address domain');
      return null;
    }

    const oldEmail = user.email;
    const newEmail = request.newEmail.toLowerCase();

    requireRow(await tx.orm.public.User.where({ id: user.id }).select('id').updateFirst({ email: newEmail, emailVerified: true }));

    // Keeps a credentials identity aligned with the account address. Accounts created by the current
    // code have no credentials AuthIdentity row at all, so this is a no-op for them - it exists for
    // legacy/migrated rows, where username may hold the login handle. oauth and sso identities are
    // deliberately untouched: those addresses are what the external provider asserted, and legacy SSO
    // rows are matched on providerAccountId, so rewriting them would corrupt the profile for nothing.
    await tx.execute(
      tx.raw.sql`
        UPDATE "AuthIdentity"
           SET email = ${newEmail},
               "emailVerified" = true,
               username = CASE WHEN lower(username) = lower(${oldEmail}) THEN ${newEmail} ELSE username END
         WHERE "userId" = ${user.id}::uuid AND type = 'credentials'
      `
        .affectedCount()
        .build(),
    );

    // A live reset token was mailed to the address being vacated - whoever inherits that mailbox
    // could otherwise use it to take the account back. Scoped by userId rather than email because
    // PasswordResetToken is keyed by address, and deleting by the old address would also destroy a
    // duplicate-email user's live token.
    await tx.orm.public.PasswordResetToken.where({ userId: user.id }).deleteAndCount();

    // Inside the transaction so a partially-applied change can never leave a live session behind.
    // This also clears every desktop and browser-extension token for the user.
    const exceptSessionId = currentSession?.userId === user.id ? currentSession.id : undefined;
    await revokeAllUserSessions(user.id, exceptSessionId, tx);

    const count = await tx.orm.public.EmailChangeRequest.where({ id: request.id, status: 'PENDING' }).updateAndCount({
      status: 'COMPLETED' satisfies EmailChangeStatus,
      resolvedAt: new Date(),
      resolvedIpAddress: ipAddress,
      resolvedUserAgent: userAgent,
      resolvedVia,
    });
    // A concurrent cancel slipped in; it wins and this confirm is rolled back.
    if (count !== 1) {
      throw new InvalidOrExpiredEmailChangeToken(GENERIC_INVALID_TOKEN_MESSAGE);
    }

    return { requestId: request.id, userId: user.id, oldEmail, newEmail, exceptSessionId };
  });

  if (!result) {
    throw new InvalidOrExpiredEmailChangeToken(GENERIC_INVALID_TOKEN_MESSAGE);
  }
  // The sessions were revoked inside the transaction, which deliberately does not announce it (see
  // revokeAllUserSessions); now that it has committed the revoked sessions' sockets can be dropped
  notifySessionsRevoked({ type: 'user', userId: result.userId, exceptSessionId: result.exceptSessionId });
  return result;
}

async function cancelPendingRequest(
  filter: { cancelTokenHash: string } | { userId: string; status: 'PENDING' },
  { ipAddress, userAgent, resolvedVia }: RequestContext & { resolvedVia: EmailChangeResolvedVia },
) {
  return prisma.transaction(async (tx) => {
    const request = await tx.orm.public.EmailChangeRequest.select('id', 'userId', 'currentEmail', 'newEmail', 'status')
      .where(filter)
      .first();

    if (!request || request.status !== 'PENDING') {
      throw new InvalidOrExpiredEmailChangeToken(GENERIC_INVALID_TOKEN_MESSAGE);
    }

    const count = await tx.orm.public.EmailChangeRequest.where({ id: request.id, status: 'PENDING' }).updateAndCount({
      status: 'CANCELLED' satisfies EmailChangeStatus,
      resolvedAt: new Date(),
      resolvedIpAddress: ipAddress,
      resolvedUserAgent: userAgent,
      resolvedVia,
    });
    if (count !== 1) {
      throw new InvalidOrExpiredEmailChangeToken(GENERIC_INVALID_TOKEN_MESSAGE);
    }

    return { requestId: request.id, userId: request.userId, currentEmail: request.currentEmail, newEmail: request.newEmail };
  });
}

/** Cancel via the link sent to the old address - unauthenticated, so the token is the only authority. */
export async function cancelEmailChangeByToken({ cancelToken, ipAddress, userAgent }: { cancelToken: string } & RequestContext) {
  return cancelPendingRequest({ cancelTokenHash: hashOpaqueToken(cancelToken) }, { ipAddress, userAgent, resolvedVia: 'EMAIL_LINK' });
}

/** Cancel from the profile page, scoped to the signed-in user. */
export async function cancelEmailChangeByUser({ userId, ipAddress, userAgent }: { userId: string } & RequestContext) {
  return cancelPendingRequest({ userId, status: 'PENDING' }, { ipAddress, userAgent, resolvedVia: 'USER_PROFILE' });
}

export async function getPendingEmailChangeForUser(userId: string): Promise<PendingEmailChange | null> {
  const request = await prisma.orm.public.EmailChangeRequest.select('id', 'newEmail', 'createdAt', 'expiresAt')
    .where({ userId, status: 'PENDING' })
    .where((request) => request.expiresAt.gt(new Date()))
    .orderBy((request) => request.createdAt.desc())
    .first();

  if (!request) {
    return null;
  }

  return {
    id: request.id,
    newEmail: request.newEmail,
    createdAt: request.createdAt.toISOString(),
    expiresAt: request.expiresAt.toISOString(),
  };
}

/**
 * Flips abandoned requests to a terminal state. Deliberately never deletes - this table is the
 * permanent history of the action, so a reason recorded when the request was created is kept too.
 */
export async function expirePendingEmailChangeRequests() {
  const now = new Date();
  const abandonedRequests = () =>
    prisma.orm.public.EmailChangeRequest.where({ status: 'PENDING' }).where((request) => request.expiresAt.lt(now));
  const data = {
    status: 'EXPIRED' satisfies EmailChangeStatus,
    resolvedAt: now,
    resolvedVia: 'EXPIRED_SWEEP' satisfies EmailChangeResolvedVia,
  };
  const withoutReason = await abandonedRequests()
    .where({ failureReason: null })
    .updateAndCount({ ...data, failureReason: 'EXPIRED' satisfies EmailChangeFailureReason });
  const withReason = await abandonedRequests()
    .where((request) => request.failureReason.isNotNull())
    .updateAndCount(data);
  return withoutReason + withReason;
}
