import { ENV, logger, prisma } from '@jetstream/api-config';
import { AuthenticatedUser, AuthenticatedUserSchema, LoginConfiguration, SsoProviderType, TwoFactorType } from '@jetstream/auth/types';
import { isPrismaError, Prisma, PrismaUniqueConstraintError, toTypedPrismaError } from '@jetstream/prisma';
import {
  addMemberFromInvitation,
  assertSeatAvailable,
  auditSeatLimitRejection,
  findDefaultAccessProfileId,
  SeatLimitError,
  withTeamSeatLock,
} from '@jetstream/team-seats';
import { TEAM_MEMBER_ROLE_MEMBER, TEAM_MEMBER_STATUS_ACTIVE, TeamMemberRole } from '@jetstream/types';
import type { Request } from 'express';
import { createUserActivity } from './auth-logging.db.service';
import { AuthenticatedUserSelect, discoverSsoByDomain, getLoginConfiguration } from './auth.db.service';
import {
  ProviderNotAllowed,
  SsoAmbiguousAccount,
  SsoAutoProvisioningDisabled,
  SsoInvalidAction,
  SsoLicenseLimitExceeded,
} from './auth.errors';
import { initSession } from './auth.service';
import { SsoUserInfo } from './sso.types';

const MAX_NAME_LENGTH = 255;

/** Check if an error is a Prisma unique constraint violation (P2002). */
function isUniqueConstraintError(error: unknown): boolean {
  if (!isPrismaError(error)) return false;
  const typed = toTypedPrismaError(error as any);
  return typed instanceof PrismaUniqueConstraintError;
}

/** Trim and truncate a string field from an IdP assertion. */
function sanitizeNameField(value: string | null | undefined): string | undefined {
  if (!value) {
    return undefined;
  }
  return value.trim().slice(0, MAX_NAME_LENGTH) || undefined;
}

/** Sanitize IdP-provided user info fields (trim + truncate). */
function sanitizeUserInfo(userInfo: SsoUserInfo): SsoUserInfo {
  return {
    ...userInfo,
    email: userInfo.email,
    userName: sanitizeNameField(userInfo.userName) || userInfo.userName,
    firstName: sanitizeNameField(userInfo.firstName),
    lastName: sanitizeNameField(userInfo.lastName),
  };
}

/**
 * Compute MFA verification requirements for SSO login based on team configuration.
 * Follows the same logic pattern as the non-SSO flow in auth.db.service.ts.
 */
function getSsoMfaRequirements(
  loginConfig: LoginConfiguration,
  user: AuthenticatedUser,
): {
  mfaEnrollmentRequired: false | { factor: '2fa-otp' };
  twoFactor: Array<{ enabled: boolean; type: TwoFactorType }>;
} {
  if (!loginConfig.ssoRequireMfa) {
    return { mfaEnrollmentRequired: false, twoFactor: [] };
  }

  let mfaEnrollmentRequired: false | { factor: '2fa-otp' } = false;

  // If email MFA is not allowed, user must have OTP enrolled — otherwise force enrollment
  if (!loginConfig.allowedMfaMethods.has('2fa-email')) {
    const isEnrolledInOtp = user.authFactors.find(({ enabled, type }) => enabled && type === '2fa-otp');
    if (!isEnrolledInOtp) {
      mfaEnrollmentRequired = { factor: '2fa-otp' };
    }
  }

  // Drop enabled factors whose MFA method is no longer allowed by the team config. Without this,
  // a stale 2fa-email factor (enabled before the admin removed email from allowedMfaMethods)
  // populates pendingVerification in initSession, and the SAML/OIDC callback redirects to
  // /auth/verify before ever checking pendingMfaEnrollment — letting the user satisfy MFA via
  // email code instead of enrolling in the required OTP.
  const twoFactor = user.authFactors
    .filter(({ enabled, type }) => {
      if (!enabled) {
        return false;
      }
      if (type === '2fa-otp' || type === '2fa-email') {
        return loginConfig.allowedMfaMethods.has(type);
      }
      return true;
    })
    .sort((a, b) => {
      const priority: Record<string, number> = { '2fa-otp': 1, '2fa-email': 2, email: 3 };
      return (priority[a.type] || 4) - (priority[b.type] || 4);
    });

  // If MFA is required but user has no factors and doesn't need enrollment, default to email
  if (!mfaEnrollmentRequired && twoFactor.length === 0) {
    twoFactor.push({ enabled: true, type: '2fa-email' });
  }

  return { mfaEnrollmentRequired, twoFactor };
}

/**
 * Converts a seat rejection into the SSO-facing error and records it so team admins can see who was
 * turned away. Rethrows every other error unchanged.
 */
function rethrowSsoSeatLimit(error: unknown, { teamId, email, userId }: { teamId: string; email: string; userId?: string }): never {
  if (error instanceof SeatLimitError) {
    logger.warn({ teamId, email, userId, code: error.code }, 'SSO login blocked: no seat available for this user');
    // The error carries what the seat check actually ran against, so the audit entry describes the
    // attempt rather than whatever the caller last believed it was doing
    auditSeatLimitRejection(error, {
      attemptedAction: error.kind === 'ACCEPT_INVITATION' ? 'ACCEPT_INVITATION' : 'SSO_JIT',
      userId,
      resourceId: userId,
      targetEmail: email,
      targetUserId: userId,
    });
    throw new SsoLicenseLimitExceeded(error.message);
  }
  throw error;
}

/**
 * Adds an SSO user to the team. Callers must hold the team seat lock so the invitation lookup, the seat
 * check and the membership write are atomic.
 *
 * The invitation is read here rather than reused from before the lock: one revoked, re-roled or expired
 * in the meantime must not still hand out its role, and one created while we waited must be applied
 * rather than left reserving a seat. An invitation converts its reservation through the shared
 * `addMemberFromInvitation`; without one, JIT provisioning takes a brand-new seat when the team allows it.
 */
async function joinTeamUnderLock(
  tx: Prisma.TransactionClient,
  { teamId, userId, email, allowJit }: { teamId: string; userId: string; email: string; allowJit: boolean },
): Promise<void> {
  // A concurrent login for the same user may have added them while this one waited for the lock; checking
  // seats or invitations again would reject a user who is already in
  const existingMembership = await tx.teamMember.findUnique({ where: { userId }, select: { teamId: true } });
  if (existingMembership) {
    return;
  }
  const invitation = await tx.teamMemberInvitation.findFirst({
    where: { teamId, email, expiresAt: { gte: new Date() } },
    select: { id: true, role: true },
  });
  if (invitation) {
    await addMemberFromInvitation(tx, { teamId, userId, invitation });
    return;
  }
  if (!allowJit) {
    throw new SsoAutoProvisioningDisabled('User not invited. JIT provisioning is disabled for this team.');
  }

  // IdP-sourced role is intentionally not trusted — JIT users always default to MEMBER
  await assertSeatAvailable(tx, { teamId, kind: 'ADD', role: TEAM_MEMBER_ROLE_MEMBER });
  await tx.teamMember.create({
    data: {
      teamId,
      userId,
      role: TEAM_MEMBER_ROLE_MEMBER,
      accessProfileId: await findDefaultAccessProfileId(tx, teamId),
      status: TEAM_MEMBER_STATUS_ACTIVE,
      createdById: userId,
      updatedById: userId,
    },
  });
  // An expired invitation left behind would reserve a seat again if an admin resent it to a member
  await tx.teamMemberInvitation.deleteMany({ where: { teamId, email } });
}

/**
 * SSO identities are stored under `<configurationId>:<IdP subject>`, not the bare subject.
 *
 * AuthIdentity's primary key (provider, providerAccountId) is global, and the subject (a SAML NameID or OIDC `sub`) is
 * chosen by whichever IdP signed the response. Without the prefix, any team with its own IdP could mint a row for
 * another organization's subject (for example `bob@victim.com`) and make that person's own SSO login collide.
 * Rows written before this existed use the bare subject (or email) and are re-keyed the next time their user signs in.
 */
export function buildSsoProviderAccountId(
  configScope: { samlConfigurationId?: string | null; oidcConfigurationId?: string | null },
  rawIdentifier: string,
): string {
  // Exactly one: with both set, picking either would key the identity under a configuration the caller may not mean
  if (!!configScope.samlConfigurationId === !!configScope.oidcConfigurationId) {
    throw new SsoInvalidAction('Exactly one SSO configuration is required to identify an SSO account');
  }
  return `${configScope.samlConfigurationId || configScope.oidcConfigurationId}:${rawIdentifier}`;
}

/**
 * Look up a user via their AuthIdentity row. The lookup is scoped to the team's
 * SAML/OIDC config so we don't resolve to an identity row from a different config
 * that happens to share the same provider/providerAccountId. This scoping does not
 * itself prevent cross-tenant collisions — AuthIdentity uniqueness is still global
 * on (provider, providerAccountId), so conflicting rows surface as write failures
 * handled by the callers of this helper.
 */
async function findUserBySsoIdentity(params: {
  provider: SsoProviderType;
  providerAccountId: string;
  samlConfigurationId?: string | null;
  oidcConfigurationId?: string | null;
}): Promise<AuthenticatedUser | null> {
  const { provider, providerAccountId, samlConfigurationId, oidcConfigurationId } = params;
  // AuthIdentity rows set exactly one of these (SAML rows have samlConfigurationId, OIDC rows
  // have oidcConfigurationId). Callers must mirror that invariant — passing neither leaves the
  // lookup tenant-unscoped; passing both produces an AND filter no row can match.
  if (!!samlConfigurationId === !!oidcConfigurationId) {
    throw new SsoInvalidAction('SSO identity lookup requires exactly one of samlConfigurationId or oidcConfigurationId');
  }
  const identity = await prisma.authIdentity.findFirst({
    where: {
      provider,
      providerAccountId,
      ...(samlConfigurationId ? { samlConfigurationId } : {}),
      ...(oidcConfigurationId ? { oidcConfigurationId } : {}),
    },
    select: { user: { select: AuthenticatedUserSelect } },
  });
  return identity?.user ? AuthenticatedUserSchema.parse(identity.user) : null;
}

/**
 * Moves an identity (and its extension tokens) to the current key format so later logins take the fast path, and
 * stamps the configuration it now belongs to.
 *
 * The move is scoped to `userId`, so it can only ever touch a row owned by the user the caller resolved.
 */
async function rekeySsoIdentity({
  userId,
  provider,
  from,
  to,
  configScope,
  logContext,
}: {
  userId: string;
  provider: SsoProviderType;
  from: string;
  to: string;
  configScope: { samlConfigurationId?: string | null; oidcConfigurationId?: string | null };
  logContext: Record<string, unknown>;
}) {
  const activeConfiguration = configScope.samlConfigurationId
    ? { samlConfigurationId: configScope.samlConfigurationId }
    : { oidcConfigurationId: configScope.oidcConfigurationId };
  try {
    const [{ count: movedIdentityCount }] = await prisma.$transaction([
      prisma.authIdentity.updateMany({
        where: { userId, provider, providerAccountId: from },
        data: { providerAccountId: to, ...activeConfiguration },
      }),
      prisma.webExtensionToken.updateMany({
        where: { userId, provider, providerAccountId: from },
        data: { providerAccountId: to },
      }),
    ]);
    if (movedIdentityCount > 0) {
      return;
    }
  } catch (err) {
    if (isUniqueConstraintError(err)) {
      // Another row already owns (provider, to). Silently continuing would let the next login's first lookup
      // resolve to the wrong user. Surface the collision so an admin can sort it out.
      logger.error(
        { err, userId, provider, from, to, ...logContext },
        'SSO identity migration blocked: another row already owns the target key. Possible account collision.',
      );
      throw new SsoAmbiguousAccount(
        'Your SSO identity is in conflict with another account. Please contact your administrator for assistance.',
      );
    }
    // Continuing after a failed migration would make the downstream upsert in handleSsoLogin create a second
    // row (its where-clause misses the still-old-keyed row), leaving an orphan. A transient re-login is better.
    logger.error(
      { err, userId, provider, from, to, ...logContext },
      'SSO identity migration failed: blocking login to avoid creating an orphan identity row',
    );
    throw new SsoInvalidAction('We could not complete your sign-in. Please try again in a moment.');
  }

  // Nothing was moved: the row is no longer under the old key. A concurrent login of the same user (two tabs, or a
  // desktop and a web login) usually moved it first, which is success as long as the target row is this user's
  // and belongs to this configuration.
  const migratedIdentity = await prisma.authIdentity.findUnique({
    where: { provider_providerAccountId: { provider, providerAccountId: to } },
    select: { userId: true, samlConfigurationId: true, oidcConfigurationId: true },
  });
  const isSameConfiguration = configScope.samlConfigurationId
    ? migratedIdentity?.samlConfigurationId === configScope.samlConfigurationId
    : migratedIdentity?.oidcConfigurationId === configScope.oidcConfigurationId;
  if (migratedIdentity?.userId === userId && isSameConfiguration) {
    return;
  }
  logger.error(
    { userId, provider, from, to, existingUserId: migratedIdentity?.userId, ...logContext },
    'SSO identity migration failed: the identity is no longer under its old key and the new key is not this user’s',
  );
  throw new SsoInvalidAction('We could not complete your sign-in. Please try again in a moment.');
}

/**
 * Re-keys an SSO identity that carries no configuration id, for a user who is already a member of the team that
 * owns the configuration.
 *
 * `linkSsoIdentity` wrote such rows (keyed by the bare email, both configuration ids NULL) for existing users who
 * joined a team through SSO between the SSO launch and the introduction of configuration-scoped lookups. Those
 * lookups can never see them, so without this the login would add a second identity and strand the old one.
 *
 * The row is found by its owner, never by its key alone: an unscoped key says nothing about which organization's
 * IdP issued it, and matching on it globally would bring back the cross-tenant collision the key prefix removes.
 */
async function adoptUnscopedSsoIdentity({
  user,
  provider,
  email,
  subject,
  teamId,
  targetProviderAccountId,
  configScope,
}: {
  user: AuthenticatedUser;
  provider: SsoProviderType;
  email: string;
  subject: string | undefined;
  teamId: string;
  targetProviderAccountId: string;
  configScope: { samlConfigurationId?: string | null; oidcConfigurationId?: string | null };
}) {
  if (user.teamMembership?.teamId !== teamId) {
    return;
  }
  const unscopedIdentity = await prisma.authIdentity.findFirst({
    where: {
      userId: user.id,
      provider,
      providerAccountId: { in: subject ? [subject, email] : [email] },
      samlConfigurationId: null,
      oidcConfigurationId: null,
    },
    select: { providerAccountId: true },
  });
  if (!unscopedIdentity) {
    return;
  }
  await rekeySsoIdentity({
    userId: user.id,
    provider,
    from: unscopedIdentity.providerAccountId,
    to: targetProviderAccountId,
    configScope,
    logContext: { email, subject, teamId },
  });
}

/**
 * Resolve the user for an incoming SSO login, preferring stable IdP subject over email.
 *
 * Lookup order:
 * 1. AuthIdentity keyed by `<configurationId>:<IdP subject>` — the normal path once rows are migrated.
 * 2. AuthIdentity keyed by the un-prefixed subject (written before keys carried the configuration).
 * 3. AuthIdentity keyed by the email, with then without the prefix (written before subjects were tracked, or
 *    when the IdP sends none).
 *    A hit on 2 or 3 re-keys the identity (and any matching extension tokens) to the current format so
 *    subsequent logins take the fast path.
 * 4. User.findMany by email with a dupe guard — first-time SSO for a user whose account
 *    pre-existed. If multiple users share this email, we cannot safely pick one and throw.
 *
 * Every subject key is tried before any email key, and the first hit ends the search. The subject is the IdP's
 * permanent name for the person; the email is an attribute that can be shared, changed or handed to somebody else.
 * So when the subject finds one member and the email would have found another, the subject's owner is the person
 * who authenticated: they are signed in, and the other member's identity is neither read nor re-keyed, so it is
 * still theirs at their own next login. Refusing instead would lock a correctly identified person out because of
 * someone else's stale row.
 */
export async function resolveSsoUser(params: {
  provider: SsoProviderType;
  email: string;
  subject: string | undefined;
  teamId: string;
  samlConfigurationId?: string | null;
  oidcConfigurationId?: string | null;
}): Promise<AuthenticatedUser | null> {
  const { provider, email, subject, teamId, samlConfigurationId, oidcConfigurationId } = params;
  const configScope = { samlConfigurationId, oidcConfigurationId };

  const targetProviderAccountId = buildSsoProviderAccountId(configScope, subject || email);
  const subjectProviderAccountIds = subject ? [targetProviderAccountId, subject] : [];
  const emailProviderAccountIds = [buildSsoProviderAccountId(configScope, email), email];
  const candidateProviderAccountIds = [...new Set([...subjectProviderAccountIds, ...emailProviderAccountIds])];

  for (const candidateProviderAccountId of candidateProviderAccountIds) {
    const identityUser = await findUserBySsoIdentity({ provider, providerAccountId: candidateProviderAccountId, ...configScope });
    if (!identityUser) {
      continue;
    }
    if (candidateProviderAccountId === targetProviderAccountId) {
      return identityUser;
    }
    await rekeySsoIdentity({
      userId: identityUser.id,
      provider,
      from: candidateProviderAccountId,
      to: targetProviderAccountId,
      configScope,
      logContext: { email, subject },
    });
    return identityUser;
  }

  const emailUser = await findSsoUserByEmail({ provider, email, teamId });
  if (emailUser) {
    await adoptUnscopedSsoIdentity({ user: emailUser, provider, email, subject, teamId, targetProviderAccountId, configScope });
  }
  return emailUser;
}

/**
 * Last resort when no SSO identity exists for this configuration: the account that owns the asserted email.
 */
async function findSsoUserByEmail({
  provider,
  email,
  teamId,
}: {
  provider: SsoProviderType;
  email: string;
  teamId: string;
}): Promise<AuthenticatedUser | null> {
  const usersWithEmail = await prisma.user.findMany({ where: { email }, select: AuthenticatedUserSelect });
  if (usersWithEmail.length === 0) {
    return null;
  }
  if (usersWithEmail.length === 1) {
    return AuthenticatedUserSchema.parse(usersWithEmail[0]);
  }
  // Multiple users share this email globally — try to disambiguate by scoping to this team's
  // membership. Each user has at most one teamMembership, so a single match in this scope is safe.
  const teamMatches = usersWithEmail.filter((user) => user.teamMembership?.teamId === teamId);
  if (teamMatches.length === 1) {
    return AuthenticatedUserSchema.parse(teamMatches[0]);
  }
  logger.warn(
    { email, provider, teamId, matchCount: usersWithEmail.length, teamMatchCount: teamMatches.length },
    'SSO login blocked: multiple users share this email and no SSO identity exists to disambiguate',
  );
  throw new SsoAmbiguousAccount('Your account cannot be uniquely identified. Please contact your administrator for assistance.');
}

/**
 * Handle SSO login flow for both SAML and OIDC
 *
 * Security model:
 * 1. User must authenticate via their IdP (SAML/OIDC)
 * 2. Email from SSO assertion is used to identify/create user
 * 3. User is added to team if:
 *    - JIT provisioning is enabled, OR
 *    - User has a valid invitation
 * 4. For existing users with different emails - they must link manually (not via SSO)
 *
 * Flow:
 * 1. Validate SSO is enabled for team and provider matches
 * 2. Check if user exists by email (from SSO assertion)
 * 3. If user doesn't exist:
 *    - Check if JIT provisioning enabled OR invitation exists
 *    - Create new user
 * 4. If user exists but not in team:
 *    - Check if JIT provisioning enabled OR invitation exists
 *    - Add to team
 * 5. Verify user's team membership is active
 * 6. Link SSO identity to user
 * 7. Create session
 */
export async function handleSsoLogin(
  provider: SsoProviderType,
  teamId: string,
  userInfo: SsoUserInfo,
  req: Request<unknown, unknown, unknown, unknown>,
): Promise<AuthenticatedUser> {
  userInfo = sanitizeUserInfo(userInfo);
  const email = userInfo.email.toLowerCase();
  const subject = userInfo.subject?.trim() || undefined;

  // Validate SSO is enabled for this team
  const loginConfig = await getLoginConfiguration({ teamId });

  if (!loginConfig) {
    throw new ProviderNotAllowed('Team login configuration not found');
  }

  if (!loginConfig.ssoEnabled || loginConfig.ssoProvider === 'NONE') {
    throw new ProviderNotAllowed('SSO is not enabled for this team');
  }

  // Validate email domain if configured and matches the one in the response
  // This ensures only users from allowed domains can login via SSO
  const domains = new Set(loginConfig.domains || []);
  if (!domains.has(userInfo.email.split('@')[1].toLowerCase())) {
    throw new ProviderNotAllowed('Invalid email domain for this team');
  }

  // Validate provider matches configuration
  const expectedProvider = loginConfig.ssoProvider.toLowerCase();
  if (expectedProvider !== provider) {
    throw new ProviderNotAllowed(`Expected ${expectedProvider} but received ${provider}`);
  }

  // Only the config matching the active provider should be stamped on AuthIdentity rows or passed
  // to lookups — findUserBySsoIdentity/linkSsoIdentity require exactly one to be set, and a team
  // may legitimately have both SAML and OIDC configurations stored even though only one is active.
  const configScope = {
    samlConfigurationId: provider === 'saml' ? loginConfig.samlConfiguration?.id : undefined,
    oidcConfigurationId: provider === 'oidc' ? loginConfig.oidcConfiguration?.id : undefined,
  };
  const ssoProviderAccountId = buildSsoProviderAccountId(configScope, subject || email);

  // Check for team invitation (used for both new users and existing users not in team)
  const invitation = await prisma.teamMemberInvitation.findFirst({
    where: {
      teamId,
      email,
      expiresAt: { gte: new Date() },
    },
  });

  // Resolve the user via AuthIdentity first (stable IdP subject), falling back to email
  // lookup with a duplicate-email guard. See resolveSsoUser for details.
  const existingUser = await resolveSsoUser({
    provider,
    email,
    subject,
    teamId,
    ...configScope,
  });

  // User doesn't exist - create new user via JIT provisioning or invitation
  // If a concurrent request already created the user (race condition), catch the
  // unique constraint violation and fall through to the existing-user flow.
  if (!existingUser) {
    if (!loginConfig.ssoJitProvisioningEnabled && !invitation) {
      throw new SsoAutoProvisioningDisabled('User not invited. JIT provisioning is disabled for this team.');
    }

    try {
      // Create the user and their membership in one transaction under the team row lock. The user row
      // comes first because the membership references it; a rejected seat check or a JIT refusal rolls
      // the user back with it.
      const newUser = await withTeamSeatLock(teamId, async (tx) => {
        const { id: userId } = await tx.user.create({
          data: {
            email,
            name: [userInfo.firstName, userInfo.lastName].filter(Boolean).join(' ') || email,
            emailVerified: true,
            lastLoggedIn: new Date(),
            preferences: { create: { skipFrontdoorLogin: false } },
            entitlements: {
              create: { chromeExtension: false, recordSync: false, googleDrive: false, desktop: false, salesforceCanvas: false },
            },
            identities: {
              create: {
                type: 'sso',
                provider,
                providerAccountId: ssoProviderAccountId,
                email,
                emailVerified: true,
                username: userInfo.userName,
                name: [userInfo.firstName, userInfo.lastName].filter(Boolean).join(' ') || email,
                givenName: userInfo.firstName,
                familyName: userInfo.lastName,
                isPrimary: true,
                ...configScope,
              },
            },
            authFactors: {
              create: {
                type: '2fa-email',
                enabled: ENV.JETSTREAM_AUTH_2FA_EMAIL_DEFAULT_VALUE,
              },
            },
          },
          select: { id: true },
        });
        await joinTeamUnderLock(tx, { teamId, userId, email, allowJit: !!loginConfig.ssoJitProvisioningEnabled });
        return tx.user
          .findFirstOrThrow({ select: AuthenticatedUserSelect, where: { id: userId } })
          .then((user) => AuthenticatedUserSchema.parse(user));
      });

      logger.info({ userId: newUser.id, teamId, provider, email }, 'New user created via SSO JIT provisioning');
      createUserActivity({
        action: 'SSO_JIT_PROVISIONED',
        method: provider.toUpperCase(),
        userId: newUser.id,
        email,
        teamId,
        success: true,
      });

      // Initialize session for new user
      // Note: Provider is stored as-is in session for SSO (saml/oidc)
      const newUserMfa = getSsoMfaRequirements(loginConfig, newUser);
      await initSession(req, {
        user: newUser,
        isNewUser: true,
        provider,
        providerAccountId: ssoProviderAccountId,
        providerType: 'sso',
        teamInviteResponse: null,
        mfaEnrollmentRequired: newUserMfa.mfaEnrollmentRequired,
        verificationRequired: {
          email: false,
          twoFactor: newUserMfa.twoFactor,
        },
      });

      return newUser;
    } catch (error) {
      if (!isUniqueConstraintError(error)) {
        rethrowSsoSeatLimit(error, { teamId, email });
      }
      // A concurrent request created the user first — re-fetch and continue to existing-user flow
      logger.info({ teamId, provider, email }, 'SSO user creation race condition detected, retrying as existing user');
    }
  }

  // Re-resolve the user (either already found above, or just created by a concurrent request)
  const user =
    existingUser ||
    (await resolveSsoUser({
      provider,
      email,
      subject,
      teamId,
      ...configScope,
    }));

  if (!user) {
    // Should not happen, but guard against it
    throw new SsoInvalidAction('Unable to find or create user');
  }

  // User exists - check team membership
  if (!user.teamMembership) {
    const allowJit = loginConfig?.ssoJitProvisioningEnabled;

    if (!invitation && !allowJit) {
      throw new SsoAutoProvisioningDisabled('User is not a member of this team and no invitation was found.');
    }

    try {
      await withTeamSeatLock(teamId, (tx) => joinTeamUnderLock(tx, { teamId, userId: user.id, email, allowJit: !!allowJit }));
    } catch (error) {
      if (!isUniqueConstraintError(error)) {
        rethrowSsoSeatLimit(error, { teamId, email, userId: user.id });
      }
      // A concurrent request already added this user to the team — continue
      logger.info({ userId: user.id, teamId, provider, email }, 'SSO team member creation race condition detected, continuing');
    }

    // Reload user to get team membership
    const reloadedUser = await prisma.user
      .findFirstOrThrow({
        select: AuthenticatedUserSelect,
        where: { id: user.id },
      })
      .then((u) => AuthenticatedUserSchema.parse(u));

    // Link SSO identity if not already linked
    await linkSsoIdentity(reloadedUser.id, provider, email, userInfo, configScope);

    logger.info({ userId: reloadedUser.id, teamId, provider, email }, 'Existing user added to team via SSO');

    // Update last login and initialize session
    await prisma.user.update({
      where: { id: reloadedUser.id },
      data: { lastLoggedIn: new Date() },
    });

    const addedUserMfa = getSsoMfaRequirements(loginConfig, reloadedUser);
    await initSession(req, {
      user: reloadedUser,
      isNewUser: false,
      provider,
      providerAccountId: ssoProviderAccountId,
      providerType: 'sso',
      teamInviteResponse: null,
      mfaEnrollmentRequired: addedUserMfa.mfaEnrollmentRequired,
      verificationRequired: {
        email: false,
        twoFactor: addedUserMfa.twoFactor,
      },
    });

    return reloadedUser;
  }

  // User has team membership - validate it
  if (user.teamMembership.teamId !== teamId) {
    throw new SsoInvalidAction('User already belongs to a different team');
  }

  if (user.teamMembership.status !== TEAM_MEMBER_STATUS_ACTIVE) {
    throw new SsoInvalidAction('User team membership is inactive');
  }

  const providerAccountId = ssoProviderAccountId;

  // AuthIdentity's composite PK (provider, providerAccountId) is global. If another user already
  // owns this row (e.g. cross-tenant subject collision), the nested upsert below would route to
  // CREATE and blow up with a raw unique-constraint error. Surface it as SsoAmbiguousAccount
  // for a consistent UX with linkSsoIdentity.
  const existingIdentity = await prisma.authIdentity.findUnique({
    where: { provider_providerAccountId: { provider, providerAccountId } },
    select: { userId: true },
  });
  if (existingIdentity && existingIdentity.userId !== user.id) {
    logger.error(
      { existingUserId: existingIdentity.userId, currentUserId: user.id, provider, providerAccountId },
      'SSO login blocked: identity row already belongs to a different user',
    );
    throw new SsoAmbiguousAccount(
      'Your SSO identity is in conflict with another account. Please contact your administrator for assistance.',
    );
  }

  // Update last login
  await prisma.user.update({
    where: { id: user.id },
    data: {
      name: [userInfo.firstName, userInfo.lastName].filter(Boolean).join(' ') || email,
      lastLoggedIn: new Date(),
      identities: {
        upsert: {
          create: {
            type: 'sso',
            provider,
            providerAccountId,
            email,
            emailVerified: true,
            username: email,
            name: [userInfo.firstName, userInfo.lastName].filter(Boolean).join(' ') || email,
            givenName: userInfo.firstName,
            familyName: userInfo.lastName,
            isPrimary: true,
            ...configScope,
          },
          update: {
            email,
            name: [userInfo.firstName, userInfo.lastName].filter(Boolean).join(' ') || email,
            username: userInfo.userName,
            ...configScope,
          },
          where: { provider_providerAccountId: { provider, providerAccountId } },
        },
      },
    },
  });

  // Initialize session
  const returningUserMfa = getSsoMfaRequirements(loginConfig, user);
  await initSession(req, {
    user,
    isNewUser: false,
    provider,
    providerAccountId,
    providerType: 'sso',
    teamInviteResponse: null,
    mfaEnrollmentRequired: returningUserMfa.mfaEnrollmentRequired,
    verificationRequired: {
      email: false,
      twoFactor: returningUserMfa.twoFactor,
    },
  });

  logger.info({ userId: user.id, teamId, provider, email }, 'SSO login successful');

  return user;
}

/**
 * Link SSO identity to user if not already linked. Keyed by IdP subject when available,
 * falling back to email for backward compat / IdPs that don't send a subject.
 */
export async function linkSsoIdentity(
  userId: string,
  provider: SsoProviderType,
  email: string,
  userInfoInput: SsoUserInfo,
  config: { samlConfigurationId?: string | null; oidcConfigurationId?: string | null },
): Promise<void> {
  // Mirror findUserBySsoIdentity's invariant: AuthIdentity rows set exactly one of these.
  // Refusing to write a row that doesn't conform prevents a future caller bug from silently
  // producing unscoped legacy-shaped rows.
  if (!!config.samlConfigurationId === !!config.oidcConfigurationId) {
    throw new SsoInvalidAction('SSO identity link requires exactly one of samlConfigurationId or oidcConfigurationId');
  }
  const userInfo = sanitizeUserInfo(userInfoInput);
  const providerAccountId = buildSsoProviderAccountId(config, userInfo.subject?.trim() || email);

  const existingIdentity = await prisma.authIdentity.findUnique({
    where: {
      provider_providerAccountId: {
        provider,
        providerAccountId,
      },
    },
    select: { userId: true },
  });

  // AuthIdentity PK is (provider, providerAccountId) globally — a row may already exist
  // for a different user (e.g. cross-tenant NameID collision). Silently returning would leave
  // this user with no linked identity, and on next login the subject-first lookup could resolve
  // to the other account. Refuse to proceed.
  if (existingIdentity && existingIdentity.userId !== userId) {
    logger.error(
      { existingUserId: existingIdentity.userId, newUserId: userId, provider, providerAccountId },
      'SSO identity link blocked: row exists for a different user',
    );
    throw new SsoAmbiguousAccount(
      'Your SSO identity is in conflict with another account. Please contact your administrator for assistance.',
    );
  }

  if (!existingIdentity) {
    await prisma.authIdentity.create({
      data: {
        userId,
        provider: provider as any, // SSO providers stored as strings in DB
        providerAccountId,
        email,
        emailVerified: true,
        username: email,
        name: [userInfo.firstName, userInfo.lastName].filter(Boolean).join(' ') || email,
        givenName: userInfo.firstName,
        familyName: userInfo.lastName,
        type: 'sso',
        isPrimary: false,
        samlConfigurationId: config.samlConfigurationId,
        oidcConfigurationId: config.oidcConfigurationId,
      },
    });
  }
}

/**
 * Discover SSO configuration by email
 * Used on login page to determine if user should use SSO
 */
export async function discoverSsoConfigByDomain(domain: string): Promise<{
  teamId: string;
  ssoProvider: 'SAML' | 'OIDC';
  ssoEnabled: boolean;
  ssoBypassEnabled: boolean;
  ssoBypassEnabledRoles: TeamMemberRole[];
} | null> {
  const result = await discoverSsoByDomain(domain);

  if (!result) {
    return null;
  }

  return {
    teamId: result.teamId,
    ssoProvider: result.loginConfig.ssoProvider as 'SAML' | 'OIDC',
    ssoEnabled: result.loginConfig.ssoEnabled,
    ssoBypassEnabled: result.loginConfig.ssoBypassEnabled,
    ssoBypassEnabledRoles: result.loginConfig.ssoBypassEnabledRoles,
  };
}
