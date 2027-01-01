import { createRateLimit, enrichRequestContext, ENV, getLogger, getSalesforceOauthClientConfig } from '@jetstream/api-config';
import { AuditLogAction, AuditLogResource, createTeamAuditLog } from '@jetstream/audit-logs';
import {
  AuthError,
  checkStepUpAuthOrThrow,
  createUserActivityFromReq,
  ExpiredVerificationToken,
  generateHMACDoubleCSRFToken,
  getApiAddressFromReq,
  getCookieConfig,
  InvalidCaptcha,
  isHMACDoubleCSRFTokenValidForSession,
  MissingEntitlement,
  PLACEHOLDER_USER_ID,
  timingSafeStringCompare,
  validateHMACDoubleCSRFToken,
  validateRedirectUrl,
} from '@jetstream/auth/server';
import { CSRF_TOKEN_INVALID_ERROR_TYPE, UserProfileSession } from '@jetstream/auth/types';
import type { SalesforceOrg } from '@jetstream/prisma';
import { ApiConnection, exchangeRefreshToken, getApiRequestFactoryFn, parseSalesforceApiVersion } from '@jetstream/salesforce-api';
import { HTTP } from '@jetstream/shared/constants';
import { ensureBoolean, getErrorMessageAndStackObj, ORG_INACTIVITY_EXPIRATION_DAYS } from '@jetstream/shared/utils';
import { isAccessProfileSurfaceAllowed } from '@jetstream/types';
import { parseCookie, stringifySetCookie } from 'cookie';
import { addDays, isBefore } from 'date-fns';
import express, { Request } from 'express';
import { LRUCache } from 'lru-cache';
import multer from 'multer';
import { randomBytes, randomUUID } from 'node:crypto';
import os from 'node:os';
import * as salesforceOrgsDb from '../db/salesforce-org.db';
import { checkUserEntitlement, findActiveTeamAccessProfile } from '../db/user.db';
import * as sfdcEncService from '../services/salesforce-org-encryption.service';
import { MAX_FEEDBACK_ATTACHMENTS } from '../services/user-feedback.service';
import { isAppOrigin } from '../utils/app-origin.utils';
import { AuthenticationError, NotAllowedError, NotFoundError, UserFacingError } from '../utils/error-handler';
import { rateLimitGetKeyGenerator, rateLimitGetMaxRequests } from '../utils/route.utils';
import { endSessionIfUserAgentChanged } from '../utils/session-user-agent.utils';

export function basicAuthMiddleware(req: express.Request, res: express.Response, next: express.NextFunction) {
  try {
    const authHeader = req.headers.authorization;
    if (typeof authHeader !== 'string') {
      getLogger().warn('Missing Authorization header for basic auth protected route');
      return res.status(401).send('Unauthorized');
    }
    const [type, token] = authHeader.split(' ');
    if (type !== 'Basic') {
      return res.status(401).send('Unauthorized');
    }
    if (!ENV.BASIC_AUTH_USERNAME || !ENV.BASIC_AUTH_PASSWORD) {
      getLogger().error('BASIC_AUTH_USERNAME/BASIC_AUTH_PASSWORD environment variables are not set');
      return res.status(401).send('Unauthorized');
    }
    const [username, password] = Buffer.from(token, 'base64').toString().split(':');
    // Evaluate BOTH comparisons (no `||` short-circuit) with a constant-time compare so the
    // response time does not reveal whether the username alone was correct.
    const usernameMatches = timingSafeStringCompare(username, ENV.BASIC_AUTH_USERNAME);
    const passwordMatches = timingSafeStringCompare(password, ENV.BASIC_AUTH_PASSWORD);
    if (!usernameMatches || !passwordMatches) {
      getLogger().warn('Invalid BASIC_AUTH_USERNAME/BASIC_AUTH_PASSWORD');
      return res.status(401).send('Unauthorized');
    }
    next();
  } catch {
    res.header('WWW-Authenticate', 'Basic realm="Jetstream OpenAPI"');
    return res.status(401).send('Unauthorized');
  }
}

export function addContextMiddleware(req: express.Request, res: express.Response, next: express.NextFunction) {
  res.locals.requestId = res.locals.requestId || req.get('rndr-id') || randomUUID();
  // Per-request CSP nonce consumed by Helmet's script-src directive
  res.locals.cspNonce = randomBytes(16).toString('base64');
  const clientReqId = req.header(HTTP.HEADERS.X_CLIENT_REQUEST_ID);
  if (clientReqId) {
    res.setHeader(HTTP.HEADERS.X_CLIENT_REQUEST_ID, clientReqId);
  }
  res.setHeader(HTTP.HEADERS.X_REQUEST_ID, res.locals.requestId);
  next();
}

export function deprecatedRouteMiddleware(req: express.Request, res: express.Response, next: express.NextFunction) {
  getLogger().warn({ path: req.path, method: req.method }, '[DEPRECATED][ROUTE] This route is deprecated');
  next();
}

export function notFoundMiddleware(_: express.Request, __: express.Response, next: express.NextFunction) {
  const error = new NotFoundError('Route not found');
  next(error);
}

export function destroySessionIfPendingVerificationIsExpired(req: express.Request, _: express.Response, next: express.NextFunction) {
  if (req.session?.pendingVerification?.length) {
    const { exp } = req.session.pendingVerification[0];
    if (exp < new Date().getTime()) {
      req.session.destroy(() => {
        next(new ExpiredVerificationToken());
      });
      return;
    }
  }
  next();
}

export async function redirectIfPendingVerificationMiddleware(req: express.Request, res: express.Response, next: express.NextFunction) {
  if (req.session?.pendingVerification?.length) {
    const { exp } = req.session.pendingVerification[0];
    if (exp < Date.now()) {
      req.session.destroy(() => {
        return next(new ExpiredVerificationToken());
      });
      return;
    }

    const isJson = (req.get(HTTP.HEADERS.ACCEPT) || '').includes(HTTP.CONTENT_TYPE.JSON);

    if (!isJson) {
      res.redirect(302, `/auth/verify`);
      return;
    } else {
      next(new AuthError('Pending verification token'));
      return;
    }
  }
  next();
}

export async function redirectIfPendingTosAcceptanceMiddleware(req: express.Request, res: express.Response, next: express.NextFunction) {
  if (req.session?.pendingTosAcceptance) {
    const isJson = (req.get(HTTP.HEADERS.ACCEPT) || '').includes(HTTP.CONTENT_TYPE.JSON);

    if (!isJson) {
      res.redirect(302, `/auth/accept-terms`);
      return;
    } else {
      next(new AuthError('Pending Terms of Service acceptance'));
      return;
    }
  }
  next();
}

export async function redirectIfMfaEnrollmentRequiredMiddleware(req: express.Request, res: express.Response, next: express.NextFunction) {
  if (req.session?.pendingMfaEnrollment) {
    const isJson = (req.get(HTTP.HEADERS.ACCEPT) || '').includes(HTTP.CONTENT_TYPE.JSON);

    if (!isJson) {
      res.redirect(302, `/auth/mfa-enroll`);
      return;
    } else {
      next(new AuthError('Pending Multi-factor authentication enrollment. Login again to finish the enrollment.'));
      return;
    }
  }
  next();
}

const APP_ROOT_PATH_REGEX = /^\/app\/?$/;

/**
 * Stores the page a logged-out visitor asked for in the post-login redirect cookie, so that signing in lands them on
 * that page instead of the app home page. Every login path already reads this cookie (it is the one `/redirect` sets).
 *
 * The app root is skipped: it is where login lands anyway, and writing it would replace a more specific destination
 * that `/redirect` (team invites) or the browser extension login stored moments earlier.
 */
function rememberDeepLinkForPostLoginRedirect(req: express.Request, res: express.Response) {
  const isPageNavigation = req.method === 'GET' && (req.get(HTTP.HEADERS.ACCEPT) || '').includes('text/html');
  const [requestedPath] = req.originalUrl.split('?');
  if (!isPageNavigation || APP_ROOT_PATH_REGEX.test(requestedPath)) {
    return;
  }

  const requestedUrl = `${ENV.JETSTREAM_SERVER_URL}${req.originalUrl}`;
  const safeRedirectUrl = validateRedirectUrl(requestedUrl, [ENV.JETSTREAM_SERVER_URL, ENV.JETSTREAM_CLIENT_URL], '');
  if (!safeRedirectUrl) {
    return;
  }

  const { redirectUrl } = getCookieConfig(ENV.USE_SECURE_COOKIES);
  res.appendHeader('Set-Cookie', stringifySetCookie({ name: redirectUrl.name, value: safeRedirectUrl, ...redirectUrl.options }));
}

/**
 * Must run AFTER the pending-* gates (pendingVerification, pendingTosAcceptance, pendingMfaEnrollment)
 * so that sessions still in a mid-auth state (including temporary/placeholder sessions with pendingVerification)
 * are routed to their appropriate flow before falling through to /auth/login.
 */
export async function redirectIfNotAuthenticatedMiddleware(req: express.Request, res: express.Response, next: express.NextFunction) {
  const user = req.session.user;

  if (!user || user.id === PLACEHOLDER_USER_ID) {
    rememberDeepLinkForPostLoginRedirect(req, res);
    res.redirect(302, '/auth/login');
    return;
  }

  next();
}

export async function checkAuth(req: express.Request, res: express.Response, next: express.NextFunction) {
  const user = req.session.user;
  // Treat any non-nullish pendingVerification as "still pending" — matches the old
  // `!req.session.pendingVerification` gate and the other readers at auth.controller.ts.
  // Using truthy (not `.length > 0`) so that a corrupted / unexpectedly-empty array
  // still blocks rather than silently letting the request through the auth gate.
  const hasPendingVerification = !!req.session.pendingVerification;
  const hasPendingMfaEnrollment = !!req.session.pendingMfaEnrollment;
  const hasPendingTosAcceptance = !!req.session.pendingTosAcceptance;

  if (await endSessionIfUserAgentChanged(req)) {
    next(new AuthenticationError('Unauthorized'));
    return;
  }

  if (user && user.id !== PLACEHOLDER_USER_ID && !hasPendingVerification && !hasPendingMfaEnrollment && !hasPendingTosAcceptance) {
    enrichRequestContext({ userId: user.id, sessionId: req.session.id });
    return next();
  }

  getLogger().warn(
    {
      hasUser: !!user,
      isPlaceholderUser: user?.id === PLACEHOLDER_USER_ID,
      hasPendingVerification,
      hasPendingMfaEnrollment,
      hasPendingTosAcceptance,
    },
    '[AUTH][UNAUTHORIZED]',
  );
  next(new AuthenticationError('Unauthorized'));
}

/**
 * Guards the routes that exchange a browser session for a desktop or extension token. They are mounted outside `/api`,
 * so neither `checkAuth` nor `validateDoubleCSRF` runs for them. Only Jetstream's own sign-in pages call them, from the
 * browser the user signed in with; the desktop app and the extension receive the token from that page. The remaining
 * session gates (pending sign-in steps, login policy, entitlement) are applied by the controllers.
 */
export async function checkTokenExchangeRequest(req: express.Request, _res: express.Response, next: express.NextFunction) {
  const origin = req.get('Origin');
  if (origin && !isAppOrigin(origin)) {
    getLogger().warn({ origin }, '[AUTH][FORBIDDEN-ORIGIN]');
    next(new NotAllowedError('Forbidden'));
    return;
  }
  if (await endSessionIfUserAgentChanged(req)) {
    next(new AuthenticationError('Unauthorized'));
    return;
  }
  next();
}

/**
 * Where a request may name the org it acts on. Headers are the normal channel. The query string is only
 * honoured on routes that opt in with `addOrgsToLocalFromHeaderOrQuery`: a navigation such as a form post or
 * a download link cannot set headers, but a link on another site can set a query string, and the session
 * cookie travels with top-level navigations. Keeping the query form off every other route means a cross-site
 * link to an API route cannot select an org at all.
 */
interface OrgSourceOptions {
  allowQueryParam: boolean;
}

function readOrgUniqueId(req: express.Request, headerKey: string, { allowQueryParam }: OrgSourceOptions): string | undefined {
  const fromHeader = req.get(headerKey);
  if (fromHeader) {
    return fromHeader;
  }
  if (allowQueryParam && typeof req.query[headerKey] === 'string') {
    return req.query[headerKey] as string;
  }
  return undefined;
}

function createAddOrgsToLocal(options: OrgSourceOptions) {
  return async function addOrgsToLocal(req: express.Request, res: express.Response, next: express.NextFunction) {
    /**
     * Orgs whose inactivity deadline this request pushed back, published as a response header so the
     * client can drop an expiration warning it is showing for an org that has just been used. This runs
     * before the route handler, so the deadline moves even when the handler itself goes on to fail, and
     * the header is written as each org resolves rather than at the end - resolving the target org can
     * fail into `next(ex)`, which may commit the response before any later code would run.
     */
    const orgsWithActivity: string[] = [];
    const recordOrgActivity = (uniqueId: string) => {
      orgsWithActivity.push(uniqueId);
      res.set(HTTP.HEADERS.X_SFDC_ORG_ACTIVITY, orgsWithActivity.join(','));
    };

    try {
      res.locals = res.locals || {};
      // A router-level pass may already have resolved an org from the header; a route-level opt-in only adds what is missing
      if (!res.locals.org && readOrgUniqueId(req, HTTP.HEADERS.X_SFDC_ID, options)) {
        const results = await getOrgFromHeaderOrQuery(
          req,
          res,
          HTTP.HEADERS.X_SFDC_ID,
          HTTP.HEADERS.X_SFDC_API_VERSION,
          res.locals.requestId,
          options,
        );
        if (results) {
          const { org, jetstreamConn, activityRecorded } = results;
          res.locals.org = org;
          res.locals.jetstreamConn = jetstreamConn;
          enrichRequestContext({ orgId: org.id });
          if (activityRecorded) {
            recordOrgActivity(org.uniqueId);
          }
        }
      }
      if (!res.locals.targetOrg && readOrgUniqueId(req, HTTP.HEADERS.X_SFDC_ID_TARGET, options)) {
        const results = await getOrgFromHeaderOrQuery(
          req,
          res,
          HTTP.HEADERS.X_SFDC_ID_TARGET,
          HTTP.HEADERS.X_SFDC_API_TARGET_VERSION,
          res.locals.requestId,
          options,
        );
        if (results) {
          const { org, jetstreamConn, activityRecorded } = results;
          res.locals.targetOrg = org;
          res.locals.targetJetstreamConn = jetstreamConn;
          if (activityRecorded) {
            recordOrgActivity(org.uniqueId);
          }
        }
      }
    } catch (ex) {
      getLogger().warn({ err: ex }, '[INIT-ORG][ERROR]');
      if (
        ex instanceof NotFoundError ||
        ex instanceof NotAllowedError ||
        ex instanceof InvalidApiVersionError ||
        ex instanceof OauthClientUnavailableError
      ) {
        return next(ex);
      }
      return next(new UserFacingError('There was an error initializing the connection to Salesforce'));
    }

    next();
  };
}

/**
 * Observation only, no enforcement: a browser marks a request that another site initiated with
 * `Sec-Fetch-Site: cross-site`. Nothing in the web application does that on purpose, so a hit is either
 * an external link into an API route or a flow we have not accounted for. Logged so that rejecting these
 * outright can be decided on real traffic. Requests without the header (older browsers, non-browser
 * clients) are not logged.
 */
export function logCrossSiteRequest(req: express.Request, _res: express.Response, next: express.NextFunction) {
  if (req.get('sec-fetch-site') === 'cross-site') {
    getLogger().warn(
      {
        method: req.method,
        path: req.originalUrl.split('?')[0],
        secFetchMode: req.get('sec-fetch-mode'),
        secFetchDest: req.get('sec-fetch-dest'),
        secFetchUser: req.get('sec-fetch-user'),
      },
      '[FETCH-METADATA][CROSS-SITE] Authenticated request initiated by another site',
    );
  }
  next();
}

/** Resolves the source/target org from the `X-SFDC-ID` / `X-SFDC-ID-TARGET` headers only. */
export const addOrgsToLocal = createAddOrgsToLocal({ allowQueryParam: false });

/**
 * Also accepts the org ids as query parameters. Only for routes a browser reaches by navigation (form
 * posts, download links, redirects), which cannot carry headers; everything else must use `addOrgsToLocal`.
 */
export const addOrgsToLocalFromHeaderOrQuery = createAddOrgsToLocal({ allowQueryParam: true });

export const WEB_APP_NOT_ALLOWED_MESSAGE = 'Your team access profile does not include the Jetstream web application.';

// Every Salesforce request from a web session checks this, so a short TTL keeps it off the hot path. Each process has
// its own cache, so a profile edit reaches a member's in-flight sessions within the TTL; the org management routes
// below check the database directly.
const WEB_APP_ACCESS_CACHE_TTL_MS = 15_000;
const webAppAccessCache = new LRUCache<string, true>({ max: 1000, ttl: WEB_APP_ACCESS_CACHE_TTL_MS });

export function clearWebAppAccessCache() {
  webAppAccessCache.clear();
}

/**
 * Every Salesforce connection from a web session resolves its org through `getOrgForRequest`, so refusing there
 * keeps Salesforce data off the server for members limited to the desktop application or browser extension.
 * Desktop and extension requests authenticate with their own tokens and never reach this.
 */
async function assertWebAppAllowed(userId: string, { useCache = false }: { useCache?: boolean } = {}) {
  if (useCache && webAppAccessCache.has(userId)) {
    return;
  }
  if (!isAccessProfileSurfaceAllowed(await findActiveTeamAccessProfile({ userId }), 'web')) {
    webAppAccessCache.delete(userId);
    throw new NotAllowedError(WEB_APP_NOT_ALLOWED_MESSAGE);
  }
  webAppAccessCache.set(userId, true);
}

/** For routes that manage orgs without connecting to one, such as listing orgs or adding a new one */
export async function verifyWebAppAllowed(req: express.Request, _res: express.Response, next: express.NextFunction) {
  try {
    if (!req.session.user) {
      return next(new AuthenticationError('Unauthorized'));
    }
    await assertWebAppAllowed(req.session.user.id);
    next();
  } catch (ex) {
    next(ex);
  }
}

export const verifyEntitlement =
  (entitlement: Parameters<typeof checkUserEntitlement>[0]['entitlement']) =>
  async (req: express.Request, res: express.Response, next: express.NextFunction) => {
    try {
      const user = req.externalAuth?.user || req.session?.user;
      if (!user) {
        return next(new UserFacingError('User is required'));
      }

      if (!(await checkUserEntitlement({ userId: user.id, entitlement }))) {
        next(new MissingEntitlement());
        return;
      }

      next();
    } catch {
      res.status(403);
      next(new UserFacingError('You do not have access to this feature'));
    }
  };

export function ensureOrgExists(_req: express.Request, res: express.Response, next: express.NextFunction) {
  if (!res.locals?.jetstreamConn) {
    getLogger().warn('[INIT-ORG][ERROR] An org did not exist on locals');
    return next(new UserFacingError('An org is required for this action'));
  }
  next();
}

export function ensureTargetOrgExists(_req: express.Request, res: express.Response, next: express.NextFunction) {
  if (!res.locals?.targetJetstreamConn) {
    getLogger().warn('[INIT-ORG][ERROR] A target org did not exist on locals');
    return next(new UserFacingError('A target org is required for this action'));
  }
  next();
}

/** A refused API version override, kept distinct so the caller is told what was wrong with the request */
class InvalidApiVersionError extends UserFacingError {}

/** The org's Salesforce OAuth app is not configured on this server, kept distinct so the caller is told why the org cannot be used */
class OauthClientUnavailableError extends UserFacingError {}

/**
 * Reads the caller's API version override, which is only ever a plain version number
 * (see `parseSalesforceApiVersion` for why anything else is refused).
 */
function readApiVersionOverride(req: express.Request, versionHeaderKey: string, { allowQueryParam }: OrgSourceOptions) {
  const apiVersion = req.get(versionHeaderKey) || (allowQueryParam ? req.query[versionHeaderKey] : undefined);
  if (!apiVersion) {
    return undefined;
  }
  try {
    return parseSalesforceApiVersion(apiVersion);
  } catch {
    throw new InvalidApiVersionError('Invalid Salesforce API version');
  }
}

/**
 * Get org id from header/query param
 * query org for user
 * add refresh token callback
 * return org
 *
 * @param req
 * @param res
 * @param headerKey
 * @param versionHeaderKey
 */
export async function getOrgFromHeaderOrQuery(
  req: express.Request,
  res: express.Response,
  headerKey: string,
  versionHeaderKey: string,
  requestId?: string,
  { allowQueryParam }: OrgSourceOptions = { allowQueryParam: false },
) {
  const uniqueId = readOrgUniqueId(req, headerKey, { allowQueryParam });
  const apiVersion = readApiVersionOverride(req, versionHeaderKey, { allowQueryParam });
  const includeCallOptions = ensureBoolean(
    req.get(HTTP.HEADERS.X_INCLUDE_CALL_OPTIONS) || (req.query.includeCallOptions as string | undefined),
  );
  // eslint-disable-next-line @typescript-eslint/no-non-null-assertion
  const user = req.session.user!;

  if (!uniqueId) {
    return;
  }

  // `addOrgsToLocal` resolves both a source and a target org, so share one access check across the request
  res.locals.webAppAccessCheck ??= assertWebAppAllowed(user.id, { useCache: true });

  return getOrgForRequest(user, uniqueId, apiVersion, includeCallOptions, requestId, {
    ipAddress: res.locals.ipAddress || getApiAddressFromReq(req),
    userAgent: req.get('user-agent'),
    webAppAccessCheck: res.locals.webAppAccessCheck,
  });
}

/**
 * Credentials of the Salesforce OAuth app that issued the org's tokens, used for every token refresh.
 *
 * An org stored against the external client app while that app is not configured on this server is refused outright.
 * Refreshing with the connected app instead would be rejected by Salesforce as an invalid token and flag a healthy org
 * as disconnected, and leaving the credentials off would do the same the first time the access token expired. Failing
 * here leaves the stored org untouched, so it works again as soon as the configuration is restored.
 */
function getOauthClientConfigForOrg(org: Pick<SalesforceOrg, 'id' | 'oauthClient'>, userId: string) {
  try {
    return getSalesforceOauthClientConfig(org.oauthClient);
  } catch (err) {
    getLogger().error(
      { orgId: org.id, userId, oauthClient: org.oauthClient, err },
      '[ORG][OAUTH CLIENT] Org is connected with a Salesforce OAuth app that is not configured',
    );
    throw new OauthClientUnavailableError(
      'This org was connected with the Jetstream external client app, which is temporarily unavailable. Try again later or contact support if the problem continues.',
    );
  }
}

export async function getOrgForRequest(
  user: UserProfileSession,
  uniqueId: string,
  apiVersion?: string,
  includeCallOptions?: boolean,
  requestId?: string,
  requestContext?: { ipAddress?: string; userAgent?: string; webAppAccessCheck?: Promise<void> },
) {
  await (requestContext?.webAppAccessCheck ?? assertWebAppAllowed(user.id, { useCache: true }));

  const org = await salesforceOrgsDb.findByUniqueId_UNSAFE(user.id, uniqueId);
  if (!org || org.jetstreamUserId2 !== user.id) {
    throw new NotFoundError('An org with the provided id does not exist');
  }

  const { clientId: sfdcClientId, clientSecret: sfdcClientSecret } = getOauthClientConfigForOrg(org, user.id);

  const { accessToken: encryptedAccessToken, instanceUrl, orgNamespacePrefix, userId: salesforceUserId, organizationId } = org;
  const [accessToken, refreshToken] = await sfdcEncService.decryptAccessToken({ encryptedAccessToken, userId: user.id });

  // Early exit if org is expired and the connection is invalid - this avoids updating activity and attempting to call salesforce
  if (accessToken === sfdcEncService.DUMMY_INVALID_ENCRYPTED_TOKEN && org.expirationScheduledFor) {
    throw new UserFacingError(
      `Salesforce ended this connection because the org was not used for ${ORG_INACTIVITY_EXPIRATION_DAYS} days. Reconnect the org to continue using it.`,
    );
  }

  /**
   * A request made with usable credentials counts as activity against the org's inactivity deadline,
   * and is reported back to the caller so the response can tell the client - which otherwise has no way
   * to observe that a warning it is displaying has just been made obsolete.
   *
   * The early exit above only covers an unusable token on an org already inside the warning window;
   * decryption can fail on an org with no scheduled expiration too, and that is not activity.
   */
  const hasUsableCredentials = accessToken !== sfdcEncService.DUMMY_INVALID_ENCRYPTED_TOKEN;
  let activityRecorded = false;

  // Clear expiration and update last activity when org is accessed
  // This should be done after decryption so that the org stays expired if decryption failed (we use placeholder decryption token)
  if (org.expirationScheduledFor) {
    /**
     * Awaited, unlike the activity update below: if this fails silently the org keeps a past
     * expiration date and the cron scrubs credentials the user is actively using. This branch only
     * runs for the handful of orgs inside the warning window, not on the hot path.
     */
    try {
      await salesforceOrgsDb.clearExpiration(org.id, user.id);
      activityRecorded = hasUsableCredentials;
    } catch (err) {
      getLogger().error({ orgId: org.id, userId: user.id, err }, '[ORG][UPDATE] Error clearing expirationScheduledFor');
    }
  } else {
    // Only update lastActivityAt if it's null or older than 1 day to reduce DB writes
    const oneDayAgo = addDays(new Date(), -1);
    const needsActivityWrite = !org.lastActivityAt || isBefore(new Date(org.lastActivityAt), oneDayAgo);
    if (!needsActivityWrite) {
      activityRecorded = hasUsableCredentials;
    } else {
      /**
       * Awaited so the header only claims a deadline the stored row actually reflects. It runs at most
       * once per org per day, against a connection this request has already read from.
       */
      try {
        await salesforceOrgsDb.updateLastActivity(org.id);
        activityRecorded = hasUsableCredentials;
      } catch (err) {
        getLogger().error({ orgId: org.id, userId: user.id, err }, '[ORG][UPDATE] Error updating lastActivityAt');
      }
    }
  }

  apiVersion = apiVersion || org.apiVersion || ENV.SFDC_API_VERSION;
  let callOptions: Record<string, string> = {
    client: 'jetstream',
  };

  if (orgNamespacePrefix && includeCallOptions) {
    callOptions = { ...callOptions, defaultNamespace: orgNamespacePrefix };
  }

  // Legacy refresh callback. Retained for the `getFreshTokens` race-recovery path which still
  // invokes it with `skipPersistence=true` (in-memory sync only). The primary refresh path now
  // runs through `refreshTokens` below, which holds the advisory lock and writes the DB itself.
  const handleRefresh = async (accessToken: string, refreshToken: string) => {
    try {
      await salesforceOrgsDb.updateAccessToken_UNSAFE({ accessToken, refreshToken, org, userId: user.id });
    } catch (ex) {
      getLogger().error({ requestId, orgId: org.id, userId: user.id, err: ex }, '[ORG][REFRESH] Error saving refresh token');
    }
  };

  const handleConnectionError = async (error: string) => {
    try {
      await salesforceOrgsDb.updateOrg_UNSAFE(org, { connectionError: error });
    } catch (ex) {
      getLogger().error({ requestId, orgId: org.id, userId: user.id, err: ex }, '[ORG][UPDATE] Error updating connection error on org');
    }
  };

  /**
   * Primary refresh path. Coordinated across cluster workers via a Postgres advisory lock and
   * across same-process concurrent callers via the single-flight cache inside the adapter.
   */
  const refreshTokens = async (currentAccessToken: string) => {
    const result = await salesforceOrgsDb.refreshTokensWithLock({
      orgId: org.id,
      userId: user.id,
      currentAccessToken,
      callSalesforce: async (currentRefreshToken, currentOrg) => {
        // Not the app this connection was built with: the org may have been reconnected with the other app since, and a
        // refresh token only works with the app that issued it
        const { clientId, clientSecret } = getOauthClientConfigForOrg(currentOrg, user.id);
        return exchangeRefreshToken(fetch, {
          // Build the sessionInfo expected by exchangeRefreshToken — only the fields it reads.
          accessToken: currentAccessToken,
          refreshToken: currentRefreshToken,
          instanceUrl,
          apiVersion,
          userId: salesforceUserId,
          organizationId,
          sfdcClientId: clientId,
          sfdcClientSecret: clientSecret,
        });
      },
    });
    getLogger().info(
      {
        requestId,
        orgId: org.id,
        userId: user.id,
        refreshed: result.refreshed,
      },
      result.refreshed
        ? '[TOKEN REFRESH] Salesforce token rotated and persisted'
        : '[TOKEN REFRESH] Lock acquired but DB already had fresh tokens — cross-worker race avoided',
    );
    const teamId = user.teamMembership?.teamId;
    if (result.refreshed && teamId) {
      createTeamAuditLog({
        userId: user.id,
        teamId,
        action: AuditLogAction.ORG_TOKEN_REFRESHED,
        resource: AuditLogResource.SALESFORCE_ORG,
        resourceId: org.uniqueId,
        metadata: {
          uniqueId: org.uniqueId,
          username: org.username,
          orgName: org.orgName,
          loginUrl: org.loginUrl,
          instanceUrl: org.instanceUrl,
          isSandbox: org.orgIsSandbox,
        },
        ipAddress: requestContext?.ipAddress,
        userAgent: requestContext?.userAgent,
      });
    }
    return { accessToken: result.accessToken, refreshToken: result.refreshToken };
  };

  // Re-reads current tokens from DB so concurrent workers that lose the refresh token rotation race
  // can retry with the tokens written by the worker that won.
  const getFreshTokens = async () => {
    try {
      const freshOrg = await salesforceOrgsDb.findByUniqueId_UNSAFE(user.id, uniqueId);
      if (!freshOrg) {
        return null;
      }
      const [freshAccessToken, freshRefreshToken] = await sfdcEncService.decryptAccessToken({
        encryptedAccessToken: freshOrg.accessToken,
        userId: user.id,
      });
      // Decryption failed - treat as "no fresh tokens" so the caller falls through to onConnectionError
      // and the org gets flagged, instead of retrying with the literal sentinel as the bearer token.
      if (freshAccessToken === sfdcEncService.DUMMY_INVALID_ENCRYPTED_TOKEN) {
        return null;
      }
      return { accessToken: freshAccessToken, refreshToken: freshRefreshToken };
    } catch (ex) {
      getLogger().error(
        { requestId, orgId: org.id, userId: user.id, err: ex },
        '[ORG][REFRESH] Error fetching fresh tokens for race condition check',
      );
      return null;
    }
  };

  const jetstreamConn = new ApiConnection(
    {
      apiRequestAdapter: getApiRequestFactoryFn(fetch),
      userId: salesforceUserId,
      organizationId,
      accessToken,
      apiVersion,
      callOptions,
      instanceUrl,
      refreshToken,
      enableLogging: ENV.LOG_LEVEL === 'trace',
      logger: getLogger(),
      sfdcClientId,
      sfdcClientSecret,
      credentialRecordId: String(org.id),
      refreshTokens,
      getFreshTokens,
    },
    handleRefresh,
    handleConnectionError,
  );

  return { org, jetstreamConn, activityRecorded };
}

export function verifyCaptcha(req: express.Request, res: express.Response, next: express.NextFunction) {
  if (!ENV.CAPTCHA_SECRET_KEY || ENV.CI) {
    return next();
  }
  const token = req.body?.[ENV.CAPTCHA_PROPERTY];
  if (!token) {
    getLogger().warn({ token, reason: 'Missing captcha token' }, '[CAPTCHA][FAILED]');
    createUserActivityFromReq(req, res, {
      action: 'CAPTCHA_FAILED',
      method: 'UNAUTHENTICATED',
      success: false,
      errorMessage: 'Missing captcha token',
    });
    return next(new InvalidCaptcha());
  }

  fetch('https://challenges.cloudflare.com/turnstile/v0/siteverify', {
    body: JSON.stringify({
      secret: ENV.CAPTCHA_SECRET_KEY,
      response: token,
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      remoteip: res.locals.ipAddress || getApiAddressFromReq(req as any),
    }),
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
    },
  })
    .then((fetchRes) => {
      if (fetchRes.ok) {
        return fetchRes.json();
      }
      throw new InvalidCaptcha();
    })
    .then((fetchData) => {
      if (fetchData.success) {
        return next();
      }
      getLogger().warn({ token, fetchData, reason: 'Captcha verification failed' }, '[CAPTCHA][FAILED]');
      createUserActivityFromReq(req, res, {
        action: 'CAPTCHA_FAILED',
        method: 'UNAUTHENTICATED',
        success: false,
        errorMessage: fetchData['error-codes']?.join(', ') || 'Captcha verification failed',
      });
      throw new InvalidCaptcha();
    })
    .catch(() => {
      next(new InvalidCaptcha());
    });
}

/**
 * The double-submit CSRF token for the current session, issuing a new one when the browser has none or holds one
 * that was issued for a different session.
 *
 * The cookie is HttpOnly, so this is the only place the web app learns the value it has to echo back in the
 * `X-Csrf-Token` header. It is also the only place a replacement is issued: minting a token per request would hand
 * concurrent requests different values and leave the client holding one the cookie no longer matches.
 *
 * The CSRF cookie only lives as long as the browser session while the session cookie persists for days, so a missing
 * cookie after a browser restart is routine. Safari has also been seen restoring a cookie from a previous session.
 */
export function getOrIssueDoubleCSRFToken(req: express.Request, res: express.Response): string {
  const cookieConfig = getCookieConfig(ENV.USE_SECURE_COOKIES);
  const cookieToken = parseCookie(req.headers.cookie || '')?.[cookieConfig.doubleCSRFToken.name];
  if (cookieToken && isHMACDoubleCSRFTokenValidForSession(ENV.JETSTREAM_SESSION_SECRET, cookieToken, req.session.id)) {
    return cookieToken;
  }

  const token = generateHMACDoubleCSRFToken(ENV.JETSTREAM_SESSION_SECRET, req.session.id);
  res.cookie(cookieConfig.doubleCSRFToken.name, token, cookieConfig.doubleCSRFToken.options);
  getLogger().info(
    {
      hadCookieToken: !!cookieToken,
      sessionAge: req.session.loginTime ? Date.now() - req.session.loginTime : 'unknown',
    },
    '[CSRF] Issued CSRF token for existing session',
  );
  return token;
}

/**
 * HMAC double-submit CSRF validation for state-changing requests from a logged in session.
 *
 * The request must carry the token in the `X-Csrf-Token` header (or `csrfToken` body field for plain form posts),
 * matching the HttpOnly cookie, and the token must have been signed for this session. A request that fails is
 * rejected without replacing the cookie; the client fetches the current token from `getOrIssueDoubleCSRFToken` and
 * resends once (`csrfRetryInterceptor`).
 */
export function validateDoubleCSRF(req: express.Request, res: express.Response, next: express.NextFunction) {
  const safeMethods = new Set(['GET', 'HEAD', 'OPTIONS']);
  if (safeMethods.has(req.method)) {
    return next();
  }

  // Skip if user is not logged in (no session)
  if (!req.session?.user) {
    // Log for monitoring
    getLogger().warn(
      {
        path: req.path,
        method: req.method,
        hasUser: !!req.session?.user,
      },
      '[CSRF][SKIP] No user session',
    );
    return next();
  }

  const cookieConfig = getCookieConfig(ENV.USE_SECURE_COOKIES);
  const cookies = parseCookie(req.headers.cookie || '');
  const cookieToken = cookies?.[cookieConfig.doubleCSRFToken.name];

  try {
    const requestToken = decodeURIComponent(req.get(HTTP.HEADERS.X_CSRF_TOKEN) || req.body?.[HTTP.BODY.CSRF_TOKEN] || '');
    const isValid = validateHMACDoubleCSRFToken(ENV.JETSTREAM_SESSION_SECRET, cookieToken, requestToken, req.session.id);

    if (!isValid) {
      getLogger().warn(
        {
          hasCookieToken: !!cookieToken,
          hasHeaderToken: !!requestToken,
          cookieTokenLength: cookieToken?.length,
          headerTokenLength: requestToken?.length,
          tokensMatch: cookieToken === requestToken,
          isCookieTokenStale:
            !!cookieToken && !isHMACDoubleCSRFTokenValidForSession(ENV.JETSTREAM_SESSION_SECRET, cookieToken, req.session.id),
        },
        '[CSRF][VIOLATION] HMAC Double CSRF token validation failed',
      );

      return res.status(403).json({
        error: true,
        message: 'Invalid CSRF token',
        errorType: CSRF_TOKEN_INVALID_ERROR_TYPE,
      });
    }
  } catch (error) {
    // Log validation errors
    getLogger().error(
      {
        ...getErrorMessageAndStackObj(error),
        path: req.path,
        method: req.method,
        userId: req.session?.user?.id,
      },
      '[CSRF][ERROR] Error validating HMAC double CSRF token',
    );

    return res.status(403).json({
      error: true,
      message: 'Invalid CSRF token',
      errorType: CSRF_TOKEN_INVALID_ERROR_TYPE,
    });
  }

  next();
}

export function setPermissionPolicy(_req: express.Request, res: express.Response, next: express.NextFunction) {
  res.setHeader(
    'Permissions-Policy',
    [
      'accelerometer=()',
      'autoplay=()',
      'camera=()',
      'clipboard-read=(self)',
      'clipboard-write=(self)',
      'display-capture=()',
      'encrypted-media=()',
      'fullscreen=(self)',
      'geolocation=()',
      'gyroscope=()',
      'hid=()',
      'magnetometer=()',
      'microphone=()',
      'midi=()',
      'payment=()',
      'usb=()',
      'serial=()',
      'xr-spatial-tracking=()',
      'screen-wake-lock=()',
    ].join(', '),
  );
  // Defines the `csp-endpoint` group referenced by the CSP `report-to` directive so browsers
  // that support the Reporting API know where to POST CSP violation reports.
  res.setHeader('Reporting-Endpoints', `csp-endpoint="${ENV.JETSTREAM_SERVER_URL}/api/csp-report"`);
  next();
}

export function setCacheControlForApiRoutes(_req: express.Request, res: express.Response, next: express.NextFunction) {
  res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate, proxy-revalidate, max-age=0');
  res.setHeader('Pragma', 'no-cache');
  res.setHeader('Expires', '0');
  next();
}

const feedbackIpKeyGenerator = rateLimitGetKeyGenerator();
export const feedbackRateLimit = createRateLimit('api_feedback_submission', {
  windowMs: 1000 * 60 * 15, // 15 minutes
  limit: ENV.CI || ENV.ENVIRONMENT === 'development' ? 10000 : 5,
  keyGenerator: (req, res) => (req as Request).externalAuth?.user?.id || req.session.user?.id || feedbackIpKeyGenerator(req, res),
});

const dataSyncIpKeyGenerator = rateLimitGetKeyGenerator();
// Per-user ceiling for the data-sync push/pull routes (web, desktop and browser extension mounts).
// Clients push in batches of 50 records and pull 100 per page, so even an initial sync of a few
// thousand records from several devices at once stays well under this; it exists to bound how much
// an authenticated account can write per minute, not to shape normal sync traffic.
export const dataSyncRateLimit = createRateLimit('api_data_sync', {
  windowMs: 1000 * 60 * 1, // 1 minute
  limit: rateLimitGetMaxRequests(300),
  keyGenerator: (req, res) => (req as Request).externalAuth?.user?.id || req.session.user?.id || dataSyncIpKeyGenerator(req, res),
});

// Run the usual validation and return the normal response for this route while suppressing the send.
function suppressThrottledEmail(req: express.Request, res: express.Response, next: express.NextFunction) {
  getLogger().warn({ path: req.path, method: req.method }, '[RATE_LIMIT] Email request suppressed');
  res.locals.emailSendThrottled = true;
  next();
}

const passwordResetEmailIpKeyGenerator = rateLimitGetKeyGenerator();
// Throttle by the TARGET email (normalized) first so a single account cannot be mailbox-bombed by
// rotating source IPs, falling back to session user / IP. Uses the distributed store so the per-email
// ceiling holds across instances.
export const passwordResetEmailRateLimit = createRateLimit(
  'api_password_reset_email',
  {
    windowMs: 1000 * 60 * 15, // 15 minutes
    limit: rateLimitGetMaxRequests(3),
    // The key comes from the request body, so RateLimit-Remaining/Reset would tell any caller whether this address
    // was targeted recently (from any IP). The outer IP limiter on the route keeps its headers.
    standardHeaders: false,
    handler: suppressThrottledEmail,
    keyGenerator: (req, res) => {
      // Bound the email before it becomes part of the distributed store key: the backing column is
      // VarChar(512) and distributed limiters fail OPEN on a store error, so an oversized email must
      // not be able to overflow the key and slip past the throttle. Valid addresses (RFC 5321 caps at
      // 254) are well within this, so legitimate input is never truncated.
      const email = typeof req.body?.email === 'string' ? req.body.email.trim().toLowerCase().slice(0, 254) : undefined;
      if (email) {
        return `email:${email}`;
      }
      return req.session.user?.id || passwordResetEmailIpKeyGenerator(req, res);
    },
  },
  { distributed: true },
);

const verificationResendIpKeyGenerator = rateLimitGetKeyGenerator();
// Bounds how many codes one address can be sent, whichever sessions and IPs ask for them.
// Keyed on the address and not the user id: signing up with a registered address yields a session that looks like
// any other, and a different limit would give away that the account exists.
// Anyone can open such a sign-up session, so it has its own budget and cannot use up the login codes of the account.
// Rejects rather than suppressing the send, because the controller replaces the code that was already emailed.
export const verificationResendRateLimit = createRateLimit(
  'auth_verification_resend',
  {
    windowMs: 1000 * 60 * 15, // 15 minutes
    limit: rateLimitGetMaxRequests(5),
    // RateLimit-Remaining would reveal whether the address asked for codes elsewhere
    standardHeaders: false,
    keyGenerator: (req, res) => {
      const { user, pendingVerification } = req.session;
      if (!user?.email) {
        return verificationResendIpKeyGenerator(req, res);
      }
      const purpose = pendingVerification?.some(({ type }) => type !== 'email') ? 'login' : 'sign-up';
      return `${purpose}:${user.email.trim().toLowerCase().slice(0, 254)}`;
    },
  },
  { distributed: true },
);

const sessionPasswordResetIpKeyGenerator = rateLimitGetKeyGenerator();
// The authenticated reset route ignores the request body and always mails the session user, so it is keyed on the
// user (never the body) and uses its own store prefix so it cannot consume the public route's per-email budget.
export const sessionPasswordResetEmailRateLimit = createRateLimit(
  'api_session_password_reset_email',
  {
    windowMs: 1000 * 60 * 15, // 15 minutes
    limit: rateLimitGetMaxRequests(3),
    keyGenerator: (req, res) => req.session.user?.id || sessionPasswordResetIpKeyGenerator(req, res),
  },
  { distributed: true },
);

const stepUpIpKeyGenerator = rateLimitGetKeyGenerator();
// Distributed ceiling that backstops the per-session attempt counter, which a client could otherwise
// try to race across instances.
export const stepUpVerifyRateLimit = createRateLimit(
  'api_step_up_verify',
  {
    windowMs: 1000 * 60 * 15, // 15 minutes
    limit: rateLimitGetMaxRequests(10),
    keyGenerator: (req, res) => req.session.user?.id || req.sessionID || stepUpIpKeyGenerator(req, res),
  },
  { distributed: true },
);

// Bounds how many verification emails a single account can trigger for itself.
export const stepUpChallengeRateLimit = createRateLimit(
  'api_step_up_challenge',
  {
    windowMs: 1000 * 60 * 15, // 15 minutes
    limit: rateLimitGetMaxRequests(3),
    keyGenerator: (req, res) => req.session.user?.id || req.sessionID || stepUpIpKeyGenerator(req, res),
  },
  { distributed: true },
);

/**
 * Requires the caller to have re-authenticated recently (see checkStepUpAuthOrThrow). The factor that
 * satisfied it is placed on res.locals.stepUpMethod for the controller.
 *
 * Deliberately a per-route middleware rather than a flag on createRoute. createRoute wraps every
 * route in the application, so an authorization check inside it makes every handler an
 * authorization site - CodeQL's js/missing-rate-limiting flagged all 120 of them, and it is right
 * to: a shared wrapper that can reject on credentials is a very different thing from one that
 * cannot. Keeping the check here means only routes that actually opt in carry that property.
 *
 * Reads stepUpNonce off the raw body (body parsers run before the route mounts, see main.ts). It is
 * only ever compared for equality against a value generated server-side, so it needs no schema
 * validation to be safe.
 *
 * NOTE: this is positional - it must be listed on the route, ahead of the controller.
 *
 * @param options.unless skips the check for requests the route serves that carry no takeover risk
 */
export function requireStepUpAuth(options?: { unless?: (req: Request) => boolean }) {
  // Named so the route wiring can be asserted from the router's stack (see step-up.routes.spec.ts)
  return function requireStepUpAuthMiddleware(req: Request, res: express.Response, next: express.NextFunction) {
    try {
      if (options?.unless?.(req)) {
        next();
        return;
      }
      const stepUpNonce = typeof req.body?.stepUpNonce === 'string' ? req.body.stepUpNonce : undefined;
      res.locals.stepUpMethod = checkStepUpAuthOrThrow(req, stepUpNonce);
      next();
    } catch (ex) {
      next(ex);
    }
  };
}

// Baseline ceiling for authenticated account-management routes: profile and credential changes, the
// step-up check and the team's login, single sign-on and domain settings. These are already behind
// checkAuth + CSRF (and step-up where it matters), so the limit is set well above normal UI usage - it
// exists to bound abuse of an authenticated session, not to shape legitimate traffic.
export const accountManagementRateLimit = createRateLimit(
  'api_account_management',
  {
    windowMs: 1000 * 60 * 15, // 15 minutes
    limit: rateLimitGetMaxRequests(60),
    keyGenerator: (req, res) => req.session.user?.id || stepUpIpKeyGenerator(req, res),
  },
  { distributed: true },
);

// Member updates (role, status, access profile) sit in front of the identity check, so they get a ceiling of
// their own rather than sharing the account-management budget: an admin onboarding or reorganizing a team
// legitimately makes many of these in a row.
export const teamMemberChangeRateLimit = createRateLimit(
  'api_team_member_change',
  {
    windowMs: 1000 * 60 * 15, // 15 minutes
    limit: rateLimitGetMaxRequests(200),
    keyGenerator: (req, res) => req.session.user?.id || stepUpIpKeyGenerator(req, res),
  },
  { distributed: true },
);

const teamInvitationIpKeyGenerator = rateLimitGetKeyGenerator();
/**
 * Keyed on the team id that validateTeamRoleMiddlewareFn loaded from the database for this request, never on the
 * `:teamId` route text: Postgres matches a uuid in any letter case (and with or without hyphens or braces), so the
 * raw text would give each spelling of the same team its own budget. Exported for tests.
 */
export function getTeamInvitationRateLimitKey(req: express.Request, res: express.Response) {
  const teamId = req.session.user?.teamMembership?.teamId;
  return teamId ? `team:${teamId}` : req.session.user?.id || teamInvitationIpKeyGenerator(req, res);
}
// Invitation create/resend sends an email to an arbitrary address, so cap it per team (not per recipient: a bulk
// onboarding legitimately invites many people at once, but a team should never need hundreds of sends an hour).
// Must run after validateTeamRoleMiddlewareFn.
export const teamInvitationRateLimit = createRateLimit(
  'api_team_invitation',
  {
    windowMs: 1000 * 60 * 60, // 1 hour
    limit: rateLimitGetMaxRequests(100),
    keyGenerator: getTeamInvitationRateLimitKey,
  },
  { distributed: true },
);

const emailChangeIpKeyGenerator = rateLimitGetKeyGenerator();
// Mirrors passwordResetEmailRateLimit: keyed on the TARGET (new) address so a third party cannot be
// mailbox-bombed by an attacker rotating source IPs or using several accounts. The per-user
// "once every 24 hours" rule is enforced separately as a database check, because distributed
// limiters fail OPEN on a store error and that rule must not.
export const emailChangeRequestRateLimit = createRateLimit(
  'api_email_change_request',
  {
    windowMs: 1000 * 60 * 60, // 1 hour
    limit: rateLimitGetMaxRequests(3),
    // Keyed on the body's address, so the headers would disclose recent requests for that address - see
    // passwordResetEmailRateLimit.
    standardHeaders: false,
    handler: suppressThrottledEmail,
    keyGenerator: (req, res) => {
      // Bounded before it becomes part of the distributed store key - see the note on
      // passwordResetEmailRateLimit for why an oversized value must not be able to overflow it.
      const email = typeof req.body?.newEmail === 'string' ? req.body.newEmail.trim().toLowerCase().slice(0, 254) : undefined;
      if (email) {
        return `email:${email}`;
      }
      return req.session.user?.id || emailChangeIpKeyGenerator(req, res);
    },
  },
  { distributed: true },
);

// Confirm and cancel are token-bearing and unauthenticated, so the only stable key is the caller.
export const emailChangeTokenRateLimit = createRateLimit(
  'api_email_change_token',
  {
    windowMs: 1000 * 60 * 15, // 15 minutes
    limit: rateLimitGetMaxRequests(10),
    keyGenerator: (req, res) => req.session.user?.id || emailChangeIpKeyGenerator(req, res),
  },
  { distributed: true },
);

/**
 * Much looser than the other token routes. One-click requests arrive from a mail provider's servers,
 * so many recipients share an address, and the signed token cannot be guessed - this only bounds
 * how often an anonymous caller can make the server verify a signature.
 */
export const emailUnsubscribeRateLimit = createRateLimit(
  'api_email_unsubscribe',
  {
    windowMs: 1000 * 60 * 15, // 15 minutes
    limit: rateLimitGetMaxRequests(100),
    keyGenerator: rateLimitGetKeyGenerator(),
  },
  { distributed: true },
);

// User uploads files and they are stored on disk temporarily, we delete them after processing
export const feedbackUploadMiddleware = multer({
  storage: multer.diskStorage({
    // This is the default directory for multer, but we set it explicitly for clarity
    destination: os.tmpdir(),
    filename: (req, _file, cb) => {
      const user = (req as Request).externalAuth?.user || req.session.user;
      if (!user) {
        return cb(new Error('Unauthorized'), '');
      }
      cb(null, randomUUID());
    },
  }),
  limits: {
    fileSize: 10 * 1024 * 1024, // 10MB per file
    files: MAX_FEEDBACK_ATTACHMENTS,
    // `filenames[4294967294]` would otherwise be materialized as a sparse array with billions of slots during parsing.
    // Clients only ever send plain field names (repeated `filenames`), so bracket paths are refused outright and the
    // index limit is a backstop in case nesting is ever allowed again.
    fieldNestingDepth: 0,
    fieldArrayIndexLimit: MAX_FEEDBACK_ATTACHMENTS - 1,
    // The form only sends a handful of short text fields (the message is capped at 5,000 characters)
    fields: 20,
    fieldSize: 64 * 1024,
    fieldNameSize: 100,
  },
  fileFilter: (_req, file, cb) => {
    // Only accept image files
    const allowedImageMimeTypes = ['image/png', 'image/jpeg', 'image/jpg', 'image/gif'];
    if (allowedImageMimeTypes.includes(file.mimetype)) {
      cb(null, true);
    } else {
      cb(new UserFacingError('Only image files are allowed'));
    }
  },
});
