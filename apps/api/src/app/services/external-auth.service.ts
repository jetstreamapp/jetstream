import { enrichRequestContext, ENV, getLogger } from '@jetstream/api-config';
import { ClientInfo, convertUserProfileToSession_External, InvalidAccessToken, onSessionsRevoked } from '@jetstream/auth/server';
import { TokenSource, UserProfileSession } from '@jetstream/auth/types';
import { HTTP } from '@jetstream/shared/constants';
import { getErrorMessageAndStackObj, hasAllowedMfaFactor, isSessionAllowedByLoginConfig } from '@jetstream/shared/utils';
import { AccessProfileSurfaceKey, isAccessProfileSurfaceAllowed, Maybe, UserProfileUi } from '@jetstream/types';
import { randomUUID } from 'crypto';
import { fromUnixTime } from 'date-fns';
import * as express from 'express';
import jwt from 'fast-jwt';
import isString from 'lodash/isString';
import { LRUCache } from 'lru-cache';
import * as webExtDb from '../db/web-extension.db';
import { decryptJwtToken, hashToken } from '../services/jwt-token-encryption.service';
import { AuthenticationError, ServiceUnavailableError } from '../utils/error-handler';

// Short TTL so a token revoked/rotated in the DB stops being served from a stale in-process cache
// quickly across ALL workers/instances (each process has its own LRU; invalidateCacheEntry only
// clears the local one). Without a TTL, a revoked token kept being authorized from cache until the
// JWT itself expired (up to 90 days). 60s bounds the post-revocation window to near-real-time.
const EXTERNAL_AUTH_CACHE_TTL_MS = 1000 * 60;
const cache = new LRUCache<string, JwtDecodedPayload>({ max: 500, ttl: EXTERNAL_AUTH_CACHE_TTL_MS });

export const AUDIENCE_WEB_EXT = 'https://getjetstream.app/web-extension';
export const AUDIENCE_DESKTOP = 'https://getjetstream.app/desktop-app';
const ISSUER = 'https://getjetstream.app';

export const TOKEN_AUTO_REFRESH_DAYS = 2;
const TOKEN_EXPIRATION = 60 * 60 * 24 * 90 * 1000; // 90 days
export const TOKEN_EXPIRATION_SHORT = 60 * 60 * 24 * 7 * 1000; // 7 days

const SECONDS_PER_DAY = 60 * 60 * 24;

export type Audience = typeof AUDIENCE_WEB_EXT | typeof AUDIENCE_DESKTOP;

const ALL_AUDIENCES: Audience[] = [AUDIENCE_WEB_EXT, AUDIENCE_DESKTOP];

/**
 * The cache is shared by the browser-extension and desktop middlewares, so the audience is part of the key: a token
 * verified for one audience must never be served from cache to a route enforcing the other one, since that would
 * skip the audience, entitlement and access-profile checks that verifyToken performs per audience.
 */
function getCacheKey(audience: Audience, accessToken: string, deviceId: string): string {
  return `${audience}|${accessToken}-${deviceId}`;
}

function getSurfaceForAudience(audience: Audience): AccessProfileSurfaceKey {
  return audience === AUDIENCE_DESKTOP ? 'desktop' : 'browser-extension';
}

/** Whether a member's access profile lets them sign in to the application a token is issued for */
export function isSurfaceAllowedForAudience(accessProfile: { policy: unknown } | null | undefined, audience: Audience): boolean {
  return isAccessProfileSurfaceAllowed(accessProfile, getSurfaceForAudience(audience));
}

/**
 * Returns true when the access token expires within `withinDays` days (or is already expired).
 *
 * Verify endpoints use this to rotate tokens only as they approach expiry rather than on every
 * verify. Rotating eagerly churns the shared token across a user's devices (e.g. browser
 * storage.sync), which can lose the rotation race and prematurely invalidate the session. The
 * auth middleware still fully validates the token (DB + entitlements) on every verify, so
 * skipping rotation does not weaken verification.
 */
export function isTokenWithinRefreshWindow(accessToken: string, withinDays = TOKEN_AUTO_REFRESH_DAYS): boolean {
  const { exp } = decodeToken(accessToken);
  const secondsUntilExpiration = exp - Date.now() / 1000;
  return secondsUntilExpiration <= withinDays * SECONDS_PER_DAY;
}

export interface JwtDecodedPayload {
  userProfile: UserProfileUi;
  aud: typeof AUDIENCE_WEB_EXT | typeof AUDIENCE_DESKTOP;
  iss: typeof ISSUER;
  sub: string;
  iat: number;
  exp: number;
}

function prepareJwtFns(userId: string, durationMs: number, audience: string) {
  const jwtSigner = jwt.createSigner({
    key: async () => ENV.JETSTREAM_AUTH_WEB_EXT_JWT_SECRET,
    algorithm: 'HS256',
    expiresIn: durationMs,
    aud: audience,
    iss: ISSUER,
    sub: userId,
  });
  const jwtVerifier = jwt.createVerifier({
    key: async () => ENV.JETSTREAM_AUTH_WEB_EXT_JWT_SECRET,
    algorithms: ['HS256'],
    allowedAud: audience,
    allowedIss: ISSUER,
    allowedSub: userId,
  });
  return {
    jwtSigner,
    jwtVerifier,
  };
}

async function generateJwt({ payload, durationMs }: { payload: UserProfileUi; durationMs: number }, audience: Audience) {
  const { jwtSigner } = prepareJwtFns(payload.id, durationMs, audience);
  const token = await jwtSigner({ userProfile: payload, jti: randomUUID() });
  return token;
}

export async function issueAccessToken(payload: UserProfileUi, audience: Audience, durationMs?: number) {
  return await generateJwt({ payload, durationMs: durationMs ?? TOKEN_EXPIRATION }, audience);
}

/** Evicts the token for every audience, so a rotated or revoked token cannot linger in the cache under either one */
export function invalidateCacheEntry(accessToken: string, deviceId: string): void {
  ALL_AUDIENCES.forEach((audience) => cache.delete(getCacheKey(audience, accessToken, deviceId)));
}

/** Evicts every cached token for a revoked device without needing the plaintext JWT */
export function invalidateCacheForDevice(deviceId: string, userId: string): void {
  const suffix = `-${deviceId}`;
  for (const [key, value] of cache.entries()) {
    if (key.endsWith(suffix) && value.sub === userId) {
      cache.delete(key);
    }
  }
}

/** Evicts every cached token for a user whose sessions were revoked */
export function invalidateCacheForUser(userId: string): void {
  for (const [key, value] of cache.entries()) {
    if (value.sub === userId) {
      cache.delete(key);
    }
  }
}

onSessionsRevoked((event) => {
  if (event.type === 'device') {
    invalidateCacheForDevice(event.deviceId, event.userId);
  } else if (event.type === 'user') {
    invalidateCacheForUser(event.userId);
  }
});

/**
 * Issue a new short-lived JWT, replace the old token in the DB, and invalidate the LRU cache.
 * Used by both desktop and web extension controllers during /auth/verify when the client
 * sends the X-Supports-Token-Rotation header.
 *
 * Uses a conditional update (checking the old tokenHash) to prevent a race where two
 * concurrent requests both rotate the same token. When the conditional update misses
 * (another request already rotated), the current token is fetched from the DB and
 * returned so every racer ends up with the same valid token — preventing stale-token
 * write-backs from clients that share storage (e.g. browser storage.sync).
 *
 * The race-loss return relies on getUserAndDeviceIdForExternalAuth bypassing the LRU
 * cache when the X-Supports-Token-Rotation header is present, which guarantees the
 * caller's oldAccessToken was the current DB token at the start of this request. Without
 * that guarantee a stale cached token from a different API instance could be exchanged
 * for the current one. The bypass is gated by a per-route opt-in passed to
 * getExternalAuthMiddleware so only verify routes honor the header.
 *
 * On a race-loss lookup, the current DB row's source is also validated against the
 * expected source for this audience. If a concurrent flow replaced the row with a
 * different-source token (e.g. desktop vs browser-extension sharing a deviceId), the
 * race-loser is treated as race-loss-none rather than handed a wrong-audience token.
 */
export type RotateTokenResult =
  | { token: string; outcome: 'rotated' }
  | { token: string; outcome: 'race-loss-current' }
  | { token: undefined; outcome: 'race-loss-none' };

export interface DeviceEnvironmentChange {
  previousPlatform: string;
  currentPlatform: string;
  previousArch: Maybe<string>;
  currentArch: Maybe<string>;
}

/**
 * A deviceId is minted once per install and lives in the same local file as the token, so the
 * machine a device reports should never change. A platform flip on an existing deviceId means that
 * file was copied to another machine - the token-clone case a plaintext-on-disk token cannot be
 * prevented from allowing, and which is otherwise invisible to us.
 *
 * `arch` is carried as context but is never a signal on its own: moving between the Intel and
 * Apple Silicon builds on the same machine legitimately changes it, as does dropping Rosetta.
 * Comparing the reported platform rather than the user-agent string is what makes this usable -
 * the user-agent changes on every browser and app update, the platform only when the machine does.
 */
export function findDeviceEnvironmentChange(
  previous: { platform?: Maybe<string>; arch?: Maybe<string> },
  current: ClientInfo,
): DeviceEnvironmentChange | null {
  if (!previous.platform || !current.platform || previous.platform === current.platform) {
    return null;
  }
  return {
    previousPlatform: previous.platform,
    currentPlatform: current.platform,
    previousArch: previous.arch,
    currentArch: current.arch,
  };
}

/**
 * Called by the desktop verify handler immediately before `rotateToken`, which overwrites the stored
 * environment with whatever the client reports now.
 *
 * Reported, never enforced: refusing the request would lock out a user whose only offense is an
 * unusual environment, and a copied token is already valid by the time it reaches here. Detection
 * failures are swallowed for the same reason - this must never be able to fail an auth request.
 */
export async function logDeviceEnvironmentChange({
  userId,
  deviceId,
  source,
  clientInfo,
}: {
  userId: string;
  deviceId: string;
  source: TokenSource;
  clientInfo: ClientInfo;
}): Promise<void> {
  // Only a client that reports a platform can produce this signal, so nothing is read for one that
  // does not (a desktop build that predates these headers)
  if (!clientInfo.platform) {
    return;
  }
  try {
    const existingRecord = await webExtDb.findByUserIdAndDeviceId({ userId, deviceId, type: webExtDb.TOKEN_TYPE_AUTH });
    const change = existingRecord && findDeviceEnvironmentChange(existingRecord, clientInfo);
    if (change) {
      getLogger().warn(
        { userId, deviceId, source, ...change },
        '[DEVICE ENV CHANGED] Device reported a different platform than the one on record',
      );
    }
  } catch (ex) {
    getLogger().error({ userId, deviceId, ...getErrorMessageAndStackObj(ex) }, 'Error checking for a device environment change');
  }
}

export async function rotateToken({
  userProfile,
  audience,
  source,
  deviceId,
  oldAccessToken,
  ipAddress,
  userAgent,
  clientInfo,
  durationMs,
}: {
  userProfile: UserProfileUi;
  audience: Audience;
  source: TokenSource;
  deviceId: string;
  oldAccessToken: string;
  ipAddress: string;
  userAgent: string;
  /** Host environment reported by the client; refreshes the device inventory on every rotation */
  clientInfo?: ClientInfo;
  durationMs?: number;
}): Promise<RotateTokenResult> {
  const newAccessToken = await issueAccessToken(userProfile, audience, durationMs ?? TOKEN_EXPIRATION_SHORT);
  const oldTokenHash = hashToken(oldAccessToken);
  const wasReplaced = await webExtDb.replaceTokenIfCurrent(userProfile.id, oldTokenHash, {
    type: webExtDb.TOKEN_TYPE_AUTH,
    source,
    token: newAccessToken,
    deviceId,
    ipAddress,
    userAgent,
    ...clientInfo,
    expiresAt: fromUnixTime(decodeToken(newAccessToken).exp),
  });
  // Always invalidate the old token from cache — whether we won or lost the race,
  // the old token hash is no longer current in the DB and should not be served from cache.
  invalidateCacheEntry(oldAccessToken, deviceId);
  if (!wasReplaced) {
    // Another concurrent request already rotated this token. Return the current DB token
    // so the loser ends up with the winner's token rather than holding a now-invalid one.
    // The caller already authorized as (userId, deviceId), so this does not widen access.
    const currentTokenRecord = await webExtDb.findByUserIdAndDeviceId({
      userId: userProfile.id,
      deviceId,
      type: webExtDb.TOKEN_TYPE_AUTH,
    });
    if (currentTokenRecord && currentTokenRecord.source === source) {
      getLogger().warn({ userId: userProfile.id, deviceId, audience }, 'rotateToken: race lost — returning current DB token to caller');
      return { token: decryptJwtToken(currentTokenRecord.token), outcome: 'race-loss-current' };
    }
    if (currentTokenRecord) {
      getLogger().warn(
        { userId: userProfile.id, deviceId, audience, expectedSource: source, foundSource: currentTokenRecord.source },
        'rotateToken: race lost and current DB token has mismatched source — treating as race-loss-none',
      );
    } else {
      getLogger().warn({ userId: userProfile.id, deviceId, audience }, 'rotateToken: race lost and no current token found');
    }
    return { token: undefined, outcome: 'race-loss-none' };
  }
  return { token: newAccessToken, outcome: 'rotated' };
}

export function decodeToken(token: string): JwtDecodedPayload {
  const decoder = jwt.createDecoder();
  return decoder(token) as JwtDecodedPayload;
}

/**
 * Mirrors `/api/me`, which drops the membership of an inactive team, so the token check and the client
 * agree on whether a profile applies.
 */
function getActiveTeamAccessProfile<T>(teamMembership?: { accessProfile: T | null; team: { status: string } } | null): T | null {
  return teamMembership?.team.status === 'ACTIVE' ? teamMembership.accessProfile : null;
}

type TeamLoginPolicyUser = Awaited<ReturnType<typeof webExtDb.findTeamLoginPolicyForUser>>;

function isAllowedByTeamLoginConfig(user: TeamLoginPolicyUser, session: { provider: unknown; emailMfaVerified: Maybe<boolean> }): boolean {
  const teamMembership = user.teamMembership;
  if (teamMembership?.team?.status !== 'ACTIVE' || !teamMembership.team.loginConfig) {
    return true;
  }

  const loginConfig = teamMembership.team.loginConfig;
  return isSessionAllowedByLoginConfig(loginConfig, {
    role: teamMembership.role,
    provider: session.provider,
    emailMfaVerified: session.emailMfaVerified === true,
    hasAllowedFactor: hasAllowedMfaFactor(loginConfig, user.authFactors),
  });
}

/**
 * A desktop or extension token inherits `provider` and `emailMfaVerified` from the browser session that
 * issued it, and `verifyToken` holds the token to the team's login policy. A session that fails the
 * same check (for example one issued before `emailMfaVerified` was recorded) would mint a token that is
 * rejected on first use, and since sign-in reuses the session the user could never get a working token.
 */
export async function isBrowserSessionAllowedForExternalToken({
  userId,
  provider,
  emailMfaVerified,
}: {
  userId: string;
  provider: unknown;
  emailMfaVerified: Maybe<boolean>;
}): Promise<boolean> {
  const user = await webExtDb.findTeamLoginPolicyForUser(userId);
  return isAllowedByTeamLoginConfig(user, { provider, emailMfaVerified });
}

/**
 * Ends a signed-in browser session that cannot mint a usable desktop or extension token, so the user
 * signs in again and the new session records how it was authenticated. Returns true when it was ended.
 */
export async function endBrowserSessionIfDisallowedByTeamLoginPolicy(req: Pick<express.Request, 'session'>): Promise<boolean> {
  const userId = req.session.user?.id;
  if (!userId) {
    return false;
  }
  const isAllowed = await isBrowserSessionAllowedForExternalToken({
    userId,
    provider: req.session.provider,
    emailMfaVerified: req.session.emailMfaVerified,
  });
  if (isAllowed) {
    return false;
  }
  getLogger().warn({ userId }, 'Browser session does not meet the team login policy for an external token; ending session');
  await new Promise<void>((resolve) => {
    req.session.destroy((error) => {
      if (error) {
        getLogger().error({ userId, ...getErrorMessageAndStackObj(error) }, 'Error destroying browser session');
      }
      resolve();
    });
  });
  return true;
}

export async function verifyToken(
  { token, deviceId }: { token: string; deviceId: string },
  audience: Audience,
): Promise<JwtDecodedPayload> {
  const decoder = jwt.createDecoder();
  const decodedPayload = decoder(token) as JwtDecodedPayload;

  const userAccessToken = await webExtDb.findByAccessTokenAndDeviceId({ deviceId, token, type: webExtDb.TOKEN_TYPE_AUTH });
  const isActiveTeam = userAccessToken?.user?.teamMembership?.team?.status === 'ACTIVE';
  const entitlements =
    (isActiveTeam ? userAccessToken?.user?.teamMembership?.team?.entitlements : null) || userAccessToken?.user?.entitlements;
  if (!userAccessToken) {
    throw new InvalidAccessToken('Access token is invalid for device');
  } else if (userAccessToken.user.teamMembership && userAccessToken.user.teamMembership.status !== 'ACTIVE') {
    throw new InvalidAccessToken('User is not active');
  } else if (decodedPayload?.userProfile?.id !== userAccessToken.userId) {
    throw new InvalidAccessToken('Access token is invalid for user');
  } else if (audience === AUDIENCE_WEB_EXT && !entitlements?.chromeExtension) {
    throw new InvalidAccessToken('Browser extension is not enabled');
  } else if (audience === AUDIENCE_DESKTOP && !entitlements?.desktop) {
    throw new InvalidAccessToken('Desktop application is not enabled');
  } else if (!isSurfaceAllowedForAudience(getActiveTeamAccessProfile(userAccessToken.user.teamMembership), audience)) {
    throw new InvalidAccessToken('Team access profile does not allow this application');
  } else if (!isAllowedByTeamLoginConfig(userAccessToken.user, userAccessToken)) {
    throw new InvalidAccessToken('Team login policy does not allow this session');
  }

  const { jwtVerifier } = prepareJwtFns(userAccessToken.userId, TOKEN_EXPIRATION, audience);
  return (await jwtVerifier(token)) as JwtDecodedPayload;
}

export interface ExternalAuthMiddlewareOptions {
  /**
   * When true, the middleware honors the X-Supports-Token-Rotation client header and
   * bypasses the LRU cache for that request. Should only be set for routes that actually
   * perform token rotation (i.e. /auth/verify) so other routes cannot disable the cache
   * by setting the header.
   */
  supportsTokenRotation?: boolean;
}

export async function getUserAndDeviceIdForExternalAuth(
  audience: Audience,
  req: express.Request<unknown, unknown, unknown, unknown>,
  res: express.Response,
  options?: ExternalAuthMiddlewareOptions,
) {
  const deviceId = getDeviceId(req, res);
  try {
    const accessToken = getAccessToken(req);
    // Rotation-supporting clients send this header on /auth/verify. Bypass the LRU for those
    // requests so the token is always validated against the current DB record — required so
    // rotateToken's race-loss return cannot exchange a stale cached token for the current one
    // when cache invalidations have not propagated across API instances. Gated by the
    // per-route supportsTokenRotation option so non-verify routes cannot opt into the bypass.
    const skipCache = options?.supportsTokenRotation === true && req.get(HTTP.HEADERS.X_SUPPORTS_TOKEN_ROTATION) === '1';

    let user: UserProfileSession | null = null;
    if (accessToken && deviceId) {
      const cacheKey = getCacheKey(audience, accessToken, deviceId);
      const userFromCache = skipCache ? undefined : cache.get(cacheKey);
      // The audience is already part of the key; comparing it again on a hit guards against any future keying change
      // re-opening cross-audience reuse. A mismatch falls through to full verification, which rejects the token.
      if (!userFromCache || userFromCache.aud !== audience || userFromCache.exp < Date.now() / 1000) {
        try {
          const decodedJwtToken = await verifyToken({ token: accessToken, deviceId }, audience);
          user = convertUserProfileToSession_External(decodedJwtToken.userProfile);
          // Don't populate the cache for rotation requests — rotateToken will invalidate it
          // immediately after this call, so the write+delete is wasted work and churns the LRU.
          if (!skipCache) {
            cache.set(cacheKey, decodedJwtToken);
          }
        } catch (ex) {
          // If a skipCache request fails server-side validation, evict any stale cache entry
          // for this token so a subsequent non-rotation request on this instance cannot
          // authorize against the now-invalid token via the LRU.
          if (skipCache) {
            cache.delete(cacheKey);
          }
          throw ex;
        }
      } else {
        user = convertUserProfileToSession_External(userFromCache.userProfile);
      }
    }
    return { user, deviceId };
  } catch (ex) {
    // Anything other than a rejected token (e.g. the database being unreachable) must not look like "no user": the
    // middleware would answer 401 and the desktop app and browser extension treat a 401 as final and sign the user out
    if (!isTokenRejection(ex)) {
      throw ex;
    }
    getLogger().warn({ audience, deviceId, ...getErrorMessageAndStackObj(ex) }, '[EXTERNAL-AUTH][AUTH ERROR] Error decoding token');
    return { user: null, deviceId };
  }
}

/** The token itself was refused: unknown or expired for the device, an inactive user, a missing entitlement or a bad JWT */
function isTokenRejection(ex: unknown): boolean {
  if (ex instanceof InvalidAccessToken) {
    return true;
  }
  // fast-jwt does not type its TokenError as an export, but every one of its error codes carries this prefix
  return ex instanceof Error && 'code' in ex && isString(ex.code) && ex.code.startsWith('FAST_JWT_');
}

// Node caps all request headers at 16 KB combined, so no token sent the standard way can be longer than this
const MAX_ACCESS_TOKEN_LENGTH = 16 * 1024;

/**
 * Reads the bearer token. Current clients always send the Authorization header; the body fallback exists only for
 * older endpoints. The body is parsed JSON, so the value can be an object, an array or megabytes long, and it reaches
 * the cache key, a hash and a database lookup before anything authenticates the caller. Anything that is not a
 * reasonably sized string is treated as no token, so the request is simply rejected as unauthenticated.
 */
function getAccessToken(req: express.Request<unknown, unknown, unknown, unknown>): string | undefined {
  const accessToken = req.get('Authorization')?.split(' ')[1] || (req.body as Maybe<{ accessToken?: unknown }>)?.accessToken;
  return isString(accessToken) && accessToken.length > 0 && accessToken.length <= MAX_ACCESS_TOKEN_LENGTH ? accessToken : undefined;
}

/**
 * Resolves the caller's deviceId from the request.
 *
 * Up-to-date clients always send it as the `X-EXT-DEVICE-ID` (desktop) or
 * `X-WEB-EXTENSION-DEVICE-ID` (browser extension) header. The body and query-string fallbacks
 * exist ONLY for older clients that predate the header convention — do not rely on them in new
 * code, and never add a new client that sends the deviceId in the URL.
 */
export function getDeviceId(req: express.Request<unknown, unknown, unknown, unknown>, res: express.Response) {
  try {
    const deviceId =
      res.locals.deviceId ||
      req.get(HTTP.HEADERS.X_EXT_DEVICE_ID) ||
      req.get(HTTP.HEADERS.X_WEB_EXTENSION_DEVICE_ID) ||
      // Legacy fallbacks (older clients only) — the header is the standard for current clients.
      (req.body as Maybe<{ deviceId?: unknown }>)?.deviceId ||
      (req.query as Maybe<{ deviceId?: unknown }>)?.deviceId;
    return isValidDeviceId(deviceId) ? deviceId : undefined;
  } catch {
    return null;
  }
}

/**
 * This runs before authentication on every desktop and extension route, and the value ends up in log bindings, cache
 * keys and database lookups. Anything that is not a short plain string (an object or array from a JSON body, a
 * multi-megabyte string) is treated as no device id, so the request is simply rejected as unauthenticated.
 */
const DEVICE_ID_PATTERN = /^[\w.:-]{1,128}$/;
function isValidDeviceId(deviceId: unknown): deviceId is string {
  return typeof deviceId === 'string' && DEVICE_ID_PATTERN.test(deviceId);
}

export function addDeviceIdToLocals(req: express.Request, res: express.Response, next: express.NextFunction) {
  const deviceId = getDeviceId(req, res);
  res.locals.deviceId = deviceId;
  // Bind the deviceId to the request-scoped logger so every log line on desktop/extension routes
  // carries it — including session-cookie routes (e.g. /desktop-app/auth/session) that never pass
  // through getExternalAuthMiddleware. No-op when the deviceId is absent or outside a request scope.
  enrichRequestContext({ deviceId });
  next();
}

export function getExternalAuthMiddleware(audience: Audience, options?: ExternalAuthMiddlewareOptions) {
  return async (req: express.Request, res: express.Response, next: express.NextFunction) => {
    try {
      const { deviceId, user } = await getUserAndDeviceIdForExternalAuth(audience, req, res, options);
      if (!user) {
        throw new AuthenticationError('Unauthorized', { skipLogout: true });
      }
      req.externalAuth = {
        deviceId,
        user,
      };
      res.locals.deviceId = deviceId;
      enrichRequestContext({ userId: user.id, deviceId });
      next();
    } catch (ex) {
      // Not an authentication failure, so answer with a server error the clients will retry. A generic error rather
      // than `ex` itself, which the error handler would answer as a 400 with the database's message if it is a Prisma error.
      if (!(ex instanceof AuthenticationError)) {
        getLogger().error(
          { audience, deviceId: getDeviceId(req, res), ...getErrorMessageAndStackObj(ex) },
          '[EXTERNAL AUTH ERROR] Unable to verify token',
        );
        next(new ServiceUnavailableError('Unable to verify your session, please try again later'));
        return;
      }
      getLogger().warn(
        { audience, deviceId: getDeviceId(req, res), ...getErrorMessageAndStackObj(ex) },
        '[EXTERNAL AUTH ERROR] Error decoding token',
      );
      next(new AuthenticationError('Unauthorized', { skipLogout: true }));
    }
  };
}
