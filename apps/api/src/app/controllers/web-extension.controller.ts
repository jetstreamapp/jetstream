import { ENV, getLogger } from '@jetstream/api-config';
import {
  createUserActivityFromReq,
  getApiAddressFromReq,
  getClientInfoFromReq,
  getCookieConfig,
  InvalidSession,
  MissingEntitlement,
  notifySessionsRevoked,
  SurfaceNotAllowed,
} from '@jetstream/auth/server';
import { HTTP } from '@jetstream/shared/constants';
import { getErrorMessageAndStackObj } from '@jetstream/shared/utils';
import { UserProfileUiSchema } from '@jetstream/types';
import { fromUnixTime } from 'date-fns';
import { z } from 'zod';
import { routeDefinition as dataSyncController, handlePullV2, handleSyncV2 } from '../controllers/data-sync.controller';
import * as userSyncDbService from '../db/data-sync.db';
import * as userDbService from '../db/user.db';
import { checkUserEntitlement } from '../db/user.db';
import * as webExtDb from '../db/web-extension.db';
import { emitRecordSyncEventsToOtherClients, SyncEvent } from '../services/data-sync-broadcast.service';
import * as externalAuthService from '../services/external-auth.service';
import { decryptJwtToken } from '../services/jwt-token-encryption.service';
import { assertHistorySyncAllowed } from '../utils/access-profile.utils';
import { getPendingSessionRedirectPath } from '../utils/pending-session.utils';
import { redirect, sendJson } from '../utils/response.handlers';
import { createRoute, RouteValidator } from '../utils/route.utils';

export const routeDefinition = {
  initAuthMiddleware: {
    controllerFn: () => initAuthMiddleware,
    responseType: z.any(),
    validators: {
      hasSourceOrg: false,
    } satisfies RouteValidator,
  },
  logout: {
    controllerFn: () => logout,
    responseType: z.object({ success: z.boolean(), error: z.string().nullish() }),
    validators: {
      /**
       * @deprecated, prefer headers for passing deviceId and accessToken
       * For backwards compatibility, auth checks attempt to pull from body if headers are not present
       */
      body: z
        .object({
          deviceId: z.string().optional(),
          accessToken: z.string().optional(),
        })
        .optional(),
      hasSourceOrg: false,
    } satisfies RouteValidator,
  },
  initSession: {
    controllerFn: () => initSession,
    responseType: z.object({ accessToken: z.string() }),
    validators: {
      hasSourceOrg: false,
    } satisfies RouteValidator,
  },
  verifyToken: {
    controllerFn: () => verifyToken,
    responseType: z.discriminatedUnion('success', [
      z.object({
        success: z.literal(true),
        userProfile: UserProfileUiSchema,
        accessToken: z.string().optional(),
      }),
      z.object({
        success: z.literal(false),
        error: z.string().nullish(),
      }),
    ]),
    validators: {
      /**
       * @deprecated, prefer headers for passing deviceId and accessToken
       * For backwards compatibility, auth checks attempt to pull from body if headers are not present
       */
      body: z
        .object({
          deviceId: z.string().optional(),
          accessToken: z.string().optional(),
        })
        .optional(),
      hasSourceOrg: false,
    } satisfies RouteValidator,
  },
  dataSyncPull: {
    controllerFn: () => dataSyncPull,
    responseType: z.any(),
    validators: {
      ...dataSyncController.pull.validators,
    } satisfies RouteValidator,
  },
  dataSyncPush: {
    controllerFn: () => dataSyncPush,
    responseType: z.any(),
    validators: {
      ...dataSyncController.push.validators,
    } satisfies RouteValidator,
  },
  dataSyncPullV2: {
    controllerFn: () => dataSyncPullV2,
    responseType: z.any(),
    validators: {
      ...dataSyncController.pullV2.validators,
    } satisfies RouteValidator,
  },
  dataSyncSyncV2: {
    controllerFn: () => dataSyncSyncV2,
    responseType: z.any(),
    validators: {
      ...dataSyncController.syncV2.validators,
    } satisfies RouteValidator,
  },
};

/**
 * Render static page for web extension to initialize session
 * Page calls back to API to initialize session so that we do not generate tokens in source code
 */
const initAuthMiddleware = createRoute(routeDefinition.initAuthMiddleware.validators, async ({ setCookie }, req, res, next) => {
  const { redirectUrl: redirectUrlCookie } = getCookieConfig(ENV.USE_SECURE_COOKIES);
  const webExtensionAuthUrl = `${ENV.JETSTREAM_SERVER_URL}/web-extension/auth`;

  // redirect to login flow if user is not signed in
  if (!req.session.user) {
    setCookie(redirectUrlCookie.name, webExtensionAuthUrl, redirectUrlCookie.options);
    redirect(res, '/auth/login/');
    return;
  }

  // First factor passed but the session still has an unmet requirement (2FA verification, MFA
  // enrollment, or ToS acceptance). Route the browser to the correct step instead of serving the
  // token-issuing page, and preserve the return URL so the user lands back here once the requirement
  // is satisfied. Without this a half-authenticated session could reach the token endpoint and
  // bypass the second factor.
  const pendingRedirectPath = getPendingSessionRedirectPath(req.session);
  if (pendingRedirectPath) {
    setCookie(redirectUrlCookie.name, webExtensionAuthUrl, redirectUrlCookie.options);
    redirect(res, pendingRedirectPath);
    return;
  }

  if (await externalAuthService.endBrowserSessionIfDisallowedByTeamLoginPolicy(req)) {
    setCookie(redirectUrlCookie.name, webExtensionAuthUrl, redirectUrlCookie.options);
    redirect(res, '/auth/login/');
    return;
  }

  next();
});

/**
 * This issues access tokens or returns existing access tokens
 * This route is called after the user is already authenticated through normal means
 */
const initSession = createRoute(routeDefinition.initSession.validators, async ({ user }, req, res, next) => {
  const { deviceId } = res.locals;

  if (!req.session.user || !deviceId) {
    next(new InvalidSession());
    return;
  }

  // Reject half-authenticated sessions: the first factor passed but 2FA verification, MFA
  // enrollment, or ToS acceptance is still outstanding. Without this gate a session in a pending
  // state could be exchanged for a full-access browser-extension token, bypassing the second
  // factor. Guards both the token-reuse and token-issue branches below.
  if (getPendingSessionRedirectPath(req.session)) {
    next(new InvalidSession());
    return;
  }

  if (await externalAuthService.endBrowserSessionIfDisallowedByTeamLoginPolicy(req)) {
    next(new InvalidSession());
    return;
  }

  if (!(await checkUserEntitlement({ userId: user.id, entitlement: 'chromeExtension' }))) {
    next(new MissingEntitlement());
    return;
  }

  const userProfile = await userDbService.findIdByUserIdUserFacing({ userId: user.id, omitSubscriptions: true });

  if (!externalAuthService.isSurfaceAllowedForAudience(userProfile.teamMembership?.accessProfile, externalAuthService.AUDIENCE_WEB_EXT)) {
    next(new SurfaceNotAllowed());
    return;
  }

  const existingTokenRecord = await webExtDb.findByUserIdAndDeviceId({
    userId: user.id,
    deviceId,
    type: webExtDb.TOKEN_TYPE_AUTH,
    expiresAtBufferDays: externalAuthService.TOKEN_AUTO_REFRESH_DAYS,
  });

  if (existingTokenRecord) {
    // Only reuse the stored token if it still decrypts and verifies. A signing-secret rotation (or any change
    // that invalidates an old signature) can leave a non-expired token in the DB whose signature
    // no longer validates — /auth/verify would then reject it immediately, leaving the user stuck
    // in a login loop. When the stored token no longer verifies, fall through and issue a fresh one
    // (the issue path upserts, replacing the stale row) so login self-heals.
    const decryptedToken = await Promise.resolve()
      .then(async () => {
        const token = decryptJwtToken(existingTokenRecord.token);
        await externalAuthService.verifyToken({ token, deviceId }, externalAuthService.AUDIENCE_WEB_EXT);
        return token;
      })
      .catch((ex) => {
        getLogger().warn(
          { userId: user.id, deviceId, ...getErrorMessageAndStackObj(ex) },
          'Stored web extension token failed verification; issuing a new token',
        );
        return null;
      });

    if (decryptedToken) {
      const decoded = externalAuthService.decodeToken(decryptedToken);
      const expiresAt = fromUnixTime(decoded.exp);

      getLogger().debug({ userId: user.id, deviceId, expiresAt }, 'Reusing existing web extension token');

      sendJson(res, { accessToken: decryptedToken });
      createUserActivityFromReq(req, res, {
        action: 'WEB_EXTENSION_LOGIN_TOKEN_REUSED',
        success: true,
      });
      return;
    }
  }

  // Issue new token if none exists or about to expire
  const accessToken = await externalAuthService.issueAccessToken(
    userProfile,
    externalAuthService.AUDIENCE_WEB_EXT,
    externalAuthService.TOKEN_EXPIRATION_SHORT,
  );
  await webExtDb.create(user.id, {
    type: webExtDb.TOKEN_TYPE_AUTH,
    source: webExtDb.TOKEN_SOURCE_BROWSER_EXTENSION,
    token: accessToken,
    deviceId,
    ipAddress: res.locals.ipAddress || getApiAddressFromReq(req),
    userAgent: req.get('User-Agent') || 'unknown',
    expiresAt: fromUnixTime(externalAuthService.decodeToken(accessToken).exp),
    provider: req.session.provider,
    emailMfaVerified: req.session.emailMfaVerified === true,
    providerAccountId: req.session.providerAccountId,
  });

  sendJson(res, { accessToken });

  createUserActivityFromReq(req, res, {
    action: 'WEB_EXTENSION_LOGIN_TOKEN_ISSUED',
    success: true,
  });
});

const verifyToken = createRoute(routeDefinition.verifyToken.validators, async ({ user }, req, res) => {
  const { deviceId } = res.locals;
  try {
    if (!user) {
      throw new InvalidSession();
    }
    const userProfile = await userDbService.findIdByUserIdUserFacing({ userId: user.id, omitSubscriptions: true });

    // Token rotation: if the client supports it, issue a new short-lived JWT and replace the old one.
    const supportsRotation = req.get(HTTP.HEADERS.X_SUPPORTS_TOKEN_ROTATION) === '1';
    let rotatedAccessToken: string | undefined;
    if (supportsRotation && deviceId) {
      const oldAccessToken = req.get('Authorization')?.split(' ')[1];
      // Only rotate as the token approaches expiry. Rotating on every verify churns the shared
      // token across the user's devices (browser storage.sync), which can lose the rotation race
      // and force a premature logout. The auth middleware still fully validates the token on
      // every verify, so skipping rotation here does not weaken verification.
      if (oldAccessToken && externalAuthService.isTokenWithinRefreshWindow(oldAccessToken)) {
        const result = await externalAuthService.rotateToken({
          userProfile,
          audience: externalAuthService.AUDIENCE_WEB_EXT,
          source: webExtDb.TOKEN_SOURCE_BROWSER_EXTENSION,
          deviceId,
          oldAccessToken,
          ipAddress: res.locals.ipAddress || getApiAddressFromReq(req),
          userAgent: req.get('User-Agent') || 'unknown',
          clientInfo: getClientInfoFromReq(req),
        });
        if (result.outcome === 'race-loss-none') {
          // Token was deleted from the DB between middleware auth and rotation (typically a
          // concurrent logout). Force a 401 so the client clears state and re-authenticates
          // rather than continuing to use a token that no longer exists server-side.
          throw new InvalidSession();
        }
        rotatedAccessToken = result.token;
        getLogger().debug({ userId: userProfile.id, deviceId, rotationOutcome: result.outcome }, 'Web extension token verified');
      }
    }

    if (!supportsRotation) {
      getLogger().debug({ userId: userProfile.id, deviceId }, 'Web extension token verified');
    }

    sendJson(res, { success: true, userProfile, accessToken: rotatedAccessToken });
  } catch (ex) {
    getLogger().error({ userId: user?.id, deviceId, ...getErrorMessageAndStackObj(ex) }, 'Error verifying web extension token');
    // A 401 signs the extension out, so it is reserved for a rejected session. Anything else (e.g. a database outage)
    // is answered as temporary so the extension keeps its session and checks again later.
    if (ex instanceof InvalidSession) {
      sendJson(res, { success: false, error: 'Invalid session' }, 401);
    } else {
      sendJson(res, { success: false, error: 'Unable to verify your session, please try again later' }, 503);
    }
  }
});

const logout = createRoute(routeDefinition.logout.validators, async ({ user }, req, res) => {
  const { deviceId } = res.locals;
  try {
    if (!deviceId || !user) {
      throw new InvalidSession();
    }
    // This validates the token against the database record
    await webExtDb.deleteByUserIdAndDeviceId({ userId: user.id, deviceId, type: webExtDb.TOKEN_TYPE_AUTH });
    // Invalidate the LRU cache so the token is rejected immediately rather than serving from cache
    // Check both Authorization header and body for legacy clients that send accessToken in the body
    const accessToken = req.get('Authorization')?.split(' ')[1] || (req.body as { accessToken?: string } | undefined)?.accessToken;
    if (accessToken) {
      externalAuthService.invalidateCacheEntry(accessToken, deviceId);
    }
    notifySessionsRevoked({ type: 'device', userId: user.id, deviceId });
    getLogger().info({ userId: user.id, deviceId }, 'User logged out of browser extension');

    sendJson(res, { success: true });
  } catch (ex) {
    getLogger().error({ userId: user?.id, deviceId, ...getErrorMessageAndStackObj(ex) }, 'Error logging out of browser extension');
    sendJson(res, { success: false, error: 'Invalid session' }, 401);
  }
});

const dataSyncPull = createRoute(routeDefinition.dataSyncPull.validators, async ({ user, query }, _, res) => {
  await assertHistorySyncAllowed(user.id);
  const { lastKey, updatedAt, limit } = query;
  const response = await userSyncDbService.findByUpdatedAt({
    userId: user.id,
    lastKey,
    updatedAt,
    limit,
  });
  sendJson(res, response);
});

const dataSyncPullV2 = createRoute(routeDefinition.dataSyncPullV2.validators, async ({ user, query }, _, res) => {
  sendJson(res, await handlePullV2({ userId: user.id, ...query }));
});

const dataSyncSyncV2 = createRoute(routeDefinition.dataSyncSyncV2.validators, async ({ user, body }, req, res) => {
  // eslint-disable-next-line @typescript-eslint/no-non-null-assertion
  const deviceId = req.get(HTTP.HEADERS.X_EXT_DEVICE_ID)! || req.get(HTTP.HEADERS.X_WEB_EXTENSION_DEVICE_ID)!;
  sendJson(res, await handleSyncV2({ userId: user.id, body, origin: { deviceId } }));
});

/**
 * Push changes to server and emit to any other clients the user has active
 */
const dataSyncPush = createRoute(routeDefinition.dataSyncPush.validators, async ({ user, body: records, query }, req, res) => {
  await assertHistorySyncAllowed(user.id);
  const response = await userSyncDbService.syncRecordChanges({
    updatedAt: query.updatedAt,
    userId: user.id,
    records,
    includeAllIfUpdatedAtNull: query.includeAllIfUpdatedAtNull,
  });

  const syncEvent: SyncEvent = {
    clientId: query.clientId,
    data: { hashedKeys: response.records.map(({ hashedKey }) => hashedKey) },
    userId: user.id,
  };

  // eslint-disable-next-line @typescript-eslint/no-non-null-assertion
  const deviceId = req.get(HTTP.HEADERS.X_EXT_DEVICE_ID)! || req.get(HTTP.HEADERS.X_WEB_EXTENSION_DEVICE_ID)!;
  emitRecordSyncEventsToOtherClients({ deviceId }, syncEvent);

  sendJson(res, response);
});
