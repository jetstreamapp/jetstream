import { prisma } from '@jetstream/api-config';
import { ClientInfo } from '@jetstream/auth/server';
import { OauthProviderType, SsoProviderType, TokenSource, TokenSourceBrowserExtensions, TokenSourceDesktop } from '@jetstream/auth/types';
import { Prisma } from '@jetstream/prisma';
import { addDays } from 'date-fns';
import { encryptJwtToken, hashToken } from '../services/jwt-token-encryption.service';

export type TokenTypeAuthToken = 'AUTH_TOKEN';
export type TokenType = TokenTypeAuthToken;

export const TOKEN_TYPE_AUTH: TokenTypeAuthToken = 'AUTH_TOKEN';

export const TOKEN_SOURCE_BROWSER_EXTENSION: TokenSourceBrowserExtensions = 'BROWSER_EXTENSION';
export const TOKEN_SOURCE_DESKTOP: TokenSourceDesktop = 'DESKTOP';

/** The login-policy fields `isSessionAllowedByLoginConfig` evaluates */
const TEAM_LOGIN_POLICY_SELECT = {
  allowedProviders: true,
  requireMfa: true,
  ssoRequireMfa: true,
  allowedMfaMethods: true,
  ssoEnabled: true,
  ssoProvider: true,
  ssoBypassEnabled: true,
  ssoBypassEnabledRoles: true,
} satisfies Prisma.LoginConfigurationSelect;

const SELECT = {
  id: true,
  userId: true,
  provider: true,
  emailMfaVerified: true,
  user: {
    select: {
      authFactors: { select: { type: true, enabled: true } },
      entitlements: { select: { chromeExtension: true, googleDrive: true, recordSync: true, desktop: true } },
      teamMembership: {
        select: {
          status: true,
          role: true,
          accessProfile: { select: { policy: true } },
          team: {
            select: {
              status: true,
              entitlements: { select: { chromeExtension: true, googleDrive: true, recordSync: true, desktop: true } },
              loginConfig: { select: TEAM_LOGIN_POLICY_SELECT },
            },
          },
        },
      },
    },
  },
  type: true,
  source: true,
  token: true,
  tokenHash: true,
  deviceId: true,
  ipAddress: true,
  userAgent: true,
  platform: true,
  osVersion: true,
  arch: true,
  runtimeVersion: true,
  appVersion: true,
  expiresAt: true,
  createdAt: true,
  updatedAt: true,
} satisfies Prisma.WebExtensionTokenSelect;

export const findByUserIdAndDeviceId = async ({
  userId,
  deviceId,
  type,
  expiresAtBufferDays = 0,
}: {
  userId: string;
  deviceId: string;
  type: TokenType;
  /**
   * Optional buffer in days to check for token expiration.
   * e.g. only return token if it is valid for at least this many days.
   * This is useful to avoid returning tokens that are about to expire and instead auto-refresh them.
   * Defaults to 0, meaning it will only return tokens that are not expired.
   */
  expiresAtBufferDays?: number;
}) => {
  const expiresAt = addDays(new Date(), expiresAtBufferDays);
  return await prisma.webExtensionToken.findUnique({
    where: {
      type_userId_deviceId: { type, userId, deviceId },
      expiresAt: { gt: expiresAt },
    },
    select: SELECT,
  });
};

export const findByAccessTokenAndDeviceId = async ({ token, deviceId, type }: { token: string; deviceId: string; type: TokenType }) => {
  return await prisma.webExtensionToken.findUnique({
    where: {
      type_tokenHash_deviceId: { type, deviceId, tokenHash: hashToken(token) },
      expiresAt: { gt: new Date() },
    },
    select: SELECT,
  });
};

/**
 * The same user and team fields a token lookup carries for the login-policy check, so a browser session
 * can be held to the policy before it is exchanged for a token.
 */
export const findTeamLoginPolicyForUser = async (userId: string) => {
  return prisma.user.findUniqueOrThrow({
    where: { id: userId },
    select: {
      authFactors: { select: { type: true, enabled: true } },
      teamMembership: {
        select: {
          role: true,
          team: { select: { status: true, loginConfig: { select: TEAM_LOGIN_POLICY_SELECT } } },
        },
      },
    },
  });
};

export const create = async (
  userId: string,
  payload: {
    type: TokenType;
    source: TokenSource;
    token: string;
    deviceId: string;
    ipAddress: string;
    userAgent: string;
    expiresAt: Date;
    emailMfaVerified: boolean;
    provider?: OauthProviderType | SsoProviderType | 'credentials';
    providerAccountId?: string;
  },
) => {
  // Encrypt the token before storing and create hash for lookup
  const token = encryptJwtToken(payload.token);
  const tokenHash = hashToken(payload.token);

  return await prisma.webExtensionToken.upsert({
    select: SELECT,
    create: { userId, ...payload, token, tokenHash },
    update: {
      userId,
      ...payload,
      token,
      tokenHash,
      // Coerce undefined to null so a re-login with a different auth method doesn't leave stale values
      provider: payload.provider ?? null,
      providerAccountId: payload.providerAccountId ?? null,
    },
    where: {
      type_userId_deviceId: { type: payload.type, userId, deviceId: payload.deviceId },
    },
  });
};

/**
 * Conditionally replace a token only if the current tokenHash matches oldTokenHash.
 * Prevents a race where two concurrent rotation requests both replace the same token,
 * leaving one client with an invalid token.
 * Returns true if the token was replaced, false if it was already rotated by another request.
 */
export const replaceTokenIfCurrent = async (
  userId: string,
  oldTokenHash: string,
  payload: {
    type: TokenType;
    source: TokenSource;
    token: string;
    deviceId: string;
    ipAddress: string;
    userAgent: string;
    expiresAt: Date;
  } & ClientInfo,
): Promise<boolean> => {
  const token = encryptJwtToken(payload.token);
  const tokenHash = hashToken(payload.token);

  // typed out to force a compile error when new values are added so that they remain explicit
  const clientInfoData: Record<keyof ClientInfo, string | undefined> = {
    platform: payload.platform,
    osVersion: payload.osVersion,
    arch: payload.arch,
    runtimeVersion: payload.runtimeVersion,
    appVersion: payload.appVersion,
  };

  const result = await prisma.webExtensionToken.updateMany({
    where: {
      type: payload.type,
      userId,
      deviceId: payload.deviceId,
      tokenHash: oldTokenHash,
    },
    data: {
      token,
      tokenHash,
      source: payload.source,
      ipAddress: payload.ipAddress,
      userAgent: payload.userAgent,
      expiresAt: payload.expiresAt,
      ...clientInfoData,
    },
  });

  return result.count > 0;
};

export const deleteByUserIdAndDeviceId = async ({ userId, deviceId, type }: { userId: string; deviceId: string; type: TokenType }) => {
  await prisma.webExtensionToken.deleteMany({
    where: { type, userId, deviceId },
  });
};
