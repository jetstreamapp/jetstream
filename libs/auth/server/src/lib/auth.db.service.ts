import { DbCacheProvider, ENV, logger, prisma } from '@jetstream/api-config';
import {
  AuthenticatedUser,
  AuthenticatedUserSchema,
  ExternalTokenSessionWithLocation,
  LoginActivityUserFacing,
  LoginConfiguration,
  LoginConfigurationSchema,
  OauthProviderType,
  ProviderType,
  ProviderTypeCredentials,
  ProviderTypeOauth,
  ProviderTypeSso,
  ProviderUser,
  SessionData,
  SsoProviderType,
  TokenSource,
  TwoFactorType,
  TwoFactorTypeOtp,
  TwoFactorTypeWithoutEmail,
  UserProfileSession,
  UserSession,
  UserSessionAndExtTokensAndActivityWithLocation,
  UserSessionWithLocation,
  UserSessionWithLocationAndUser,
} from '@jetstream/auth/types';
import { Prisma } from '@jetstream/prisma';
import { AUTH_ERROR_MESSAGES, LOGIN_METHODS, type LoginMethod } from '@jetstream/shared/constants';
import { decryptString, encryptString } from '@jetstream/shared/node-utils';
import {
  ACCOUNT_LOCKOUT_DURATION_MINUTES,
  getErrorMessageAndStackObj,
  groupByFlat,
  isSsoRequiredForRole,
  isSsoRequiredForSession,
  MAX_FAILED_LOGIN_ATTEMPTS,
  PASSWORD_HISTORY_COUNT,
} from '@jetstream/shared/utils';
import {
  addMemberFromInvitation,
  auditSeatLimitRejection,
  checkSeatAvailability,
  findDefaultAccessProfileId,
  SeatLimitError,
  withTeamLock,
} from '@jetstream/team-seats';
import { Maybe, TEAM_MEMBER_ROLE_MEMBER, TEAM_MEMBER_STATUS_ACTIVE } from '@jetstream/types';
import { addDays, startOfDay } from 'date-fns';
import { addMinutes } from 'date-fns/addMinutes';
import clamp from 'lodash/clamp';
import { LRUCache } from 'lru-cache';
import { actionDisplayName, methodDisplayName } from './auth-logging.db.service';
import {
  CURRENT_TOS_VERSION,
  DELETE_AUTH_ACTIVITY_DAYS,
  DELETE_EMAIL_ACTIVITY_DAYS,
  DELETE_EXPIRED_DOMAIN_VERIFICATION_DAYS,
  DELETE_MAILGUN_WEBHOOK_DAYS,
  DELETE_TOKEN_DAYS,
  PASSWORD_RESET_DURATION_MINUTES,
  PLACEHOLDER_USER_ID,
} from './auth.constants';
import {
  AccountLocked,
  AuthError,
  EmailDomainNotAllowed,
  IdentityLinkingNotAllowed,
  InactiveUser,
  InvalidAction,
  InvalidCredentials,
  InvalidOrExpiredResetToken,
  InvalidProvider,
  LoginWithExistingIdentity,
  PasswordResetRequired,
  PasswordReused,
  ProviderEmailNotVerified,
  ProviderNotAllowed,
  SsoRequired,
} from './auth.errors';
import { ensureAuthError, lookupGeoLocationFromIpAddresses } from './auth.service';
import { checkUserAgentSimilarity, hashPassword, REMEMBER_DEVICE_DAYS, timingSafeStringCompare, verifyPassword } from './auth.utils';
import { isEmailDomainBlocked } from './blocked-email-domain.db.service';
import { expirePendingEmailChangeRequests, type EmailChangeResolvedVia, type EmailChangeStatus } from './email-change.db.service';
import { notifySessionsRevoked } from './session-revocation';

// This is potentially accessed multiple times in a transaction for a user, cache data to avoid DB access
const LOGIN_CONFIGURATION_CACHE = new LRUCache<string, { value: LoginConfiguration | null }>({
  max: 500,
  // 1 minute
  ttl: 1000 * 60,
});

export const PLACEHOLDER_USER = AuthenticatedUserSchema.parse({
  id: PLACEHOLDER_USER_ID,
  name: 'Invalid User',
  email: 'invalid@invalid.com',
  emailVerified: false,
  authFactors: [],
  teamMembership: null,
  tosAcceptedVersion: 'invalid',
} satisfies AuthenticatedUser);

// Mirrors AuthenticatedUserSchema
export const AuthenticatedUserSelect = {
  id: true,
  name: true,
  email: true,
  emailVerified: true,
  tosAcceptedVersion: true,
  appMetadata: false,
  authFactors: {
    select: {
      type: true,
      enabled: true,
      secret: false,
    },
  },
  teamMembership: {
    select: {
      teamId: true,
      role: true,
      status: true,
    },
    where: {
      team: {
        status: 'ACTIVE',
      },
    },
  },
} satisfies Prisma.UserSelect;

// TODO: move this somewhere else as it applies to a lot more than just auth at this point
export async function pruneExpiredRecords() {
  await prisma.loginActivity.deleteMany({
    where: {
      createdAt: { lte: addDays(startOfDay(new Date()), -DELETE_AUTH_ACTIVITY_DAYS) },
    },
  });
  await prisma.emailActivity.deleteMany({
    where: {
      createdAt: { lte: addDays(startOfDay(new Date()), -DELETE_EMAIL_ACTIVITY_DAYS) },
    },
  });
  await prisma.passwordResetToken.deleteMany({
    where: {
      expiresAt: { lte: addDays(startOfDay(new Date()), -DELETE_TOKEN_DAYS) },
    },
  });
  await prisma.rememberedDevice.deleteMany({
    where: {
      expiresAt: { lte: addDays(startOfDay(new Date()), -DELETE_TOKEN_DAYS) },
    },
  });
  await prisma.webExtensionToken.deleteMany({
    where: {
      expiresAt: { lte: addDays(startOfDay(new Date()), -DELETE_TOKEN_DAYS) },
    },
  });
  await prisma.mailgunWebhookEvent.deleteMany({
    where: {
      createdAt: { lte: addDays(startOfDay(new Date()), -DELETE_MAILGUN_WEBHOOK_DAYS) },
    },
  });
  // Delete domain verification records that have expired and were never verified
  await prisma.domainVerification.deleteMany({
    where: {
      status: 'PENDING',
      expiresAt: { lte: addDays(startOfDay(new Date()), -DELETE_EXPIRED_DOMAIN_VERIFICATION_DAYS) },
    },
  });
  // Only flips abandoned requests to a terminal state - email_change_request rows are never deleted,
  // they are the permanent history of every email change.
  await expirePendingEmailChangeRequests();
  await DbCacheProvider.cleanupExpired();
  // Reap expired distributed rate-limit rows (PgRateLimitStore). Rows are only reset in place when
  // the same key is hit again, so without this every distinct IP/email key would leave a permanent row.
  await prisma.rateLimitHit.deleteMany({
    where: { expiresAt: { lt: new Date() } },
  });
}

async function findUserByProviderId(provider: OauthProviderType, providerAccountId: string) {
  return await prisma.user
    .findFirst({
      select: AuthenticatedUserSelect,
      where: {
        identities: { some: { provider, providerAccountId } },
      },
    })
    .then((user) => {
      if (!user) {
        return user;
      }
      return AuthenticatedUserSchema.parse(user);
    });
}

async function findUsersByEmail(email: string) {
  email = email.toLowerCase();
  return prisma.user
    .findMany({
      select: AuthenticatedUserSelect,
      where: { email },
    })
    .then((user) => AuthenticatedUserSchema.array().parse(user));
}

/**
 * This should only be used for internal purposes, such as when a user is already authenticated
 */
export async function findUserById_UNSAFE(id: string) {
  return await prisma.user
    .findFirstOrThrow({
      select: AuthenticatedUserSelect,
      where: { id },
    })
    .then((user) => AuthenticatedUserSchema.parse(user));
}

export function clearLoginConfigurationCacheItem(key: string) {
  LOGIN_CONFIGURATION_CACHE.delete(key);
}

export async function getLoginConfiguration({
  teamId,
  client = prisma,
}: {
  teamId: string;
  skipCache?: false;
  client?: Prisma.TransactionClient | typeof prisma;
}): Promise<LoginConfiguration | null> {
  return client.team
    .findFirst({
      select: {
        loginConfig: {
          select: {
            id: true,
            allowedMfaMethods: true,
            allowedProviders: true,
            allowIdentityLinking: true,
            autoAddToTeam: true,
            domains: true,
            requireMfa: true,
            ssoRequireMfa: true,
            ssoBypassEnabled: true,
            // Omitting this let the schema default (['ADMIN']) stand in for the team's real setting,
            // so SSO bypass was always evaluated against ADMIN no matter what the team configured
            ssoBypassEnabledRoles: true,
            ssoEnabled: true,
            ssoJitProvisioningEnabled: true,
            ssoProvider: true,
            samlConfiguration: {
              select: { id: true },
            },
            oidcConfiguration: {
              select: { id: true },
            },
            team: {
              select: {
                id: true,
              },
            },
          },
        },
      },
      where: { id: teamId },
    })
    .then((team) => {
      const config = team?.loginConfig;
      if (!config) {
        return null;
      }
      const value = LoginConfigurationSchema.parse(config);
      return value;
    });
}

export async function setUserEmailVerified(id: string) {
  return prisma.user
    .update({
      select: AuthenticatedUserSelect,
      data: { emailVerified: true },
      where: { id },
    })
    .then((user) => AuthenticatedUserSchema.parse(user));
}

export async function createRememberDevice({
  deviceId,
  ipAddress,
  userId,
  userAgent,
}: {
  userId: string;
  deviceId: string;
  ipAddress: string;
  userAgent?: Maybe<string>;
}) {
  return prisma.rememberedDevice.create({
    select: { id: true },
    data: {
      userId,
      deviceId,
      ipAddress,
      userAgent,
      expiresAt: addDays(new Date(), REMEMBER_DEVICE_DAYS),
    },
  });
}

export async function hasRememberDeviceRecord({
  deviceId,
  ipAddress,
  userId,
  userAgent = null,
}: {
  userId: string;
  deviceId: string;
  ipAddress: string;
  userAgent?: Maybe<string>;
}) {
  try {
    const rememberMe = await prisma.rememberedDevice.findFirst({
      select: {
        id: true,
        deviceId: true,
        userAgent: true,
        ipAddress: true,
        expiresAt: true,
      },
      where: {
        userId,
        deviceId,
        expiresAt: { gte: new Date() },
      },
    });

    if (!rememberMe) {
      return false;
    }

    if (rememberMe.userAgent) {
      if (!userAgent || !checkUserAgentSimilarity(rememberMe.userAgent, userAgent)) {
        // The deviceId is the remember-device cookie value, a bearer secret that skips 2FA, so it never goes to the logs
        logger.warn(
          { userId, rememberedDeviceId: rememberMe.id },
          `User agent mismatch for remembered device: ${rememberMe.userAgent} !== ${userAgent}`,
        );
        return false;
      }
    }

    // refresh the expiration date
    await prisma.rememberedDevice.update({
      data: {
        expiresAt: addDays(new Date(), REMEMBER_DEVICE_DAYS),
        ipAddress: ipAddress || rememberMe.ipAddress,
        userAgent: userAgent || rememberMe.userAgent,
      },
      where: { id: rememberMe.id },
    });

    return true;
  } catch (ex) {
    logger.error({ ...getErrorMessageAndStackObj(ex), userId }, 'Error checking for remember device record');
    return false;
  }
}

export async function getAuthFactors(userId: string) {
  return prisma.authFactors.findMany({
    select: {
      type: true,
      enabled: true,
      createdAt: true,
      updatedAt: true,
    },
    where: { userId },
  });
}

export async function getTotpAuthenticationFactor(userId: string) {
  return prisma.authFactors
    .findFirstOrThrow({
      select: {
        type: true,
        enabled: true,
        secret: true,
      },
      where: { userId, type: '2fa-otp', enabled: true, secret: { not: null } },
    })
    .then((factor) => {
      // eslint-disable-next-line @typescript-eslint/no-non-null-assertion
      const secret = decryptString(factor.secret!, ENV.JETSTREAM_AUTH_OTP_SECRET);
      return { type: '2fa-otp', enabled: factor.enabled, secret };
    });
}

/**
 * A remembered device skips the second factor at login, on the strength of a 2FA check that was passed with the
 * factors the account had at that time. Whenever those factors or the account's login methods change (authenticator
 * added/replaced/removed, any factor enabled/disabled, identity unlinked) every remembered device is forgotten, so
 * the next login from each device has to pass 2FA again. Run it in the same transaction as the change.
 *
 * Password and email changes get the same result through revokeAllUserSessions.
 */
function forgetRememberedDevices(client: Prisma.TransactionClient | typeof prisma, userId: string) {
  return client.rememberedDevice.deleteMany({ where: { userId } });
}

/**
 * Stores (or replaces) the user's authenticator secret and enables the factor.
 * Enabling a factor is subject to the team's allowed MFA methods, exactly like the toggle route.
 */
export async function createOrUpdateOtpAuthFactor(
  user: Pick<UserProfileSession, 'id' | 'email' | 'teamMembership'>,
  secretPlainText: string,
) {
  const userId = user.id;
  const secret = encryptString(secretPlainText, ENV.JETSTREAM_AUTH_OTP_SECRET);

  await prisma.$transaction(async (tx) => {
    await lockUserForLoginMethodChange(tx, userId);
    await checkMfaActionAllowedOrThrow(user, '2fa-otp', 'enable', tx);

    const factors = await tx.authFactors.findMany({
      select: { type: true, userId: true },
      where: { userId, type: { not: '2fa-email' } },
    });
    // Set all others to disabled
    for (const factor of factors) {
      await tx.authFactors.update({
        data: { enabled: false },
        where: { userId_type: { type: factor.type, userId: factor.userId } },
      });
    }
    // Save the new one
    await tx.authFactors.upsert({
      create: {
        userId,
        type: '2fa-otp',
        enabled: true,
        secret,
      },
      update: {
        type: '2fa-otp',
        enabled: true,
        secret,
      },
      where: { userId_type: { userId, type: '2fa-otp' } },
    });
    await forgetRememberedDevices(tx, userId);
  });
  return getAuthFactors(userId);
}

/**
 * Checks the login configuration to ensure the action is allowed based on the login configuration
 * If adding a factor, ensure it is allowed
 * If removing/deleting a factor, ensure that a remaining factor still exists if required
 */
export async function checkMfaActionAllowedOrThrow(
  user: Pick<UserProfileSession, 'id' | 'email' | 'teamMembership'>,
  type: TwoFactorTypeWithoutEmail,
  action: 'enable' | 'disable' | 'delete',
  client: Prisma.TransactionClient | typeof prisma = prisma,
) {
  const userId = user.id;

  const activeTeamMembership = await client.teamMember.findFirst({
    select: { teamId: true },
    where: {
      userId,
      status: TEAM_MEMBER_STATUS_ACTIVE,
      team: { status: 'ACTIVE' },
    },
  });

  const loginConfiguration = activeTeamMembership?.teamId
    ? await getLoginConfiguration({ teamId: activeTeamMembership.teamId, client })
    : null;

  if (!loginConfiguration) {
    return null;
  }

  if (action === 'enable' && loginConfiguration.allowedMfaMethods?.has(type) === false) {
    throw new InvalidAction(`MFA factor ${type} is not allowed`);
  }

  const requiresMfa =
    loginConfiguration.requireMfa ||
    (loginConfiguration.ssoEnabled && loginConfiguration.ssoProvider !== 'NONE' && loginConfiguration.ssoRequireMfa);
  if (action !== 'enable' && requiresMfa) {
    const alternativeActiveAuthFactors = await client.authFactors.findMany({
      select: { type: true },
      where: { userId, enabled: true, type: { not: type } },
    });

    const hasOtherAllowedMfaMethods = new Set(loginConfiguration.allowedMfaMethods);
    hasOtherAllowedMfaMethods.delete(type);

    const hasValidAlternativeFactor = alternativeActiveAuthFactors.some(({ type }) =>
      hasOtherAllowedMfaMethods.has(type as TwoFactorTypeWithoutEmail),
    );

    if (!hasValidAlternativeFactor) {
      throw new InvalidAction(`You must have at least one allowed MFA factor enabled`);
    }
  }

  return loginConfiguration;
}

export async function toggleEnableDisableAuthFactor(
  user: Pick<UserProfileSession, 'id' | 'email' | 'teamMembership'>,
  type: TwoFactorTypeWithoutEmail,
  action: 'enable' | 'disable',
) {
  if (!user?.id || !user?.email) {
    throw new Error('Invalid user');
  }

  const userId = user.id;

  await prisma.$transaction(async (tx) => {
    await lockUserForLoginMethodChange(tx, userId);
    await checkMfaActionAllowedOrThrow(user, type, action, tx);

    // When enabling, ensure all others are disabled
    if (action === 'enable') {
      // For non-totp, ensure we have a record (totp setup is handled separately)
      if (type !== '2fa-otp') {
        await tx.authFactors.upsert({
          create: { type, userId, enabled: true },
          update: { enabled: true },
          where: { userId_type: { type, userId } },
        });
      } else {
        await tx.authFactors.update({
          data: { enabled: true },
          where: { userId_type: { userId, type } },
        });
      }
    } else {
      await tx.authFactors.update({
        data: { enabled: false },
        where: { userId_type: { userId, type } },
      });
    }
    await forgetRememberedDevices(tx, userId);
  });
  return getAuthFactors(userId);
}

export async function deleteAuthFactor(user: Pick<UserProfileSession, 'id' | 'email' | 'teamMembership'>, type: TwoFactorTypeWithoutEmail) {
  if (!user?.id || !user?.email) {
    throw new Error('Invalid user');
  }

  const userId = user.id;

  await prisma.$transaction(async (tx) => {
    await lockUserForLoginMethodChange(tx, userId);
    await checkMfaActionAllowedOrThrow(user, type, 'delete', tx);

    await tx.authFactors.delete({
      where: { userId_type: { type, userId } },
    });
    await forgetRememberedDevices(tx, userId);
  });
  return getAuthFactors(userId);
}

export async function getAllSessions(userId: string, currentSessionId: string) {
  if (!userId) {
    throw new Error('Invalid userId');
  }
  const sessions = await getUserSessions(userId);
  const webTokenSessions = await getUserWebExtensionSessions(userId);
  const loginActivity = await getUserActivity(userId);
  const output: UserSessionAndExtTokensAndActivityWithLocation = {
    currentSessionId,
    sessions,
    webTokenSessions,
    loginActivity,
  };
  return output;
}

export async function getUserSessions(userId: string, omitLocationData?: boolean): Promise<UserSessionWithLocation[]> {
  if (!userId) {
    throw new Error('Invalid userId');
  }
  const sessions: UserSessionWithLocation[] = await prisma.sessions
    .findMany({
      select: {
        sid: true,
        sess: true,
        expire: true,
        createdAt: true,
        userId: true,
      },
      where: {
        sess: {
          path: ['user', 'id'],
          equals: userId,
        },
      },
    })
    .then((sessions) => sessions.map(convertSessionToUserSession));

  // Fetch location data and add to each session
  if (!omitLocationData && sessions.length > 0) {
    try {
      return await lookupGeoLocationFromIpAddresses(sessions.map(({ ipAddress }) => ipAddress)).then((locationInfo) =>
        locationInfo.map(({ location }, i): UserSessionWithLocation => ({
          ...sessions[i],
          location,
        })),
      );
    } catch (ex) {
      logger.warn({ ...getErrorMessageAndStackObj(ex) }, 'Error fetching location data for sessions');
    }
  }

  return sessions;
}

/**
 * Return all user sessions for a team, including location data if available.
 */
export async function getTeamUserSessions({
  teamId,
  omitLocationData,
  limit,
  cursor,
}: {
  teamId: string;
  omitLocationData?: boolean;
  limit?: number;
  cursor?: { sid: string };
}): Promise<UserSessionWithLocationAndUser[]> {
  if (!teamId) {
    throw new Error('Invalid teamId');
  }

  const users = await prisma.teamMember
    .findMany({
      where: { teamId },
      select: {
        userId: true,
        user: {
          select: {
            id: true,
            name: true,
            email: true,
          },
        },
      },
    })
    .then((teamMember) => teamMember.map(({ user }) => user));

  const usersById = groupByFlat(users, 'id');
  const userIds = users.map(({ id }) => id);

  const sessions = await prisma.sessions
    .findMany({
      select: { sid: true, sess: true, expire: true, createdAt: true, userId: true },
      orderBy: [{ createdAt: 'desc' }, { sid: 'desc' }],
      where: {
        userId: { in: userIds },
      },
      cursor,
      take: clamp(limit ?? 25, 1, 100),
      skip: cursor ? 1 : 0, // Skip the cursor
    })
    .then((sessions) =>
      sessions.map((session): UserSessionWithLocationAndUser => {
        const userSessionWithLocation = convertSessionToUserSession(session);
        return {
          ...userSessionWithLocation,
          user: usersById[userSessionWithLocation.userId],
        };
      }),
    );

  // Fetch location data and add to each session
  if (!omitLocationData && sessions.length > 0) {
    try {
      return await lookupGeoLocationFromIpAddresses(sessions.map(({ ipAddress }) => ipAddress)).then((locationInfo) =>
        locationInfo.map(({ location }, i): UserSessionWithLocationAndUser => ({
          ...sessions[i],
          location,
        })),
      );
    } catch (ex) {
      logger.warn({ ...getErrorMessageAndStackObj(ex) }, 'Error fetching location data for sessions');
    }
  }

  return sessions;
}

export async function revokeTeamUserSession({ sessionId, teamId }: { teamId: string; sessionId: string }) {
  if (!teamId) {
    throw new Error('Invalid teamId');
  }

  if (!sessionId) {
    throw new Error('Invalid sessionId');
  }

  const session = await prisma.sessions.findFirst({
    select: { sid: true, userId: true },
    where: {
      sid: sessionId,
    },
  });

  if (!session) {
    throw new Error('Session not found');
  }

  const isValidSession = await prisma.teamMember
    .count({
      where: { teamId, userId: session.userId },
    })
    .then((count) => count === 1);

  if (!isValidSession) {
    throw new Error('Invalid sessionId');
  }

  await prisma.sessions.delete({
    where: { sid: sessionId },
  });
  notifySessionsRevoked({ type: 'session', sessionId });
}

export async function getUserWebExtensionSessions(userId: string, omitLocationData?: boolean): Promise<ExternalTokenSessionWithLocation[]> {
  if (!userId) {
    throw new Error('Invalid userId');
  }
  const webTokenSessions = await prisma.webExtensionToken
    .findMany({
      select: {
        id: true,
        source: true,
        createdAt: true,
        expiresAt: true,
        ipAddress: true,
        userAgent: true,
      },
      where: { userId, type: 'AUTH_TOKEN' },
    })
    .then((token) => {
      return token.map((token) => ({
        id: token.id,
        source: token.source as TokenSource,
        createdAt: token.createdAt.toISOString(),
        expiresAt: token.expiresAt.toISOString(),
        ipAddress: token.ipAddress,
        userAgent: token.userAgent,
      }));
    });

  if (!omitLocationData && webTokenSessions.length > 0) {
    try {
      return await lookupGeoLocationFromIpAddresses(webTokenSessions.map(({ ipAddress }) => ipAddress)).then((locationInfo) =>
        locationInfo.map(({ location }, i): ExternalTokenSessionWithLocation => ({
          ...webTokenSessions[i],
          location,
        })),
      );
    } catch (ex) {
      logger.warn({ ...getErrorMessageAndStackObj(ex) }, 'Error fetching location data for webTokens');
    }
  }

  return webTokenSessions;
}

export async function getUserActivity(userId: string) {
  if (!userId) {
    throw new Error('Invalid userId');
  }
  const recentActivity: LoginActivityUserFacing[] = await prisma.loginActivity
    .findMany({
      select: {
        id: true,
        action: true,
        createdAt: true,
        errorMessage: true,
        ipAddress: true,
        method: true,
        success: true,
        userAgent: true,
      },
      where: { userId, action: { notIn: ['OAUTH_INIT', 'DELETE_ACCOUNT'] } },
      take: 25,
      orderBy: { createdAt: 'desc' },
    })
    .then((records) =>
      records.map((record) => ({
        ...record,
        action: actionDisplayName[record.action] || record.action,
        method: (record.method ? methodDisplayName[record.method] : record.method) || record.method,
        createdAt: record.createdAt.toISOString(),
      })),
    );

  try {
    // mutate records to add location property if there is an associated ip address
    const activityWithIpAddress = recentActivity.filter((item) => item.ipAddress);
    await lookupGeoLocationFromIpAddresses(activityWithIpAddress.map(({ ipAddress }) => ipAddress) as string[]).then((locationInfo) => {
      activityWithIpAddress.forEach((activityWithIpAddress, i) => {
        activityWithIpAddress.location = locationInfo[i].location;
      });
    });
  } catch (ex) {
    logger.warn({ ...getErrorMessageAndStackObj(ex) }, 'Error fetching location data for recent activity');
  }

  return recentActivity;
}

export async function getTeamUserActivity({ teamId, limit, cursor }: { teamId: string; limit?: number; cursor?: { id: number } }) {
  if (!teamId) {
    throw new Error('Invalid teamId');
  }

  // For backwards compatibility - we did not always capture teamId in events
  // This can be removed after ~March 2027
  const userIds = await prisma.teamMember
    .findMany({ where: { teamId }, select: { userId: true } })
    .then((teamMember) => teamMember.map(({ userId }) => userId));

  const recentActivity: LoginActivityUserFacing[] = await prisma.loginActivity
    .findMany({
      select: {
        id: true,
        action: true,
        createdAt: true,
        errorMessage: true,
        ipAddress: true,
        method: true,
        success: true,
        userAgent: true,
        user: {
          select: {
            id: true,
            name: true,
            email: true,
          },
        },
      },
      // Filter by teamId directly — captures pre-auth events (SSO_DISCOVER, SSO_START) that have no userId,
      // and preserves history for users who have since been removed from the team.
      where: { OR: [{ userId: { in: userIds } }, { teamId }], action: { notIn: ['OAUTH_INIT', 'DELETE_ACCOUNT'] } },
      cursor,
      take: clamp(limit ?? 25, 1, 100),
      skip: cursor ? 1 : 0, // Skip the cursor
      orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
    })
    .then((records) =>
      records.map((record) => ({
        ...record,
        action: actionDisplayName[record.action] || record.action,
        method: (record.method ? methodDisplayName[record.method] : record.method) || record.method,
        createdAt: record.createdAt.toISOString(),
      })),
    );

  try {
    // mutate records to add location property if there is an associated ip address
    const activityWithIpAddress = recentActivity.filter((item) => item.ipAddress);
    await lookupGeoLocationFromIpAddresses(activityWithIpAddress.map(({ ipAddress }) => ipAddress) as string[]).then((locationInfo) => {
      activityWithIpAddress.forEach((activityWithIpAddress, i) => {
        activityWithIpAddress.location = locationInfo[i].location;
      });
    });
  } catch (ex) {
    logger.warn({ ...getErrorMessageAndStackObj(ex) }, 'Error fetching location data for recent activity');
  }

  return recentActivity;
}

export async function revokeUserSession(userId: string, sessionId: string) {
  if (!userId || !sessionId) {
    throw new Error('Invalid parameters');
  }
  await prisma.sessions.delete({
    where: {
      sess: {
        path: ['user', 'id'],
        equals: userId,
      },
      sid: sessionId,
    },
  });
  notifySessionsRevoked({ type: 'session', sessionId });
}

export async function revokeExternalSession(userId: string, sessionId: string) {
  if (!userId || !sessionId) {
    throw new Error('Invalid parameters');
  }
  const token = await prisma.webExtensionToken.findFirst({ select: { deviceId: true }, where: { id: sessionId, userId } });
  await prisma.webExtensionToken.deleteMany({
    where: { id: sessionId, userId },
  });
  if (token) {
    notifySessionsRevoked({ type: 'device', userId, deviceId: token.deviceId });
  }
}

/**
 * @param client pass a transaction client when revocation must be atomic with the credential change
 * that triggered it, so a partially-applied change can never leave a live session behind. The
 * revocation is then NOT announced here - the rows are still visible until the transaction commits,
 * so a disconnected client could reconnect and outlive the revocation - and the caller must call
 * notifySessionsRevoked once the transaction has committed.
 */
export async function revokeAllUserSessions(
  userId: string,
  exceptId?: Maybe<string>,
  client: Prisma.TransactionClient | typeof prisma = prisma,
) {
  if (!userId) {
    throw new Error('Invalid parameters');
  }
  const sessionsWhere: Prisma.sessionsWhereInput = exceptId ? { userId: { equals: userId }, NOT: { sid: exceptId } } : { userId };

  if (client !== prisma) {
    // The caller owns the transaction (and the notification, once it has committed)
    await client.sessions.deleteMany({ where: sessionsWhere });
    await client.webExtensionToken.deleteMany({ where: { userId } });
    await client.rememberedDevice.deleteMany({ where: { userId } });
    return;
  }

  try {
    // One transaction, so a revocation is all or nothing: a failure part-way can no longer leave the sessions deleted
    // with the tokens or remembered devices still alive (and the caller told nothing was revoked).
    await prisma.$transaction([
      prisma.sessions.deleteMany({ where: sessionsWhere }),
      // exceptId refers to a session sid, never a webExtensionToken UUID — always clear all of the user's tokens.
      prisma.webExtensionToken.deleteMany({ where: { userId } }),
      // Remembered devices skip 2FA at login, so a stolen remember-device cookie must not survive a revocation
      prisma.rememberedDevice.deleteMany({ where: { userId } }),
    ]);
  } finally {
    // Also on failure: an error can surface after the transaction actually committed (lost connection on COMMIT),
    // and sockets of deleted sessions must never be left connected. When nothing was deleted the disconnect is
    // harmless - the client reconnects with its still-valid session.
    notifySessionsRevoked({ type: 'user', userId, exceptSessionId: exceptId });
  }
}

/**
 * Serializes every writer that claims an email address, so a uniqueness check and the write that
 * depends on it cannot be interleaved by a concurrent transaction.
 *
 * This exists because User.email has no unique constraint (production contains duplicates, and the
 * sign-in paths have explicit multi-match handling for them), so the database cannot reject a
 * conflicting write on its own. The lock is transaction-scoped and released on COMMIT or ROLLBACK.
 */
export async function withEmailAddressLock(tx: Prisma.TransactionClient, email: string) {
  await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${`email:${email.toLowerCase()}`}))`;
}

/** A concurrent request created an account with the address after the caller checked that there was none */
export class EmailAddressInUseError extends Error {}

/**
 * Must run before every insert into User, in the same transaction. Two sign-ups for one address can both pass the
 * earlier lookup, and the second account would leave the address ambiguous for password and OAuth sign in.
 * A caller that needs the team row lock takes it first, so that every sign-up acquires the two in the same order.
 */
export async function lockUnusedEmailAddressOrThrow(tx: Prisma.TransactionClient, email: string) {
  await withEmailAddressLock(tx, email);
  if (await tx.user.findFirst({ select: { id: true }, where: { email: email.toLowerCase() } })) {
    throw new EmailAddressInUseError('An account with this email address already exists');
  }
}

/**
 * Serializes every writer that rebuilds `LoginConfiguration.domains` from the team's verified DomainVerification
 * records. Each one reads the records and then overwrites the list, so two concurrent domain changes would each
 * miss the other's uncommitted record and the later write would drop a domain from SSO and domain auto-join.
 * Take it before reading the records: under ReadCommitted, every read after the lock sees all committed changes.
 */
export async function lockTeamLoginConfiguration(tx: Prisma.TransactionClient, teamId: string) {
  await tx.$queryRaw`SELECT "id" FROM "login_configuration" WHERE "teamId" = ${teamId}::uuid FOR UPDATE`;
}

/** Recheck the policy in the transaction that grants the invitation's current role. */
export async function isSsoRequiredForInvitedRole(
  tx: Prisma.TransactionClient,
  { teamId, role, sessionProvider }: { teamId: string; role: string; sessionProvider: string },
) {
  await lockTeamLoginConfiguration(tx, teamId);
  const config = await tx.loginConfiguration.findUnique({
    where: { teamId },
    select: { ssoEnabled: true, ssoProvider: true, ssoBypassEnabled: true, ssoBypassEnabledRoles: true },
  });
  return !!config && isSsoRequiredForSession(config, role, sessionProvider);
}

export async function updateUserSessionTeamMembership({
  userId,
  teamMembership,
}: {
  userId: string;
  teamMembership: AuthenticatedUser['teamMembership'] | null;
}) {
  if (!userId) {
    throw new Error('Invalid parameters');
  }

  // Targeted JSONB patch — rewrite ONLY the sess->'user'->'teamMembership' path rather than
  // read-modify-writing the entire sess blob. Writing back the whole snapshot races with
  // express-session's rolling-cookie touch, CSRF rotation, and any other in-flight mutation
  // on the same session row, silently reverting concurrent writes.
  //
  // jsonb_set with create_if_missing=true handles sessions where sess.user exists but
  // teamMembership was never set. Sessions whose sess.user is absent (or has a different id)
  // are filtered out by the user_id predicate — that column is a generated expression of
  // (sess->'user'->>'id')::uuid and is NULL when sess.user is missing.
  const serializedMembership = teamMembership == null ? 'null' : JSON.stringify(teamMembership);

  return prisma.$executeRaw`
    UPDATE sessions
    SET sess = jsonb_set(sess, '{user,teamMembership}', ${serializedMembership}::jsonb, true)
    WHERE user_id = ${userId}::uuid
      AND sess ? 'user'
  `;
}

/**
 * Whether the user could sign in with a password under their team's current login policy: the team allows password
 * login and does not require SSO for their role. Someone without a team, or whose team is suspended, always can.
 */
export async function isPasswordLoginAllowedForUser(
  userId: string,
  client: Prisma.TransactionClient | typeof prisma = prisma,
): Promise<boolean> {
  const membership = await client.teamMember.findFirst({
    select: { teamId: true, role: true },
    where: { userId, team: { status: 'ACTIVE' } },
  });
  const loginConfiguration = membership && (await getLoginConfiguration({ teamId: membership.teamId, client }));
  if (!loginConfiguration) {
    return true;
  }
  return loginConfiguration.allowedProviders.has('credentials') && !isSsoRequiredForRole(loginConfiguration, membership.role);
}

export async function setPasswordForUser(id: string, password: string, exceptSessionId?: string) {
  const hashedPassword = await hashPassword(password);

  // The preconditions are read under two locks. The user row lock stops two requests for one account both finding
  // no password set. The email address lock does the same across accounts that share an address, which have
  // separate rows. The address lock is taken first, the order every other writer of an email address uses.
  let sessionsRevoked = false;
  let error: Error | null;
  try {
    error = await prisma.$transaction(async (tx) => {
      const userBeforeLock = await tx.user.findUnique({ select: { email: true }, where: { id } });
      if (!userBeforeLock) {
        return new InvalidCredentials(`User not found with id ${id}`);
      }
      await withEmailAddressLock(tx, userBeforeLock.email);
      await lockUserForLoginMethodChange(tx, id);
      const UNSAFE_userWithPassword = await tx.user.findUnique({
        select: { id: true, password: true, email: true },
        where: { id },
      });

      if (!UNSAFE_userWithPassword) {
        return new InvalidCredentials(`User not found with id ${id}`);
      }

      // Changing an existing password goes through the reset flow. Removing and re-adding one is guarded by the
      // step-up check on the route, so it cannot be used to sidestep that.
      if (UNSAFE_userWithPassword.password) {
        return new Error('Cannot set password when already set, you must go through the password reset flow');
      }

      if (!(await isPasswordLoginAllowedForUser(id, tx))) {
        return new Error('Your team does not allow signing in with a password');
      }

      // The address lock above covers the address read before it, so it only holds if the address is unchanged
      if (UNSAFE_userWithPassword.email !== userBeforeLock.email) {
        return new Error('Your email address changed while setting the password, please try again');
      }

      // Several users can share the address, so look for one with a password rather than inspecting an arbitrary match
      const otherUserWithPassword = await tx.user.findFirst({
        select: { id: true },
        where: { id: { not: id }, email: UNSAFE_userWithPassword.email, hasPasswordSet: true },
      });

      if (otherUserWithPassword) {
        return new Error('Cannot set password, another user with the same email address already has a password set');
      }

      await applyPasswordChange(tx, { userId: id, password, hashedPassword, isReset: false, exceptSessionId });
      sessionsRevoked = true;
      return null;
    });
  } finally {
    notifyIfSessionsRevoked(sessionsRevoked, { userId: id, exceptSessionId });
  }

  if (error) {
    return { error };
  }

  return prisma.user
    .findFirstOrThrow({
      select: AuthenticatedUserSelect,
      where: { id },
    })
    .then((user) => AuthenticatedUserSchema.parse(user));
}

export const generatePasswordResetToken = async (email: string) => {
  email = email.toLowerCase();
  const users = await prisma.user.findMany({
    where: { email },
    select: { id: true, password: true, teamMembership: { select: { status: true } } },
  });

  if (users.length === 0) {
    throw new InvalidAction('User does not exist');
  }

  if (users[0].teamMembership && users[0].teamMembership.status !== TEAM_MEMBER_STATUS_ACTIVE) {
    throw new InvalidAction('User is inactive and their password cannot be reset');
  }

  const usersWithPasswordSet = users.filter((user) => user.password !== null);

  if (users.length === 1 || usersWithPasswordSet.length === 1) {
    const targetUser = usersWithPasswordSet.length === 1 ? usersWithPasswordSet[0] : users[0];

    if (!(await isPasswordLoginAllowedForUser(targetUser.id))) {
      throw new InvalidAction('The login policy of the user does not allow signing in with a password');
    }

    // Delete existing token if present
    await prisma.passwordResetToken.deleteMany({
      where: { email },
    });

    const passwordResetToken = await prisma.passwordResetToken.create({
      data: {
        userId: targetUser.id,
        email,
        expiresAt: addMinutes(new Date(), PASSWORD_RESET_DURATION_MINUTES),
      },
    });

    return passwordResetToken;
  }

  if (usersWithPasswordSet.length === 0) {
    throw new InvalidAction('No users with a password set for this email');
  }

  throw new InvalidAction('Multiple users with the same email address and a password set');
};

const GENERIC_INVALID_RESET_TOKEN_MESSAGE = 'Invalid or expired reset token';

export const resetUserPassword = async (email: string, token: string, password: string) => {
  email = email.toLowerCase();

  // Load every row for this email: two concurrent generatePasswordResetToken calls can leave multiple live rows
  // (delete+insert is not transactional, and email is not uniquely constrained on its own), and any one of them
  // may be the token that was submitted.
  const resetTokens = await prisma.passwordResetToken.findMany({
    select: {
      token: true,
      userId: true,
      expiresAt: true,
      user: {
        select: { teamMembership: { select: { status: true } } },
      },
    },
    where: { email },
    // Deterministic order, so the row named in the mismatch log line below is stable
    orderBy: [{ expiresAt: 'desc' }, { token: 'desc' }],
  });

  // Generic message used for all invalid/expired/inactive cases below to avoid leaking
  // whether a reset token is currently active for the supplied email over the API.
  // Server-side `logger.warn` at each branch preserves context for ops/debug.

  if (resetTokens.length === 0) {
    logger.warn({ email }, '[AUTH][PASSWORD_RESET][NO_TOKEN] No reset token exists for email');
    throw new InvalidOrExpiredResetToken(GENERIC_INVALID_RESET_TOKEN_MESSAGE);
  }

  const matchingToken = resetTokens.find(({ token: stored }) => timingSafeStringCompare(stored, token));

  if (!matchingToken) {
    // Bad submissions deliberately do not delete the stored token: this endpoint is unauthenticated, so anyone could
    // otherwise destroy a victim's pending reset token (and with the login lockout, their recovery path).
    // The token is a random UUID and the route is IP rate limited, so guessing is not viable.
    logger.warn(
      { email, userId: resetTokens[0].userId },
      '[AUTH][PASSWORD_RESET][MISMATCH] Provided reset token does not match stored token',
    );
    throw new InvalidOrExpiredResetToken(GENERIC_INVALID_RESET_TOKEN_MESSAGE);
  }

  const { expiresAt, user, userId, token: matchedToken } = matchingToken;
  const { teamMembership } = user;
  const now = new Date();

  if (expiresAt <= now) {
    logger.warn({ email, userId, expiresAt }, '[AUTH][PASSWORD_RESET][EXPIRED] Reset token is expired');
    await prisma.passwordResetToken.deleteMany({ where: { email, token: matchedToken } });
    throw new InvalidOrExpiredResetToken(GENERIC_INVALID_RESET_TOKEN_MESSAGE);
  }

  if (teamMembership && teamMembership.status !== TEAM_MEMBER_STATUS_ACTIVE) {
    logger.warn(
      { email, userId, teamStatus: teamMembership.status },
      '[AUTH][PASSWORD_RESET][INACTIVE_USER] User is inactive and their password cannot be reset',
    );
    throw new InvalidOrExpiredResetToken(GENERIC_INVALID_RESET_TOKEN_MESSAGE);
  }

  // The policy can change, or the user can join a team, while the link is still valid
  if (!(await isPasswordLoginAllowedForUser(userId))) {
    logger.warn({ email, userId }, '[AUTH][PASSWORD_RESET][NOT_ALLOWED] Login policy does not allow signing in with a password');
    throw new InvalidOrExpiredResetToken(GENERIC_INVALID_RESET_TOKEN_MESSAGE);
  }

  const hashedPassword = await hashPassword(password);

  let sessionsRevoked = false;
  try {
    await prisma.$transaction(async (tx) => {
      await lockUserForLoginMethodChange(tx, userId);
      // An email change deletes the account's tokens, but one issued for the old address while it was being applied
      // can outlive it. The mailbox it was sent to no longer has a say over this account.
      const { email: currentEmail } = await tx.user.findUniqueOrThrow({ select: { email: true }, where: { id: userId } });
      if (currentEmail.toLowerCase() !== email) {
        logger.warn({ email, userId }, '[AUTH][PASSWORD_RESET][EMAIL_CHANGED] Reset token was issued for a previous email address');
        throw new InvalidOrExpiredResetToken(GENERIC_INVALID_RESET_TOKEN_MESSAGE);
      }
      // Claim only the still-current token. A failed password change rolls the claim back.
      const { count } = await tx.passwordResetToken.deleteMany({
        where: { userId, email, token: matchedToken, expiresAt: { gt: new Date() } },
      });
      if (count !== 1) {
        logger.warn(
          { email, userId },
          '[AUTH][PASSWORD_RESET][ALREADY_CONSUMED] Reset token was consumed or replaced by a concurrent request',
        );
        throw new InvalidOrExpiredResetToken(GENERIC_INVALID_RESET_TOKEN_MESSAGE);
      }
      await applyPasswordChange(tx, { userId, password, hashedPassword, isReset: true });
      await tx.passwordResetToken.deleteMany({ where: { email } });
      sessionsRevoked = true;
    });
  } finally {
    notifyIfSessionsRevoked(sessionsRevoked, { userId });
  }

  return userId;
};

/**
 * Serializes changes to a user's login methods on their row lock. Removing the password and unlinking an
 * identity each check that the other login method still exists before removing their own; without the lock,
 * concurrent requests could both pass that check and leave the user with no way to log in.
 */
/**
 * Called from a `finally` around a password-change transaction. Once the transaction body has deleted the
 * sessions, a failure can still surface after the commit landed (lost connection on COMMIT), and sockets of
 * deleted sessions must never be left connected. When the transaction did roll back the disconnect is
 * harmless: the client reconnects with its still-valid session.
 */
function notifyIfSessionsRevoked(sessionsRevoked: boolean, { userId, exceptSessionId }: { userId: string; exceptSessionId?: string }) {
  if (sessionsRevoked) {
    notifySessionsRevoked({ type: 'user', userId, exceptSessionId });
  }
}

async function lockUserForLoginMethodChange(tx: Prisma.TransactionClient, userId: string) {
  await tx.$queryRaw`SELECT "id" FROM "User" WHERE "id" = ${userId}::uuid FOR UPDATE`;
}

/**
 * Remove the password from a user, as long as they have an OAuth identity to log in with instead.
 * SSO identities do not count as an alternative because SSO login depends on the team's configuration.
 */
export const removePasswordFromUser = async (id: string) => {
  return prisma.$transaction(async (tx) => {
    await lockUserForLoginMethodChange(tx, id);
    const UNSAFE_userWithPassword = await tx.user.findUniqueOrThrow({
      select: { id: true, password: true, identities: { select: { provider: true, type: true } } },
      where: { id },
    });

    if (!UNSAFE_userWithPassword.password) {
      return { error: new Error('Password is not set') };
    }

    // FIXME: should we allow using magic link to login? in which case we can remove the password without oauth provider
    if (!UNSAFE_userWithPassword.identities.some(({ type }) => type === 'oauth')) {
      return { error: new Error('Your password cannot be removed without an alternative login method, such as a social provider') };
    }

    const now = new Date();
    const user = await tx.user.update({
      select: AuthenticatedUserSelect,
      data: { password: null, passwordUpdatedAt: now },
      where: { id },
    });
    await cancelEmailChangesForPasswordUpdate(tx, id, now, false);
    return AuthenticatedUserSchema.parse(user);
  });
};

function convertSessionToUserSession(session: { sid: string; sess: unknown; expire: Date; createdAt: Date; userId: string }): UserSession {
  const { sid, sess, expire, createdAt, userId } = session;
  const { ipAddress, loginTime, provider, providerAccountId, userAgent } = sess as unknown as SessionData;
  return {
    userId,
    sessionId: sid,
    expires: expire.toISOString(),
    userAgent,
    ipAddress,
    loginTime: new Date(loginTime).toISOString(),
    provider,
    providerAccountId,
    createdAt: createdAt.toISOString(),
  };
}

// A constant, precomputed bcrypt hash (cost 10, matching hashPassword) used to spend the same
// ~bcrypt-cost on the account-not-found path as on the wrong-password path, so login response
// timing does not reveal whether an account exists. Precomputed rather than hashed on first use so
// the not-found path always pays exactly one bcrypt compare — lazily hashing would make the first
// not-found login after a cold start measurably slower. The plaintext is irrelevant because the
// comparison result is ignored — the not-found branch always returns InvalidCredentials.
const DUMMY_PASSWORD_HASH = '$2b$10$/nMyPEWfg3COKJfQ0K35c.2i2o4gTHdfdDYhDyFuBviJHrtgFl5VW';

/**
 * Shared tail of every password check: lockout, bcrypt compare, failed-attempt accounting, and
 * forced-reset. Both the login path (resolved by email) and the step-up path (resolved by id) funnel
 * through here so their security semantics cannot drift apart.
 *
 * `invalidCredentialsMessage` differs per caller: login must not distinguish a bad email from a bad
 * password, while step-up already knows exactly which account it is checking.
 */
async function verifyPasswordForUserRecord(
  { id: userId, email, password: hashedPassword }: { id: string; email: string; password: string },
  password: string,
  invalidCredentialsMessage: string,
): Promise<{ error: AuthError | null; user?: AuthenticatedUser; verifiedCredential?: VerifiedCredential }> {
  // Check if account is locked
  const lockStatus = await isAccountLocked(userId);
  if (lockStatus.isLocked) {
    return {
      error: new AccountLocked(
        `Account is locked due to too many failed login attempts. Please try again later or reset your password.`,
        lockStatus.lockedUntil,
      ),
    };
  }

  if (await verifyPassword(password, hashedPassword)) {
    // The lock was checked before the (slow) bcrypt compare, so a parallel burst of guesses can all get this far
    // after the threshold was reached. Clearing the counters only while the account is still unlocked - in one
    // statement - means a correct guess that lands after the lock is refused like any other attempt.
    const wasUnlocked = await resetFailedLoginAttemptsUnlessLocked(userId);
    if (!wasUnlocked) {
      // The same error a wrong guess gets once the threshold is reached. Anything else (other wording, an extra
      // query) would tell whoever sent the burst which of their guesses was the right password.
      return { error: createLockedAfterFailedAttemptsError() };
    }

    // Only told to someone who knows the password: before the compare, any guess would reveal that the account
    // exists and that its password was flagged
    const resetRequired = await isPasswordResetRequired(userId);
    if (resetRequired.required) {
      return {
        error: new PasswordResetRequired(resetRequired.reason || 'Password reset required'),
      };
    }

    const currentUser = await prisma.user.findFirstOrThrow({
      select: { ...AuthenticatedUserSelect, password: true, passwordUpdatedAt: true },
      where: { id: userId },
    });

    // The hash was read before the (slow) bcrypt compare, and the password or email may have been changed since.
    // What was checked is then no longer a credential for this account.
    if (currentUser.password !== hashedPassword || currentUser.email !== email) {
      return { error: new InvalidCredentials(invalidCredentialsMessage, { userId }) };
    }

    return {
      error: null,
      user: AuthenticatedUserSchema.parse(currentUser),
      verifiedCredential: { userId, email, passwordUpdatedAt: currentUser.passwordUpdatedAt },
    };
  }

  // Failed login - record attempt
  const failedAttempt = await recordFailedLoginAttempt(userId);

  if (failedAttempt.isLocked) {
    return { error: createLockedAfterFailedAttemptsError() };
  }

  // The userId is retained only as server-side metadata (for failed-attempt tracking/logging),
  // never surfaced to the client.
  return {
    error: new InvalidCredentials(invalidCredentialsMessage, { userId }),
  };
}

/** The state of an account when its password was verified, used to notice a later change of password or email */
export interface VerifiedCredential {
  userId: string;
  email: string;
  passwordUpdatedAt: Date | null;
}

/**
 * Whether the password and email are still the ones that were verified.
 *
 * Password and email changes hold the same row lock while they delete the user's sessions. For a session that is
 * already stored, that leaves two outcomes: the change committed first and is seen here, or it starts later and
 * deletes the session itself.
 */
export async function isVerifiedCredentialCurrent({ userId, email, passwordUpdatedAt }: VerifiedCredential): Promise<boolean> {
  return prisma.$transaction(async (tx) => {
    await lockUserForLoginMethodChange(tx, userId);
    const user = await tx.user.findUnique({ select: { email: true, passwordUpdatedAt: true }, where: { id: userId } });
    return !!user && user.email === email && user.passwordUpdatedAt?.getTime() === passwordUpdatedAt?.getTime();
  });
}

/** What a password attempt is told once the account is locked, whether that attempt was right or wrong */
function createLockedAfterFailedAttemptsError() {
  return new AccountLocked(
    `Account has been locked due to too many failed login attempts. Please try again in ${ACCOUNT_LOCKOUT_DURATION_MINUTES} minutes or reset your password.`,
  );
}

async function getUserAndVerifyPassword(email: string, password: string) {
  email = email.toLowerCase();
  const UNSAFE_userWithPassword = await prisma.user.findFirst({
    select: { id: true, email: true, password: true },
    where: { email, password: { not: null } },
  });

  if (!UNSAFE_userWithPassword?.password) {
    // Run a bcrypt comparison against a dummy hash so the not-found path takes the same time as a
    // wrong-password path, removing the timing oracle. Return the SAME generic error as a wrong
    // password so the message/errorType cannot be used to enumerate registered accounts.
    await verifyPassword(password, DUMMY_PASSWORD_HASH);
    return { error: new InvalidCredentials('Incorrect email or password') };
  }

  // Identical message/errorType on both failure paths so the response cannot be used to distinguish
  // a registered email from an unregistered one.
  const { id, email: accountEmail, password: hashedPassword } = UNSAFE_userWithPassword;
  return verifyPasswordForUserRecord({ id, email: accountEmail, password: hashedPassword }, password, 'Incorrect email or password');
}

/**
 * Password verification scoped by userId, for step-up re-authentication of an ALREADY authenticated
 * session.
 *
 * getUserAndVerifyPassword() cannot be reused here: it resolves the account by email via findFirst,
 * and User.email carries no unique constraint. For a duplicate-email account that would (a) accept a
 * different user's password as proof of identity for this session, and (b) charge the failed-attempt
 * counter - and therefore the lockout - to that unrelated user, handing anyone sharing an email
 * address a lockout weapon.
 */
export async function verifyPasswordForUserId(userId: string, password: string): Promise<{ error: AuthError | null }> {
  const UNSAFE_user = await prisma.user.findUnique({
    select: { id: true, email: true, password: true },
    where: { id: userId },
  });

  if (!UNSAFE_user?.password) {
    // Same constant-cost dummy compare as the login path so a passwordless account is not
    // distinguishable by response time.
    await verifyPassword(password, DUMMY_PASSWORD_HASH);
    return { error: new InvalidCredentials('Incorrect password') };
  }

  const { id, email, password: hashedPassword } = UNSAFE_user;
  return verifyPasswordForUserRecord({ id, email, password: hashedPassword }, password, 'Incorrect password');
}

/**
 * Called once a new identity row has been committed for an account, so the owner can be told about it.
 * It is driven by the insert itself rather than by the surrounding flow returning: a link that already existed
 * never fires it, and a link that committed still fires it when a later step of the same request fails.
 */
export type OnIdentityLinked = (event: {
  userId: string;
  /** The account's email address, which is where the notice goes (not the address the provider reported) */
  email: string;
  provider: OauthProviderType;
}) => void;

async function addIdentityToUser(userId: string, providerUser: ProviderUser, provider: OauthProviderType, onInserted?: () => void) {
  await prisma.authIdentity.create({
    data: {
      userId,
      type: 'oauth',
      provider,
      providerAccountId: providerUser.id,
      email: providerUser.email,
      name: providerUser.name,
      emailVerified: providerUser.emailVerified,
      username: providerUser.username,
      familyName: providerUser.familyName,
      givenName: providerUser.givenName,
      picture: providerUser.picture,
    },
  });
  try {
    onInserted?.();
  } catch (ex) {
    // The link is committed; a failing notification must not turn it into a failed sign in
    logger.error({ ...getErrorMessageAndStackObj(ex), userId, provider }, '[AUTH][LINK_IDENTITY] onIdentityLinked callback failed');
  }
  return prisma.user
    .findFirstOrThrow({
      select: AuthenticatedUserSelect,
      where: { id: userId },
    })
    .then((user) => AuthenticatedUserSchema.parse(user));
}

/**
 * Remove an OAuth identity and atomically revoke any web sessions / WebExtensionTokens
 * authenticated via that identity. Doing this in one transaction ensures we can't leave
 * an identity detached from the user while attacker-held sessions minted by it survive.
 * The caller's `currentSessionId` is preserved so the user stays signed in on the device
 * performing the unlink. Sessions authenticated by other means (password, other providers,
 * other accounts of the same provider) are preserved. Legacy sessions/tokens minted before
 * provider tracking existed won't match and are left to expire naturally.
 */
export async function removeIdentityFromUser(
  userId: string,
  provider: OauthProviderType,
  providerAccountId: string,
  currentSessionId?: Maybe<string>,
): Promise<void> {
  const revoked = await prisma.$transaction(async (tx) => {
    await lockUserForLoginMethodChange(tx, userId);
    const { hasPasswordSet, identities } = await tx.user.findFirstOrThrow({
      where: { id: userId },
      select: {
        hasPasswordSet: true,
        identities: {
          select: {
            provider: true,
            providerAccountId: true,
          },
        },
      },
    });

    if (identities.length === 1 && !hasPasswordSet) {
      throw new Error('Cannot remove the last identity without a password set');
    }

    await tx.authIdentity.delete({
      where: {
        userId,
        provider_providerAccountId: { provider, providerAccountId },
      },
    });

    const sessionsWhere = {
      userId: { equals: userId },
      AND: [{ sess: { path: ['provider'], equals: provider } }, { sess: { path: ['providerAccountId'], equals: providerAccountId } }],
      ...(currentSessionId ? { NOT: { sid: currentSessionId } } : {}),
    };
    const tokensWhere = { userId, provider, providerAccountId };
    // Read what is about to go so the sockets can be dropped once the transaction has committed
    const [sessions, tokens] = await Promise.all([
      tx.sessions.findMany({ select: { sid: true }, where: sessionsWhere }),
      tx.webExtensionToken.findMany({ select: { deviceId: true }, where: tokensWhere }),
    ]);

    await tx.sessions.deleteMany({ where: sessionsWhere });
    await tx.webExtensionToken.deleteMany({ where: tokensWhere });
    // Remembered devices belong to the user, not to one identity, so all of them go
    await forgetRememberedDevices(tx, userId);

    return { sessionIds: sessions.map(({ sid }) => sid), deviceIds: tokens.map(({ deviceId }) => deviceId) };
  });

  revoked.sessionIds.forEach((sessionId) => notifySessionsRevoked({ type: 'session', sessionId }));
  revoked.deviceIds.forEach((deviceId) => notifySessionsRevoked({ type: 'device', userId, deviceId }));
}

/**
 * Creates a new user, auto-joining them to the team from the login configuration when one is set
 * and a seat is free. A user who holds a pending invitation is not auto-joined: the accept step that
 * follows converts their reservation with the invitation's role and access profile, and a seat check here
 * would count that reservation against them. The invitation lookup, the seat check and the user write
 * all share the team row lock so a concurrent invite cannot take the same seat or be overtaken by a
 * plain auto-join. When no seat is available the user is still created (they can log in) but without
 * a membership, and the denial is audited so an admin can see why.
 *
 * @throws EmailAddressInUseError when a concurrent request created an account with this address first
 */
async function createUserWithDomainAutoJoin(
  { email, loginConfiguration }: { email: string; loginConfiguration: Maybe<LoginConfiguration> },
  createUser: (tx: Prisma.TransactionClient, autoJoin: AutoJoinMembership | null) => Promise<AuthenticatedUser>,
): Promise<AuthenticatedUser> {
  const autoJoinTeamId = loginConfiguration?.autoAddToTeam && loginConfiguration.team?.id ? loginConfiguration.team.id : null;
  if (!autoJoinTeamId) {
    return prisma.$transaction(async (tx) => {
      await lockUnusedEmailAddressOrThrow(tx, email);
      return createUser(tx, null);
    });
  }

  return withTeamLock(autoJoinTeamId, async (tx) => {
    await lockUnusedEmailAddressOrThrow(tx, email);

    // Read the invitation under the lock rather than before it: one created while we waited must still
    // win, otherwise the user is auto-joined as a plain member and the invitation's role and access
    // profile are dropped along with it by the cleanup that follows.
    const pendingInvitation = await tx.teamMemberInvitation.findFirst({
      select: { id: true },
      where: { teamId: autoJoinTeamId, email, expiresAt: { gte: new Date() } },
    });
    if (pendingInvitation) {
      return createUser(tx, null);
    }

    const availability = await checkSeatAvailability(tx, { teamId: autoJoinTeamId, kind: 'ADD', role: TEAM_MEMBER_ROLE_MEMBER });
    if (availability.ok) {
      return createUser(tx, { teamId: autoJoinTeamId, accessProfileId: await findDefaultAccessProfileId(tx, autoJoinTeamId) });
    }

    logger.warn(
      { teamId: autoJoinTeamId, email, code: availability.error.code },
      'New user was not auto-joined to their team because no seat is available',
    );
    auditSeatLimitRejection(availability.error, { attemptedAction: 'AUTO_JOIN', targetEmail: email });
    return createUser(tx, null);
  });
}

interface AutoJoinMembership {
  teamId: string;
  /** The team's default access profile, NULL means full access */
  accessProfileId: string | null;
}

function buildAutoJoinMembership(autoJoin: AutoJoinMembership | null) {
  if (!autoJoin) {
    return undefined;
  }
  return {
    create: {
      teamId: autoJoin.teamId,
      role: TEAM_MEMBER_ROLE_MEMBER,
      status: TEAM_MEMBER_STATUS_ACTIVE,
      accessProfileId: autoJoin.accessProfileId,
    },
  };
}

async function createUserFromProvider(
  providerUser: ProviderUser,
  provider: OauthProviderType,
  loginConfiguration: Maybe<LoginConfiguration>,
) {
  const email = providerUser.email?.toLowerCase();
  const user = await createUserWithDomainAutoJoin({ email, loginConfiguration }, (tx, autoJoin) =>
    tx.user
      .create({
        select: AuthenticatedUserSelect,
        data: {
          email,
          name: providerUser.name,
          emailVerified: providerUser.emailVerified,
          // picture: providerUser.picture,
          lastLoggedIn: new Date(),
          preferences: { create: { skipFrontdoorLogin: false } },
          entitlements: {
            create: { chromeExtension: false, recordSync: false, googleDrive: false, desktop: false, salesforceCanvas: false },
          },
          identities: {
            create: {
              type: 'oauth',
              provider,
              providerAccountId: providerUser.id,
              email,
              name: providerUser.name,
              emailVerified: providerUser.emailVerified,
              username: providerUser.username,
              isPrimary: true,
              familyName: providerUser.familyName,
              givenName: providerUser.givenName,
              picture: providerUser.picture,
            },
          },
          authFactors: {
            create: {
              type: '2fa-email',
              enabled: ENV.JETSTREAM_AUTH_2FA_EMAIL_DEFAULT_VALUE,
            },
          },
          teamMembership: buildAutoJoinMembership(autoJoin),
        },
      })
      .then((user) => AuthenticatedUserSchema.parse(user)),
  );

  // delete any pending invitations if they exist (user was auto-added to team based on config and no invite was needed)
  if (user.teamMembership?.teamId) {
    await prisma.teamMemberInvitation.deleteMany({
      where: {
        teamId: user.teamMembership.teamId,
        email: user.email,
      },
    });
  }

  return user;
}

async function updateIdentityAttributesFromProvider(userId: string, providerUser: ProviderUser, provider: OauthProviderType) {
  try {
    const email = providerUser.email?.toLowerCase();
    const existingProfile = await prisma.authIdentity.findUniqueOrThrow({
      select: {
        isPrimary: true,
        provider: true,
        providerAccountId: true,
        email: true,
        name: true,
        emailVerified: true,
        username: true,
        familyName: true,
        givenName: true,
        picture: true,
      },
      where: {
        userId,
        provider_providerAccountId: { provider, providerAccountId: providerUser.id },
      },
    });

    const skipUpdate =
      existingProfile.email === email &&
      existingProfile.name === providerUser.name &&
      existingProfile.emailVerified === providerUser.emailVerified &&
      existingProfile.username === providerUser.username &&
      existingProfile.familyName === providerUser.familyName &&
      existingProfile.givenName === providerUser.givenName &&
      existingProfile.picture === providerUser.picture;

    if (skipUpdate) {
      return;
    }

    if (existingProfile.isPrimary && existingProfile.name !== providerUser.name) {
      // TODO: what if email changed?
      await prisma.user.update({
        data: {
          name: providerUser.name,
          identities: {
            update: {
              data: {
                provider,
                providerAccountId: providerUser.id,
                email,
                name: providerUser.name,
                emailVerified: providerUser.emailVerified,
                username: providerUser.username,
                familyName: providerUser.familyName,
                givenName: providerUser.givenName,
                picture: providerUser.picture,
              },
              where: {
                provider_providerAccountId: { provider, providerAccountId: providerUser.id },
              },
            },
          },
        },
        where: {
          id: userId,
        },
      });
    } else {
      await prisma.authIdentity.update({
        data: {
          provider,
          providerAccountId: providerUser.id,
          email,
          name: providerUser.name,
          emailVerified: providerUser.emailVerified,
          username: providerUser.username,
          familyName: providerUser.familyName,
          givenName: providerUser.givenName,
          picture: providerUser.picture,
        },
        where: {
          userId,
          provider_providerAccountId: { provider, providerAccountId: providerUser.id },
        },
      });
    }
  } catch (ex) {
    logger.error({ ...getErrorMessageAndStackObj(ex) }, 'Error updating identity attributes from provider');
  }
}

async function createUserFromUserInfo(
  email: string,
  name: string,
  password: string,
  loginConfiguration: Maybe<LoginConfiguration>,
  tosVersion: typeof CURRENT_TOS_VERSION,
) {
  email = email.toLowerCase();

  const passwordHash = await hashPassword(password);
  const user = await createUserWithDomainAutoJoin({ email, loginConfiguration }, async (tx, autoJoin) => {
    // Create initial user
    const user = await tx.user
      .create({
        select: AuthenticatedUserSelect,
        data: {
          email,
          name,
          emailVerified: false,
          password: passwordHash,
          passwordUpdatedAt: new Date(),
          lastLoggedIn: new Date(),
          tosAcceptedVersion: tosVersion,
          tosAcceptedAt: new Date(),
          preferences: { create: { skipFrontdoorLogin: false } },
          entitlements: {
            create: { chromeExtension: false, recordSync: false, googleDrive: false, desktop: false, salesforceCanvas: false },
          },
          authFactors: {
            create: {
              type: '2fa-email',
              enabled: ENV.JETSTREAM_AUTH_2FA_EMAIL_DEFAULT_VALUE,
            },
          },
          teamMembership: buildAutoJoinMembership(autoJoin),
        },
      })
      .then((user) => AuthenticatedUserSchema.parse(user));

    // Add password to history
    await tx.passwordHistory.create({
      data: {
        userId: user.id,
        password: passwordHash,
      },
    });

    return user;
  });

  // delete any pending invitations if they exist (user was auto-added to team based on config and no invite was needed)
  if (user.teamMembership?.teamId) {
    await prisma.teamMemberInvitation.deleteMany({
      where: {
        teamId: user.teamMembership.teamId,
        email: user.email,
      },
    });
  }

  return user;
}

function throwIfInactiveUser(user: AuthenticatedUser | null) {
  if (user?.teamMembership?.status === 'INACTIVE') {
    throw new InactiveUser();
  }
}

/**
 * The sign in methods a team permits, which is the allowed provider list plus SSO when it is configured.
 * SSO is not part of `allowedProviders` but is a way in, so it has to be included or the user is told
 * to use a method their team turned off.
 *
 * Filtering LOGIN_METHODS rather than reading the stored list keeps the order canonical, so the message
 * shown to the user does not change based on how the team's providers happen to be ordered in the database.
 */
function getAllowedLoginMethods(loginConfiguration: LoginConfiguration): LoginMethod[] {
  return LOGIN_METHODS.filter((method) => {
    if (method === 'sso') {
      return loginConfiguration.ssoEnabled && loginConfiguration.ssoProvider !== 'NONE';
    }
    return loginConfiguration.allowedProviders.has(method);
  });
}

/**
 * The message is never shown to the user (the sign in screen builds its own copy from the error type
 * and the attempted/allowed methods), it exists so the login activity audit trail records which
 * provider was rejected and what was allowed.
 */
function throwIfProviderNotAllowed(provider: OauthProviderType | 'credentials', loginConfiguration: Maybe<LoginConfiguration>) {
  if (loginConfiguration && !loginConfiguration.allowedProviders.has(provider)) {
    const allowedMethods = getAllowedLoginMethods(loginConfiguration);
    throw new ProviderNotAllowed(
      `The ${provider} provider is not allowed for this team. Allowed methods: ${allowedMethods.join(', ') || 'none'}`,
      { attemptedMethod: provider, allowedMethods },
    );
  }
}

/**
 * The role SSO bypass is evaluated against - the one the user holds, or for someone accepting an invite,
 * the one they are about to be given. Without the invite role an existing user accepting an invite would
 * always be refused, even when the team lets that role bypass SSO.
 *
 * Pass `null` for the user when they are registering and do not exist yet.
 */
function getRoleForSsoCheck(
  user: Maybe<AuthenticatedUser>,
  teamInviteResponse: Awaited<ReturnType<typeof getTeamInviteConfiguration>>,
): Maybe<string> {
  return user?.teamMembership?.role ?? teamInviteResponse?.role;
}

/**
 * Takes a role instead of a user so it can run before an invitee's user is created or their identity is
 * linked, which means a rejected attempt leaves nothing behind.
 */
function throwIfInvalidSsoConfig({
  provider,
  providerType,
  loginConfiguration,
  userId,
  role,
}: {
  loginConfiguration: Maybe<LoginConfiguration>;
  provider: OauthProviderType | 'credentials';
  providerType: ProviderType;
  /** Omitted when the user is registering */
  userId?: string;
  role: Maybe<string>;
}) {
  if (!loginConfiguration || !isSsoRequiredForRole(loginConfiguration, role)) {
    return;
  }
  // The bypass settings and role are logged together so the reason for the refusal can be read off one entry
  logger.warn(
    {
      userId,
      provider,
      providerType,
      loginConfigurationId: loginConfiguration.id,
      userRole: role,
      ssoBypassEnabled: loginConfiguration.ssoBypassEnabled,
      allowedRoles: loginConfiguration.ssoBypassEnabledRoles,
    },
    'Cannot bypass SSO because the team requires it for the user role',
  );
  throw new SsoRequired(
    `SSO is required for this team, the ${provider} provider cannot be used${role ? ` by the ${role} role` : ''}. Login using SSO.`,
  );
}

async function getTeamInviteConfiguration({ email, teamInvite }: { email: string; teamInvite: Maybe<{ token: string; teamId: string }> }) {
  if (!teamInvite || !email) {
    return null;
  }
  const invite = await prisma.teamMemberInvitation.findFirst({
    select: {
      id: true,
      email: true,
      role: true,
      createdById: true,
      team: {
        select: {
          id: true,
          name: true,
          loginConfig: {
            select: {
              id: true,
              allowedMfaMethods: true,
              allowedProviders: true,
              allowIdentityLinking: true,
              domains: true,
              autoAddToTeam: true,
              ssoProvider: true,
              ssoEnabled: true,
              ssoJitProvisioningEnabled: true,
              // Same trap as getLoginConfiguration - a pending invite keeps this configuration for the
              // rest of sign in, so omitting these would evaluate SSO bypass against the schema defaults
              // (bypass enabled, ADMIN only) instead of what the inviting team configured
              ssoBypassEnabled: true,
              ssoBypassEnabledRoles: true,
              requireMfa: true,
              team: { select: { id: true } },
            },
          },
        },
      },
    },
    // Invitations store the address lowercased, but an OAuth provider can report it in any case
    where: { teamId: teamInvite.teamId, email: email.toLowerCase(), token: teamInvite.token, expiresAt: { gte: new Date() } },
  });
  if (!invite) {
    return null;
  }
  return {
    ...invite,
    loginConfiguration: invite.team.loginConfig ? LoginConfigurationSchema.parse(invite.team.loginConfig) : null,
  };
}

/**
 * Which login configuration governs a user who has been found or created during sign in.
 *
 * A pending invitation's configuration only stands in for someone who has no team of their own (or whose
 * team is the inviting one). A user who already belongs to another team keeps being judged by that team's
 * policy: otherwise an unexpired invitation from a team with laxer rules could be used to sign in past their
 * own team's SSO, MFA or login-provider requirements.
 */
async function resolveLoginConfigurationForUser(
  user: AuthenticatedUser,
  teamInviteResponse: Awaited<ReturnType<typeof getTeamInviteConfiguration>>,
): Promise<LoginConfiguration | null> {
  const ownTeamId = user.teamMembership?.teamId;
  const inviteConfiguration = teamInviteResponse?.loginConfiguration ?? null;
  if (ownTeamId && ownTeamId !== teamInviteResponse?.team.id) {
    return getLoginConfiguration({ teamId: ownTeamId });
  }
  if (inviteConfiguration) {
    return inviteConfiguration;
  }
  return ownTeamId ? getLoginConfiguration({ teamId: ownTeamId }) : null;
}

/**
 * Called when signing in added the user to a team, so the application can apply the team's login policy to the user's
 * other sessions. It is awaited before the new session is created, so the session being signed in is never affected.
 * It must not reject: the membership has already been saved.
 */
export type OnTeamJoined = (event: { userId: string; teamId: string }) => Promise<void>;

export async function handleSignInOrRegistration(
  payload:
    | {
        providerType: ProviderTypeOauth;
        provider: OauthProviderType;
        providerUser: ProviderUser;
        teamInvite: Maybe<{ token: string; teamId: string }>;
        onTeamJoined?: OnTeamJoined;
        /** Fired when this sign in attached the provider identity to an existing account because the emails matched */
        onIdentityLinked?: OnIdentityLinked;
      }
    | {
        providerType: ProviderTypeCredentials;
        action: 'login';
        email: string;
        password: string;
        teamInvite: Maybe<{ token: string; teamId: string }>;
        onTeamJoined?: OnTeamJoined;
      }
    | {
        providerType: ProviderTypeCredentials;
        action: 'register';
        email: string;
        name: string;
        password: string;
        tosVersion: typeof CURRENT_TOS_VERSION;
        teamInvite: Maybe<{ token: string; teamId: string }>;
        onTeamJoined?: OnTeamJoined;
      },
): Promise<{
  user: AuthenticatedUser;
  sessionDetails?: SessionData['sessionDetails'];
  providerType: ProviderTypeOauth | ProviderTypeSso | ProviderTypeCredentials;
  provider: OauthProviderType | SsoProviderType | 'credentials';
  providerAccountId?: string;
  /** Set for a password login. Pass it to saveVerifiedPasswordSessionOrThrow before the session is handed to the user */
  verifiedCredential?: VerifiedCredential;
  isNewUser: boolean;
  teamInviteResponse: Awaited<ReturnType<typeof getTeamInviteConfiguration>>;
  mfaEnrollmentRequired:
    | {
        factor: TwoFactorTypeOtp;
      }
    | false;
  verificationRequired: {
    email: boolean;
    twoFactor: {
      type: TwoFactorType;
      enabled: boolean;
    }[];
  };
}> {
  try {
    // see if user exists, optionally create
    // potentially auto-link identities if email is verified and matches - else return error
    // see if email address needs to be verified and return info if so
    // else see if 2fa is enabled, if so then generate tokens and return info

    let isNewUser = false;
    let user: AuthenticatedUser | null = null;
    let provider: OauthProviderType | 'credentials' = payload.providerType === 'oauth' ? payload.provider : 'credentials';
    const providerAccountId: string | undefined = payload.providerType === 'oauth' ? payload.providerUser.id : undefined;
    let mfaEnrollmentRequired: { factor: TwoFactorTypeOtp } | false = false;
    let verifiedCredential: VerifiedCredential | undefined;

    /**
     * Flow for Oauth - we allow both login and registration in one flow
     *
     * * attempt to find a user by the provider type + provider id
     * * If no match, find user by email address
     *
     */
    const { providerType, teamInvite } = payload;
    // get preliminary team invite configuration if there is a team invite - returns null if there is not a pending invite
    const teamInviteResponse = await getTeamInviteConfiguration({
      email: providerType === 'oauth' ? payload.providerUser.email : payload.email,
      teamInvite,
    });

    // Don't allow login/register if login configuration disallows it
    // this will be checked again in case there is a team without domains configured
    // Only a provisional answer until the user is known: for someone who already belongs to another
    // team it is replaced by that team's configuration (resolveLoginConfigurationForUser), so the
    // provider check runs where the user is created, linked, or - for an existing user - once the
    // configuration has been resolved, never against the inviting team's policy alone.
    let loginConfiguration = teamInviteResponse?.loginConfiguration || null;

    if (providerType === 'oauth') {
      const { providerUser } = payload;
      provider = payload.provider;
      // Check for existing user
      user = await findUserByProviderId(provider, providerUser.id);
      throwIfInactiveUser(user);

      if (!user) {
        // FIXME: JIT provisioning flow if allowed by team login configuration
        /**
         * 1. see if new user can be auto-added to team based on domain
         * 2. ensure provider is allowed, based on team membership or email domain
         * 3. see if users with this email domain can sign up on their own (based on login configuration, domain may not allow users to sign up outside their team)
         */

        const usersWithEmail = await findUsersByEmail(providerUser.email);
        if (usersWithEmail.length > 1) {
          // throw error or return error?
          // tell user to login with existing account and link this identity
          // TODO: we should try to prevent duplicate email addresses to avoid this complexity
          logger.warn(
            { email: providerUser.email, providerId: providerUser.id, existingUserId: usersWithEmail[0]?.id },
            'Cannot auto-link account because there are multiple users with the same email address',
          );
          throw new LoginWithExistingIdentity();
        }
        if (usersWithEmail.length === 1) {
          const [existingUser] = usersWithEmail;
          if (!existingUser.emailVerified || !providerUser.emailVerified) {
            // return error - cannot link since email addresses are not verified
            logger.warn(
              { email: providerUser.email, providerId: providerUser.id, existingUserId: existingUser?.id },
              'Cannot auto-link account because email addresses are not verified',
            );
            throw new LoginWithExistingIdentity();
          }
          // A deactivated team member keeps their user account and can still control the email on it, so
          // without this check they could sign in by auto-linking a brand-new provider identity to the
          // account - the one sign-in path that skipped the inactive guard (advisory GHSA-5q9v-g62p-w5qw).
          // Mirrors the throwIfInactiveUser calls on the already-linked OAuth and credentials login paths.
          // This runs after the verified-email check so an unverified provider email gets the same
          // LoginWithExistingIdentity response for every existing account and never reveals membership status.
          throwIfInactiveUser(existingUser);

          // Get correct loginConfiguration based on the target user if user is part of team
          if (existingUser.teamMembership) {
            loginConfiguration = await getLoginConfiguration({ teamId: existingUser.teamMembership.teamId });
          }

          if (loginConfiguration && !loginConfiguration.allowIdentityLinking) {
            logger.warn(
              { email: providerUser.email, providerId: providerUser.id, existingUserId: existingUser?.id },
              'Cannot auto-link account because login configuration disallows it',
            );
            throw new IdentityLinkingNotAllowed();
          }

          throwIfInvalidSsoConfig({
            provider,
            providerType,
            loginConfiguration,
            userId: existingUser.id,
            role: getRoleForSsoCheck(existingUser, teamInviteResponse),
          });

          throwIfProviderNotAllowed(provider, loginConfiguration);

          // TODO: should we allow auto-linking accounts, or reject and make user login and link?
          user = await addIdentityToUser(existingUser.id, providerUser, provider, () =>
            payload.onIdentityLinked?.({ userId: existingUser.id, email: existingUser.email, provider: payload.provider }),
          );
        }
      } else {
        loginConfiguration = await resolveLoginConfigurationForUser(user, teamInviteResponse);
        throwIfInvalidSsoConfig({
          provider,
          providerType,
          loginConfiguration,
          userId: user.id,
          role: getRoleForSsoCheck(user, teamInviteResponse),
        });
        // Update provider information
        await updateIdentityAttributesFromProvider(user.id, providerUser, provider);
      }
      if (!user) {
        // FIXME: jit provisioning flow here maybe?
        /**
         * Create user with identity
         */
        if (!providerUser.emailVerified) {
          throw new ProviderEmailNotVerified();
        }
        throwIfProviderNotAllowed(provider, loginConfiguration);
        throwIfInvalidSsoConfig({ provider, providerType, loginConfiguration, role: getRoleForSsoCheck(null, teamInviteResponse) });
        const domainSso = await discoverSsoByEmail(providerUser.email);
        if (domainSso && domainSso.teamId !== teamInviteResponse?.team.id) {
          throwIfInvalidSsoConfig({ provider, providerType, loginConfiguration: domainSso.loginConfig, role: null });
        }
        user = await createUserFromProvider(providerUser, provider, loginConfiguration).catch((error) => {
          // Signing in again finds the account and links the provider if that is allowed
          throw error instanceof EmailAddressInUseError ? new LoginWithExistingIdentity() : error;
        });
        isNewUser = true;
      }
    } else if (providerType === 'credentials') {
      const { action, password } = payload;
      const email = payload.email.toLowerCase();

      if (!password) {
        throw new InvalidCredentials('Missing Password');
      }

      if (action === 'login') {
        const userOrError = await getUserAndVerifyPassword(email, password);
        if (userOrError.error) {
          throw userOrError.error;
        } else if (!userOrError.user) {
          throw new InvalidCredentials('User not found');
        }
        user = userOrError.user;
        verifiedCredential = userOrError.verifiedCredential;
        throwIfInactiveUser(user);
        loginConfiguration = await resolveLoginConfigurationForUser(user, teamInviteResponse);
        throwIfInvalidSsoConfig({
          provider,
          providerType,
          loginConfiguration,
          userId: user.id,
          role: getRoleForSsoCheck(user, teamInviteResponse),
        });
      } else if (action === 'register') {
        throwIfProviderNotAllowed(provider, loginConfiguration);
        // Checked before the already-in-use branch below, which deliberately hides whether an
        // account exists. Rejecting only unregistered blocked-domain addresses would turn that
        // branch into an enumeration oracle; rejecting every blocked domain reveals nothing the
        // caller did not already supply.
        //
        // Applied to credentials registration (and email change) but NOT to the OAuth/SSO paths,
        // where the address comes from a verified identity provider rather than being freely
        // chosen, and a block would be an unfixable dead end for the user.
        if (await isEmailDomainBlocked(email)) {
          logger.warn({ email }, '[AUTH][REGISTER] Rejected registration from a blocked email domain');
          throw new EmailDomainNotAllowed(AUTH_ERROR_MESSAGES.EmailDomainNotAllowed);
        }

        // Both SSO checks below also run before the already-in-use branch, for the same reason: every
        // address gets the same answer, so they reveal nothing about which of them have an account.
        //
        // A pending invite is judged by the inviting team's login configuration, against the role it grants.
        throwIfInvalidSsoConfig({ provider, providerType, loginConfiguration, role: getRoleForSsoCheck(null, teamInviteResponse) });

        // A team that verified this domain and turned on SSO expects its people to come in through
        // their identity provider, so a password account created outside the team is refused. An invite
        // from that same team was judged above; an invite from any other team is no exemption, or that
        // team could hand out password accounts on this team's domain. A same-team invitee who then
        // cannot take a seat (see acceptInviteAndAddUserToTeam) is still created, outside the team,
        // until they accept from the invitation page.
        const domainSso = await discoverSsoByEmail(email);
        if (domainSso && domainSso.teamId !== teamInviteResponse?.team.id) {
          throwIfInvalidSsoConfig({ provider, providerType, loginConfiguration: domainSso.loginConfig, role: null });
        }

        const usersWithEmail = await findUsersByEmail(email);

        // FIXME: jit provisioning flow if allowed by team login configuration
        /**
         * 1. see if new user can be auto-added to team based on domain
         * 2. ensure provider is allowed, based on team membership or email domain
         * 3. see if users with this email domain can sign up on their own (based on login configuration, domain may not allow users to sign up outside their team)
         */

        if (usersWithEmail.length === 0) {
          user = await createUserFromUserInfo(payload.email, payload.name, password, loginConfiguration, payload.tosVersion).catch(
            (error) => {
              if (error instanceof EmailAddressInUseError) {
                return null;
              }
              throw error;
            },
          );
        }

        // Email already in use - go to verification flow with placeholder user, user will never be able to complete the process.
        // The callback emails the address owner that they already have an account in place of a code.
        if (!user) {
          logger.warn(
            { email },
            'Cannot register new user, email already in use - sending to verification flow before revealing the conflict',
          );
          return {
            user: { ...PLACEHOLDER_USER, email },
            sessionDetails: { isTemporary: true },
            isNewUser: false,
            providerType,
            provider,
            mfaEnrollmentRequired: false,
            teamInviteResponse: null,
            verificationRequired: {
              email: true,
              twoFactor: [],
            },
          };
        }
        isNewUser = true;
      } else {
        throw new InvalidAction(action);
      }
    } else {
      throw new InvalidProvider(providerType);
    }

    if (!user) {
      throw new InvalidCredentials('User not initialized');
    }

    loginConfiguration = await resolveLoginConfigurationForUser(user, teamInviteResponse);

    /**
     * Check if login is allowed for the provider
     * If user is part of a team without domains configured, we need to re-check the login configuration
     * as we would not have enough information previously to determine if the provider was allowed
     */
    throwIfProviderNotAllowed(provider, loginConfiguration);

    if (loginConfiguration?.requireMfa) {
      // if email is allowed, then we don't need to force enrollment - but we will force email verification
      if (!loginConfiguration.allowedMfaMethods.has('2fa-email')) {
        const isEnrolledInRequiredFactor = user.authFactors.find(({ enabled, type }) => enabled && type == '2fa-otp');
        if (!isEnrolledInRequiredFactor) {
          mfaEnrollmentRequired = {
            factor: '2fa-otp',
          };
        }
      }
    }

    await setLastLoginDate(user.id);

    // Drop enabled factors whose method the team no longer allows, the same way getSsoMfaRequirements
    // does. A factor enabled before the admin narrowed allowedMfaMethods must not keep satisfying MFA.
    const allowedMfaMethods = loginConfiguration?.allowedMfaMethods;
    const twoFactor = user.authFactors
      .filter(({ enabled, type }) => {
        if (!enabled) {
          return false;
        }
        if (allowedMfaMethods && (type === '2fa-otp' || type === '2fa-email')) {
          return allowedMfaMethods.has(type);
        }
        return true;
      })
      .sort((a, b) => {
        const priority = {
          '2fa-otp': 1,
          '2fa-email': 2,
          email: 3,
        } as Record<string, number>;
        return (priority[a.type] || 4) - (priority[b.type] || 4);
      });

    // If mfa is required, ensure it is included in verification. This includes a user who still has to enroll an
    // authenticator: they confirm an emailed code first, and mfaEnrollmentRequired keeps the session pending after it,
    // so the code never stands in for a method the team requires.
    // SSO logins differ on purpose (getSsoMfaRequirements): the identity provider already verified the user.
    if (loginConfiguration?.requireMfa && !twoFactor.length) {
      twoFactor.push({ enabled: true, type: '2fa-email' });
    }

    /**
     * TODO: ideally this code would live in team.db.ts but the code needs to move around
     * since that is in API application and this is in another library
     */
    if (teamInviteResponse?.team && !user.teamMembership) {
      user = (await acceptInviteAndAddUserToTeam(user.id, teamInviteResponse, provider, payload.onTeamJoined)) || user;
    } else if (teamInviteResponse?.team) {
      // Membership is unique per user, so the invitation cannot be taken; it is left for the invitation page to explain
      logger.info(
        { userId: user.id, teamId: user.teamMembership?.teamId, invitedTeamId: teamInviteResponse.team.id },
        'Ignoring pending team invitation during sign in because the user already belongs to a team',
      );
    }

    return {
      user,
      isNewUser,
      providerType,
      provider,
      providerAccountId,
      verifiedCredential,
      mfaEnrollmentRequired,
      teamInviteResponse,
      verificationRequired: {
        email: !user.emailVerified,
        twoFactor,
      },
    };
  } catch (ex) {
    // ensureAuthError logs any other error, without the query arguments that Prisma includes in its messages
    if (ex instanceof AuthError) {
      logger.error({ ...getErrorMessageAndStackObj(ex) }, 'Error handling sign in or registration');
    }
    throw ensureAuthError(ex, new InvalidCredentials('Unexpected error'));
  }
}

/**
 * Accepts a pending invitation as part of login/registration. Returns null when the user could not
 * be added — including when the team has no free seat, in which case login proceeds without the
 * team, the invitation is left untouched, and the user can retry from the invitation page once a
 * seat is available.
 */
async function acceptInviteAndAddUserToTeam(
  userId: string,
  teamInviteResponse: NonNullable<Awaited<ReturnType<typeof getTeamInviteConfiguration>>>,
  provider: OauthProviderType | 'credentials',
  onTeamJoined?: OnTeamJoined,
) {
  const teamId = teamInviteResponse.team.id;
  try {
    await withTeamLock(teamId, (tx) =>
      addMemberFromInvitation(tx, {
        teamId,
        userId,
        invitation: teamInviteResponse,
        assertAcceptable: async (lockedTx, { role }) => {
          if (await isSsoRequiredForInvitedRole(lockedTx, { teamId, role, sessionProvider: provider })) {
            throw new SsoRequired('Team invitation requires SSO for the current role');
          }
        },
      }),
    );
    await onTeamJoined?.({ userId, teamId });
    return await prisma.user
      .findFirstOrThrow({
        select: AuthenticatedUserSelect,
        where: { id: userId },
      })
      .then((user) => AuthenticatedUserSchema.parse(user));
  } catch (ex) {
    if (ex instanceof SsoRequired) {
      logger.warn({ userId, teamId, inviteId: teamInviteResponse.id, provider }, 'Leaving team invitation pending because SSO is required');
      return null;
    }
    if (ex instanceof SeatLimitError) {
      logger.warn(
        { userId, teamId, inviteId: teamInviteResponse.id, code: ex.code },
        'User could not accept team invitation during login because no seat is available',
      );
      auditSeatLimitRejection(ex, {
        attemptedAction: 'ACCEPT_INVITATION_ON_LOGIN',
        userId,
        resourceId: userId,
        targetEmail: teamInviteResponse.email,
        targetUserId: userId,
        role: teamInviteResponse.role,
      });
      return null;
    }
    logger.error(
      {
        userId,
        teamId,
        inviteId: teamInviteResponse.id,
        ...getErrorMessageAndStackObj(ex),
      },
      'Error adding user to team from invite',
    );
  }
  return null;
}

export async function acceptTos(userId: string, version: typeof CURRENT_TOS_VERSION): Promise<void> {
  await prisma.user.update({
    data: { tosAcceptedVersion: version, tosAcceptedAt: new Date() },
    where: { id: userId },
  });
}

export async function setLastLoginDate(userId: string) {
  await prisma.user.update({
    select: { id: true },
    data: { lastLoggedIn: new Date() },
    where: { id: userId },
  });
}

/**
 * This is called when a logged in user authenticates a new identity from the user profile page
 */
export async function linkIdentityToUser({
  userId,
  provider,
  providerUser,
  onIdentityLinked,
}: {
  userId: string;
  provider: OauthProviderType;
  providerUser: ProviderUser;
  /** Fired only when a new identity row was inserted - not when the identity was already linked to this user */
  onIdentityLinked?: OnIdentityLinked;
}) {
  try {
    // Check for existing user
    const existingUser = await prisma.user
      .findFirstOrThrow({ select: AuthenticatedUserSelect, where: { id: userId } })
      .then((user) => AuthenticatedUserSchema.parse(user));
    // An account whose address was never verified may belong to someone else (registration takes any
    // email); an identity linked now would survive the real owner's later verification and password reset
    if (!existingUser.emailVerified) {
      throw new InvalidAction('Cannot link an identity until the email address is verified');
    }
    const existingProviderUser = await findUserByProviderId(provider, providerUser.id);
    if (existingProviderUser && existingProviderUser.id !== userId) {
      // FIXME: This error is never presented to the user, it silently fails
      // TODO: is this the correct error message? some other user already has this identity linked
      logger.warn(
        { newUserId: userId, existingUserId: existingProviderUser.id },
        'Cannot link account, Provider identity already linked to another user',
      );
      throw new LoginWithExistingIdentity('Provider identity already linked to another user');
    } else if (existingProviderUser) {
      // identity is already linked to this user - NO_OP
      return existingUser;
    }
    return await addIdentityToUser(userId, providerUser, provider, () =>
      onIdentityLinked?.({ userId, email: existingUser.email, provider }),
    );
  } catch (ex) {
    throw ensureAuthError(ex, new InvalidCredentials());
  }
}

/**
 * SSO-related database functions
 */

/**
 * Discover SSO configuration by email domain
 * Returns team and SSO configuration if email domain matches a team's configured domains
 */
export async function discoverSsoByDomain(domain: string): Promise<{
  teamId: string;
  teamName: string;
  loginConfig: LoginConfiguration;
} | null> {
  if (!domain) {
    return null;
  }

  // Find login configuration with matching domain and SSO enabled
  const loginConfig = await prisma.loginConfiguration.findFirst({
    where: {
      domains: {
        has: domain,
      },
      ssoEnabled: true,
      ssoProvider: {
        not: 'NONE',
      },
    },
    include: {
      team: {
        select: {
          id: true,
          name: true,
        },
      },
    },
  });

  if (!loginConfig) {
    return null;
  }

  return {
    teamId: loginConfig.team.id,
    teamName: loginConfig.team.name,
    loginConfig: LoginConfigurationSchema.parse(loginConfig),
  };
}

/**
 * The SSO-enabled team whose verified domains include this address' domain, if any. A password account
 * on that domain can only come from that team, so registration and email change both refuse it otherwise.
 */
export function discoverSsoByEmail(email: string) {
  return discoverSsoByDomain(email.slice(email.lastIndexOf('@') + 1).toLowerCase());
}

/**
 * Get team's login configuration with SSO details
 */
export async function getTeamLoginConfigWithSso(teamId: string) {
  const team = await prisma.team.findUnique({
    where: { id: teamId },
    select: {
      loginConfig: {
        select: {
          ssoEnabled: true,
          ssoProvider: true,
          samlConfiguration: true,
          oidcConfiguration: true,
        },
      },
    },
  });

  return team;
}

/**
 * Password Security Functions
 */

async function cancelEmailChangesForPasswordUpdate(tx: Prisma.TransactionClient, userId: string, now: Date, isReset: boolean) {
  // Cancel any pending email-change requests so a link requested before the password change or reset
  // cannot be confirmed afterwards.
  await tx.emailChangeRequest.updateMany({
    where: { userId, status: 'PENDING' satisfies EmailChangeStatus },
    data: {
      status: 'CANCELLED' satisfies EmailChangeStatus,
      resolvedAt: now,
      resolvedVia: (isReset ? 'PASSWORD_RESET' : 'PASSWORD_CHANGE') satisfies EmailChangeResolvedVia,
    },
  });
}

/**
 * The writes every password change shares: history check, the new password, history upkeep and session revocation.
 * The caller owns the transaction, holds the user row lock, has checked its own precondition, and calls
 * notifyIfSessionsRevoked once the transaction has settled.
 */
async function applyPasswordChange(
  tx: Prisma.TransactionClient,
  {
    userId,
    password,
    hashedPassword,
    isReset,
    exceptSessionId,
  }: { userId: string; password: string; hashedPassword: string; isReset: boolean; exceptSessionId?: string },
) {
  if (await isPasswordInHistory(userId, password, tx)) {
    throw new PasswordReused('You cannot reuse a recent password. Please choose a different password.');
  }

  const now = new Date();
  // Update user password
  await tx.user.update({
    data: {
      password: hashedPassword,
      passwordUpdatedAt: now,
      ...(isReset ? { passwordResetAt: now } : {}),
      forcePasswordReset: false,
      passwordResetReason: null,
      failedLoginAttempts: 0,
      lockedUntil: null,
    },
    where: { id: userId },
  });

  await cancelEmailChangesForPasswordUpdate(tx, userId, now, isReset);

  // Add new password to history
  await tx.passwordHistory.create({
    data: {
      userId,
      password: hashedPassword,
    },
  });

  // Get all password history records for this user
  const allPasswords = await tx.passwordHistory.findMany({
    select: { id: true },
    where: { userId },
    orderBy: { createdAt: 'desc' },
  });

  // Delete old passwords beyond the limit
  if (allPasswords.length > PASSWORD_HISTORY_COUNT) {
    const idsToDelete = allPasswords.slice(PASSWORD_HISTORY_COUNT).map(({ id }) => id);
    await tx.passwordHistory.deleteMany({
      where: { id: { in: idsToDelete } },
    });
  }

  await revokeAllUserSessions(userId, exceptSessionId, tx);
}

/**
 * Checks if a password has been used recently (in password history)
 */
export async function isPasswordInHistory(userId: string, password: string, tx?: Prisma.TransactionClient): Promise<boolean> {
  const recentPasswords = await (tx || prisma).passwordHistory.findMany({
    select: { password: true },
    where: { userId },
    orderBy: { createdAt: 'desc' },
    take: PASSWORD_HISTORY_COUNT,
  });

  for (const record of recentPasswords) {
    const matches = await verifyPassword(password, record.password);
    if (matches) {
      return true;
    }
  }

  return false;
}

/**
 * Checks if a user account is currently locked due to failed login attempts
 */
export async function isAccountLocked(userId: string): Promise<{ isLocked: boolean; lockedUntil?: Date }> {
  const user = await prisma.user.findUnique({
    select: { lockedUntil: true, failedLoginAttempts: true },
    where: { id: userId },
  });

  if (!user) {
    return { isLocked: false };
  }

  if (user.lockedUntil && user.lockedUntil > new Date()) {
    return { isLocked: true, lockedUntil: user.lockedUntil };
  }

  // Note: we do not reset the lockout count if the expiration has passed but the user is locked out,
  // which means that the user will get exactly one attempt after the lockout period expires since they are already over the limit.
  // This is probably acceptable, but could be re-evaluated in the future.
  return { isLocked: false };
}

/**
 * Increments failed login attempts and locks account if threshold is reached
 */
export async function recordFailedLoginAttempt(userId: string): Promise<{ isLocked: boolean; attemptsRemaining: number }> {
  // One statement on purpose. The row lock serializes concurrent wrong guesses, so each sees a distinct post-increment
  // count, and the attempt that reaches the threshold sets the lock in the same write. With a separate "set the lock"
  // update, a successful login or password reset could clear the counters between the two writes (leaving a locked
  // account with zero failed attempts), and a failure of the second write left the count at the threshold with no lock.
  // Timestamps are bound from the app clock: the columns are `timestamp` without a zone holding UTC, and NOW() would
  // be written in the database session's time zone.
  const now = new Date();
  const lockedUntilIfThresholdReached = addMinutes(now, ACCOUNT_LOCKOUT_DURATION_MINUTES);
  const [updatedUser] = await prisma.$queryRaw<Array<{ failedLoginAttempts: number }>>`
    UPDATE "User"
    SET
      "failedLoginAttempts" = "failedLoginAttempts" + 1,
      "lockedUntil" = CASE
        WHEN "failedLoginAttempts" + 1 >= ${MAX_FAILED_LOGIN_ATTEMPTS} THEN ${lockedUntilIfThresholdReached}
        ELSE "lockedUntil"
      END,
      "updatedAt" = ${now}
    WHERE "id" = ${userId}::uuid
    RETURNING "failedLoginAttempts"
  `;

  if (!updatedUser) {
    throw new InvalidCredentials('User not found');
  }

  const { failedLoginAttempts } = updatedUser;
  return {
    isLocked: failedLoginAttempts >= MAX_FAILED_LOGIN_ATTEMPTS,
    attemptsRemaining: Math.max(0, MAX_FAILED_LOGIN_ATTEMPTS - failedLoginAttempts),
  };
}

/**
 * Clears the failed-attempt counters for a successful password check, but only while the account is not locked.
 * The lock test and the reset are one statement, so a lock set by a concurrent failed attempt is never wiped by a
 * success that was already in flight.
 *
 * @returns false when the account is currently locked (or no longer exists) and nothing was reset
 */
export async function resetFailedLoginAttemptsUnlessLocked(userId: string): Promise<boolean> {
  const { count } = await prisma.user.updateMany({
    data: { failedLoginAttempts: 0, lockedUntil: null },
    where: { id: userId, OR: [{ lockedUntil: null }, { lockedUntil: { lte: new Date() } }] },
  });
  return count === 1;
}

/**
 * Checks if a user is required to reset their password
 */
export async function isPasswordResetRequired(userId: string): Promise<{ required: boolean; reason?: string }> {
  const user = await prisma.user.findUnique({
    select: { forcePasswordReset: true, passwordResetReason: true },
    where: { id: userId },
  });

  if (!user) {
    return { required: false };
  }

  if (user.forcePasswordReset) {
    return {
      required: true,
      reason: user.passwordResetReason || 'Password reset required by administrator',
    };
  }

  return { required: false };
}

/**
 * Sets the force password reset flag for a user
 */
export async function setForcePasswordReset(userId: string, reason?: string): Promise<void> {
  await prisma.user.update({
    data: {
      forcePasswordReset: true,
      passwordResetReason: reason,
    },
    where: { id: userId },
  });
}

/**
 * Clears the force password reset flag after user has reset their password
 */
export async function clearForcePasswordReset(userId: string): Promise<void> {
  await prisma.user.update({
    data: {
      forcePasswordReset: false,
      passwordResetReason: null,
    },
    where: { id: userId },
  });
}
