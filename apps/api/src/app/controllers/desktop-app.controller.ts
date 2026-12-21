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
import { NotificationMessageV1Response } from '@jetstream/desktop/types';
import { HTTP } from '@jetstream/shared/constants';
import { getErrorMessageAndStackObj } from '@jetstream/shared/utils';
import { UserProfileUiSchema } from '@jetstream/types';
import { createHmac } from 'crypto';
import { fromUnixTime } from 'date-fns';
import { z } from 'zod';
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
import { routeDefinition as dataSyncController, handlePullV2, handleSyncV2 } from './data-sync.controller';

export const routeDefinition = {
  initAuthMiddleware: {
    controllerFn: () => initAuthMiddleware,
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
        encryptionKey: z.string(),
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
  notifications: {
    controllerFn: () => notifications,
    responseType: z.any(),
    validators: {
      query: z.object({ os: z.string(), version: z.string(), isPackaged: z.union([z.string(), z.boolean()]).optional().default(true) }),
      hasSourceOrg: false,
    } satisfies RouteValidator,
  },
};

/**
 * Render static page for Desktop App to initialize session
 * Page calls back to API to initialize session so that we do not generate tokens in source code
 */
const initAuthMiddleware = createRoute(routeDefinition.initAuthMiddleware.validators, async ({ setCookie }, req, res, next) => {
  const queryParams = new URLSearchParams(req.query as Record<string, string>).toString();
  const desktopAuthUrl = `${ENV.JETSTREAM_SERVER_URL}/desktop-app/auth`;
  const desktopReturnUrl = queryParams ? `${desktopAuthUrl}?${queryParams}` : desktopAuthUrl;
  const { redirectUrl: redirectUrlCookie } = getCookieConfig(ENV.USE_SECURE_COOKIES);

  // redirect to login flow if user is not signed in
  if (!req.session.user) {
    // Keep the cookie for OAuth/credentials flows that read it server-side. The query param is
    // needed specifically for SSO: SAML's cross-site POST back from the IdP drops SameSite=Lax
    // cookies, so the frontend must pass returnUrl forward to /api/auth/sso/start where it can
    // be threaded into SAML RelayState (and the OIDC returnUrl cookie).
    setCookie(redirectUrlCookie.name, desktopReturnUrl, redirectUrlCookie.options);
    redirect(res, `/auth/login/?returnUrl=${encodeURIComponent(desktopReturnUrl)}`);
    return;
  }

  // First factor passed but the session still has an unmet requirement (2FA verification, MFA
  // enrollment, or ToS acceptance). Route the browser to the correct step instead of serving the
  // token-issuing page, and preserve the desktop return URL so the user lands back here once the
  // requirement is satisfied. Without this a half-authenticated session could reach the token
  // endpoint and bypass the second factor.
  const pendingRedirectPath = getPendingSessionRedirectPath(req.session);
  if (pendingRedirectPath) {
    setCookie(redirectUrlCookie.name, desktopReturnUrl, redirectUrlCookie.options);
    redirect(res, pendingRedirectPath);
    return;
  }

  if (await externalAuthService.endBrowserSessionIfDisallowedByTeamLoginPolicy(req)) {
    setCookie(redirectUrlCookie.name, desktopReturnUrl, redirectUrlCookie.options);
    redirect(res, `/auth/login/?returnUrl=${encodeURIComponent(desktopReturnUrl)}`);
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
  // state could be exchanged for a full-access desktop token, bypassing the second factor. Guards
  // both the token-reuse and token-issue branches below.
  if (getPendingSessionRedirectPath(req.session)) {
    next(new InvalidSession());
    return;
  }

  if (await externalAuthService.endBrowserSessionIfDisallowedByTeamLoginPolicy(req)) {
    next(new InvalidSession());
    return;
  }

  if (!(await checkUserEntitlement({ userId: user.id, entitlement: 'desktop' }))) {
    next(new MissingEntitlement());
    return;
  }

  const userProfile = await userDbService.findIdByUserIdUserFacing({ userId: user.id, omitSubscriptions: true });

  if (!externalAuthService.isSurfaceAllowedForAudience(userProfile.teamMembership?.accessProfile, externalAuthService.AUDIENCE_DESKTOP)) {
    next(new SurfaceNotAllowed());
    return;
  }

  // Check for existing valid token with refresh buffer (TOKEN_AUTO_REFRESH_DAYS)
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
    // in a login loop with no way out short of clearing local app data. When the stored token no
    // longer verifies, fall through and issue a fresh one (the issue path upserts, replacing the
    // stale row) so login self-heals.
    const decryptedToken = await Promise.resolve()
      .then(async () => {
        const token = decryptJwtToken(existingTokenRecord.token);
        await externalAuthService.verifyToken({ token, deviceId }, externalAuthService.AUDIENCE_DESKTOP);
        return token;
      })
      .catch((ex) => {
        getLogger().warn(
          { userId: user.id, deviceId, ...getErrorMessageAndStackObj(ex) },
          'Stored desktop token failed verification; issuing a new token',
        );
        return null;
      });

    if (decryptedToken) {
      const decoded = externalAuthService.decodeToken(decryptedToken);
      const expiresAt = fromUnixTime(decoded.exp);

      getLogger().debug({ userId: user.id, deviceId, expiresAt }, 'Reusing existing desktop token');

      sendJson(res, { accessToken: decryptedToken });
      createUserActivityFromReq(req, res, {
        action: 'DESKTOP_LOGIN_TOKEN_REUSED',
        success: true,
      });
      return;
    }
  }

  // Issue new token if none exists or about to expire
  const accessToken = await externalAuthService.issueAccessToken(
    userProfile,
    externalAuthService.AUDIENCE_DESKTOP,
    externalAuthService.TOKEN_EXPIRATION_SHORT,
  );
  await webExtDb.create(user.id, {
    type: webExtDb.TOKEN_TYPE_AUTH,
    source: webExtDb.TOKEN_SOURCE_DESKTOP,
    token: accessToken,
    deviceId,
    ipAddress: res.locals.ipAddress || getApiAddressFromReq(req),
    userAgent: req.get('User-Agent') || 'unknown',
    expiresAt: fromUnixTime(externalAuthService.decodeToken(accessToken).exp),
    provider: req.session.provider,
    emailMfaVerified: req.session.emailMfaVerified === true,
    providerAccountId: req.session.providerAccountId,
  });

  getLogger().info({ userId: user.id, deviceId }, 'Issued new desktop token');

  sendJson(res, { accessToken });

  createUserActivityFromReq(req, res, {
    action: 'DESKTOP_LOGIN_TOKEN_ISSUED',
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

    // Derive a per-user portable encryption key for local org data encryption on the desktop app.
    // The key is the same on any machine the user logs into; org data never leaves the device.
    const encryptionKey = createHmac('sha256', ENV.DESKTOP_ORG_ENCRYPTION_SECRET).update(user.id).digest('hex');

    // Token rotation: if the client supports it, issue a new short-lived JWT and replace the old one.
    // This limits exposure from the JWT being stored in plain text on disk (app-data.json). In
    // VDI/roaming environments the token cannot be bound to the machine — safeStorage/DPAPI keys do
    // not roam to a fresh VM — so instead we minimize how long a copied token stays valid.
    const supportsRotation = req.get(HTTP.HEADERS.X_SUPPORTS_TOKEN_ROTATION) === '1';
    let rotatedAccessToken: string | undefined;
    if (supportsRotation && deviceId) {
      const oldAccessToken = req.get('Authorization')?.split(' ')[1];
      // Rotate on every verify (not just near expiry) so the plaintext-on-disk token is continuously
      // superseded: the desktop client verifies about every few hours, and each rotation mints a
      // fresh short-lived token (sliding expiry) so an actively-used session is never logged out. A
      // desktop token is scoped to a single (userId, deviceId), so this does not churn a token shared
      // across the user's other devices, and rotateToken resolves the concurrent-rotation race
      // (conditional replace; the race-loser is handed the current DB token). Residual risk: the
      // per-user org encryption key returned below is static, so an attacker who makes even one verify
      // call while a copied token is still current can still recover it — narrowing the token window
      // does not by itself protect orgs.json (tracked separately as clone-detection / interactive-key
      // gating follow-ups).
      if (oldAccessToken) {
        const clientInfo = getClientInfoFromReq(req);
        // Compare against the stored environment before rotation overwrites it with this one
        await externalAuthService.logDeviceEnvironmentChange({
          userId: userProfile.id,
          deviceId,
          source: webExtDb.TOKEN_SOURCE_DESKTOP,
          clientInfo,
        });
        const result = await externalAuthService.rotateToken({
          userProfile,
          audience: externalAuthService.AUDIENCE_DESKTOP,
          source: webExtDb.TOKEN_SOURCE_DESKTOP,
          deviceId,
          oldAccessToken,
          ipAddress: res.locals.ipAddress || getApiAddressFromReq(req),
          userAgent: req.get('User-Agent') || 'unknown',
          clientInfo,
        });
        if (result.outcome === 'race-loss-none') {
          // Token was deleted from the DB between middleware auth and rotation (typically a
          // concurrent logout). Force a 401 so the client clears state and re-authenticates
          // rather than continuing to use a token that no longer exists server-side.
          throw new InvalidSession();
        }
        rotatedAccessToken = result.token;
        getLogger().debug({ userId: userProfile.id, deviceId, rotationOutcome: result.outcome }, 'Desktop App token verified');
      }
    }

    if (!supportsRotation) {
      getLogger().debug({ userId: userProfile.id, deviceId }, 'Desktop App token verified');
    }

    sendJson(res, { success: true, userProfile, encryptionKey, accessToken: rotatedAccessToken });
  } catch (ex) {
    getLogger().error({ userId: user?.id, deviceId, ...getErrorMessageAndStackObj(ex) }, 'Error verifying Desktop App token');
    // A 401 signs the desktop app out, so it is reserved for a rejected session. Anything else (e.g. a database
    // outage) is answered as temporary so the app keeps its session and checks again later.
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
    await webExtDb.deleteByUserIdAndDeviceId({ userId: user.id, deviceId, type: webExtDb.TOKEN_TYPE_AUTH });
    // Invalidate the LRU cache so the token is rejected immediately rather than serving from cache
    // Check both Authorization header and body for legacy clients that send accessToken in the body
    const accessToken = req.get('Authorization')?.split(' ')[1] || (req.body as { accessToken?: string } | undefined)?.accessToken;
    if (accessToken) {
      externalAuthService.invalidateCacheEntry(accessToken, deviceId);
    }
    notifySessionsRevoked({ type: 'device', userId: user.id, deviceId });
    getLogger().info({ userId: user.id, deviceId }, 'User logged out of desktop app');

    sendJson(res, { success: true });
  } catch (ex) {
    getLogger().error({ userId: user?.id, deviceId, ...getErrorMessageAndStackObj(ex) }, 'Error logging out of desktop app');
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
  const deviceId = req.get(HTTP.HEADERS.X_EXT_DEVICE_ID)!;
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
  const deviceId = req.get(HTTP.HEADERS.X_EXT_DEVICE_ID)!;
  emitRecordSyncEventsToOtherClients({ deviceId }, syncEvent);

  sendJson(res, response);
});

const notifications = createRoute(routeDefinition.notifications.validators, async ({ query, user }, req, res) => {
  // TODO: reserved for future use (e.g. check if there is a critical update required, or auto-update is broken etc..)
  const { os, version } = query;
  const { deviceId } = res.locals;

  // TODO: potentially message user based on some conditions

  getLogger().info({ userId: user?.id, deviceId, os, version }, '[DESKTOP NOTIFICATIONS] User requested notifications');

  const response: NotificationMessageV1Response = {
    success: true,
    severity: 'normal',
    title: null,
    action: null,
    actionUrl: null,
    message: null,
  };

  sendJson(res, response);
});
