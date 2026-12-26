import { prisma } from '@jetstream/api-config';
import { ClientInfo } from '@jetstream/auth/server';
import { OauthProviderType, SsoProviderType, TokenSource, TokenSourceBrowserExtensions, TokenSourceDesktop } from '@jetstream/auth/types';
import { compactList, requireRow, upsertOnUniqueIndex } from '@jetstream/prisma';
import { addDays } from 'date-fns';
import { encryptJwtToken, hashToken } from '../services/jwt-token-encryption.service';

export type TokenTypeAuthToken = 'AUTH_TOKEN';
export type TokenType = TokenTypeAuthToken;

export const TOKEN_TYPE_AUTH: TokenTypeAuthToken = 'AUTH_TOKEN';

export const TOKEN_SOURCE_BROWSER_EXTENSION: TokenSourceBrowserExtensions = 'BROWSER_EXTENSION';
export const TOKEN_SOURCE_DESKTOP: TokenSourceDesktop = 'DESKTOP';

/** The login-policy fields `isSessionAllowedByLoginConfig` evaluates */
const TEAM_LOGIN_POLICY_FIELDS = [
  'allowedProviders',
  'requireMfa',
  'ssoRequireMfa',
  'allowedMfaMethods',
  'ssoEnabled',
  'ssoProvider',
  'ssoBypassEnabled',
  'ssoBypassEnabledRoles',
] as const;

const selectToken = () =>
  prisma.orm.public.WebExtensionToken.select(
    'id',
    'userId',
    'provider',
    'emailMfaVerified',
    'type',
    'source',
    'token',
    'tokenHash',
    'deviceId',
    'ipAddress',
    'userAgent',
    'platform',
    'osVersion',
    'arch',
    'runtimeVersion',
    'appVersion',
    'expiresAt',
    'createdAt',
    'updatedAt',
  ).include('user', (user) =>
    user
      .select('id')
      .include('authFactors', (authFactors) => authFactors.select('type', 'enabled'))
      .include('entitlements', (entitlements) => entitlements.select('chromeExtension', 'googleDrive', 'recordSync', 'desktop'))
      .include('teamMembership', (teamMembership) =>
        teamMembership
          .select('status', 'role')
          .include('accessProfile', (accessProfile) => accessProfile.select('policy'))
          .include('team', (team) =>
            team
              .select('status')
              .include('entitlements', (entitlements) => entitlements.select('chromeExtension', 'googleDrive', 'recordSync', 'desktop'))
              .include('loginConfig', (loginConfig) => loginConfig.select(...TEAM_LOGIN_POLICY_FIELDS)),
          ),
      ),
  );

type TokenRow = NonNullable<Awaited<ReturnType<ReturnType<typeof selectToken>['first']>>>;
type TeamRow = NonNullable<NonNullable<NonNullable<TokenRow['user']>['teamMembership']>['team']>;

/** List columns are typed as nullable, the login-policy check takes plain arrays */
function toLoginPolicyTeam<Team extends Pick<TeamRow, 'loginConfig'>>(team: Team) {
  const { loginConfig } = team;
  return {
    ...team,
    loginConfig: loginConfig && {
      ...loginConfig,
      allowedProviders: compactList(loginConfig.allowedProviders),
      allowedMfaMethods: compactList(loginConfig.allowedMfaMethods),
      ssoBypassEnabledRoles: compactList(loginConfig.ssoBypassEnabledRoles),
    },
  };
}

/** `user` and `team` are required foreign keys, which included relations are not typed to reflect */
function toTokenRecord({ user, ...token }: TokenRow) {
  const { teamMembership, ...userFields } = requireRow(user);
  return {
    ...token,
    user: {
      ...userFields,
      teamMembership: teamMembership && { ...teamMembership, team: toLoginPolicyTeam(requireRow(teamMembership.team)) },
    },
  };
}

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
  const tokenRecord = await selectToken()
    .where({ type, userId, deviceId })
    .where((webExtensionToken) => webExtensionToken.expiresAt.gt(expiresAt))
    .first();
  return tokenRecord && toTokenRecord(tokenRecord);
};

export const findByAccessTokenAndDeviceId = async ({ token, deviceId, type }: { token: string; deviceId: string; type: TokenType }) => {
  const tokenRecord = await selectToken()
    .where({ type, deviceId, tokenHash: hashToken(token) })
    .where((webExtensionToken) => webExtensionToken.expiresAt.gt(new Date()))
    .first();
  return tokenRecord && toTokenRecord(tokenRecord);
};

/**
 * The same user and team fields a token lookup carries for the login-policy check, so a browser session
 * can be held to the policy before it is exchanged for a token.
 */
export const findTeamLoginPolicyForUser = async (userId: string) => {
  const { teamMembership, ...user } = await prisma.orm.public.User.where({ id: userId })
    .select('id')
    .include('authFactors', (authFactors) => authFactors.select('type', 'enabled'))
    .include('teamMembership', (teamMembership) =>
      teamMembership
        .select('role')
        .include('team', (team) =>
          team.select('status').include('loginConfig', (loginConfig) => loginConfig.select(...TEAM_LOGIN_POLICY_FIELDS)),
        ),
    )
    .firstOrThrow();
  return {
    ...user,
    teamMembership: teamMembership && { ...teamMembership, team: toLoginPolicyTeam(requireRow(teamMembership.team)) },
  };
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

  const tokenRecord = await upsertOnUniqueIndex({
    insert: () =>
      selectToken().createAll([{ userId, ...payload, token, tokenHash }], {
        onConflict: 'skip',
        conflictOn: ['type', 'userId', 'deviceId'],
      }),
    update: () =>
      selectToken()
        .where({ type: payload.type, userId, deviceId: payload.deviceId })
        .updateFirst({
          userId,
          ...payload,
          token,
          tokenHash,
          // Coerce undefined to null so a re-login with a different auth method doesn't leave stale values
          provider: payload.provider ?? null,
          providerAccountId: payload.providerAccountId ?? null,
        }),
  });
  return toTokenRecord(tokenRecord);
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

  // A single UPDATE carrying the old hash, so only one of two concurrent rotations can match
  const count = await prisma.orm.public.WebExtensionToken.where({
    type: payload.type,
    userId,
    deviceId: payload.deviceId,
    tokenHash: oldTokenHash,
  }).updateAndCount({
    token,
    tokenHash,
    source: payload.source,
    ipAddress: payload.ipAddress,
    userAgent: payload.userAgent,
    expiresAt: payload.expiresAt,
    ...clientInfoData,
  });

  return count > 0;
};

export const deleteByUserIdAndDeviceId = async ({ userId, deviceId, type }: { userId: string; deviceId: string; type: TokenType }) => {
  await prisma.orm.public.WebExtensionToken.where({ type, userId, deviceId }).deleteAndCount();
};
