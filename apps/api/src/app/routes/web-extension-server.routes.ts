import { createRateLimit } from '@jetstream/api-config';
import express, { Router } from 'express';
import helmet from 'helmet';
import * as userFeedbackController from '../controllers/user-feedback.controller';
import * as webExtensionController from '../controllers/web-extension.controller';
import * as externalAuthService from '../services/external-auth.service';
import { rateLimitGetKeyGenerator, rateLimitGetMaxRequests } from '../utils/route.utils';
import { buildGooglePickerRelayCspDirectives, buildHstsConfig } from '../utils/security-headers';
import {
  checkTokenExchangeRequest,
  dataSyncRateLimit,
  deprecatedRouteMiddleware,
  feedbackRateLimit,
  feedbackUploadMiddleware,
  verifyEntitlement,
} from './route.middleware';

export const LAX_AuthRateLimit = createRateLimit('web-ext_lax', {
  windowMs: 1000 * 60 * 1, // 1 minutes
  limit: rateLimitGetMaxRequests(25),
  keyGenerator: rateLimitGetKeyGenerator(),
});

const STRICT_AuthRateLimit = createRateLimit('web-ext_strict', {
  windowMs: 1000 * 60 * 5, // 5 minutes
  limit: rateLimitGetMaxRequests(20),
  keyGenerator: rateLimitGetKeyGenerator(),
});

const STRICT_2X_AuthRateLimit = createRateLimit('web-ext_strict_2x', {
  windowMs: 1000 * 60 * 15, // 15 minutes
  limit: rateLimitGetMaxRequests(10),
  keyGenerator: rateLimitGetKeyGenerator(),
});

export const routes: express.Router = Router();

// Tight, Google-sign-in-scoped CSP for the web-extension auth + Google Picker relay pages (static
// HTML served from the landing build via the fallthrough static handler). Scoped to ONLY those two
// path prefixes so it cannot clobber the broader landing CSP on any `/web-extension/` page served by
// the static fallthrough (mirrors desktop-app.routes.ts, where the blanket version blocked Google
// Tag Manager on the marketing landing page). JSON API routes keep the global helmet's CSP.
routes.use(
  ['/auth', '/google-picker'],
  helmet({
    crossOriginOpenerPolicy: false,
    // Helmet's default would re-send a 180 day max-age here and overwrite the one-year value set globally
    hsts: buildHstsConfig(),
    referrerPolicy: { policy: 'strict-origin-when-cross-origin' },
    contentSecurityPolicy: { directives: buildGooglePickerRelayCspDirectives() },
  }),
);

routes.use(externalAuthService.addDeviceIdToLocals);

const authMiddleware = externalAuthService.getExternalAuthMiddleware(externalAuthService.AUDIENCE_WEB_EXT);
const authMiddlewareWithRotation = externalAuthService.getExternalAuthMiddleware(externalAuthService.AUDIENCE_WEB_EXT, {
  supportsTokenRotation: true,
});

/**
 * Authentication routes
 */
/**
 * @deprecated - redirect to new route - /auth
 */
routes.get('/init', (req, res) => {
  const queryString = new URLSearchParams(req.query as Record<string, string>).toString();
  res.redirect(301, `/web-extension/auth${queryString ? `?${queryString}` : ''}`);
});
// NOTE: MIDDLEWARE ROUTE - will either redirect to login or will call next() to allow static page to be served
routes.get('/auth', LAX_AuthRateLimit, webExtensionController.routeDefinition.initAuthMiddleware.controllerFn());

// API endpoint that /auth calls to get tokens to avoid having them defined in the HTML directly - this endpoint issues tokens
routes.post(
  '/auth/session',
  STRICT_2X_AuthRateLimit,
  checkTokenExchangeRequest,
  webExtensionController.routeDefinition.initSession.controllerFn(),
);
// Validate authentication status from browser extension
/**
 * @deprecated - use /auth/verify instead
 * Kept for backward compatibility as clients may be on older versions
 */
routes.post(
  '/verify',
  STRICT_AuthRateLimit,
  deprecatedRouteMiddleware,
  authMiddlewareWithRotation,
  webExtensionController.routeDefinition.verifyToken.controllerFn(),
);
routes.post(
  '/auth/verify',
  STRICT_AuthRateLimit,
  authMiddlewareWithRotation,
  webExtensionController.routeDefinition.verifyToken.controllerFn(),
);

/**
 * @deprecated - use /auth/logout instead
 * Kept for backward compatibility as clients may be on older versions
 */
routes.delete(
  '/logout',
  STRICT_AuthRateLimit,
  deprecatedRouteMiddleware,
  authMiddleware,
  webExtensionController.routeDefinition.logout.controllerFn(),
);
routes.delete('/auth/logout', STRICT_AuthRateLimit, authMiddleware, webExtensionController.routeDefinition.logout.controllerFn());

/**
 * Other Routes
 */
routes.get(
  '/data-sync/pull',
  authMiddleware,
  dataSyncRateLimit,
  verifyEntitlement('recordSync'),
  webExtensionController.routeDefinition.dataSyncPull.controllerFn(),
);
routes.post(
  '/data-sync/push',
  authMiddleware,
  dataSyncRateLimit,
  verifyEntitlement('recordSync'),
  webExtensionController.routeDefinition.dataSyncPush.controllerFn(),
);
routes.get(
  '/data-sync/v2/pull',
  authMiddleware,
  dataSyncRateLimit,
  verifyEntitlement('recordSync'),
  webExtensionController.routeDefinition.dataSyncPullV2.controllerFn(),
);
routes.post(
  '/data-sync/v2/sync',
  authMiddleware,
  dataSyncRateLimit,
  verifyEntitlement('recordSync'),
  webExtensionController.routeDefinition.dataSyncSyncV2.controllerFn(),
);

routes.post(
  '/feedback',
  authMiddleware,
  feedbackRateLimit,
  feedbackUploadMiddleware.array('screenshots', 5),
  userFeedbackController.sendUserFeedbackEmail,
);

export default routes;
