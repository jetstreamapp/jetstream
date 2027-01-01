import { createRateLimit } from '@jetstream/api-config';
import { MAX_VERIFICATION_ATTEMPTS } from '@jetstream/auth/server';
import express, { Router } from 'express';
import * as authController from '../controllers/auth.controller';
import { routeDefinition as emailChangeController } from '../controllers/email-change.controller';
import { routeDefinition as emailPreferencesController } from '../controllers/email-preferences.controller';
import { rateLimitGetKeyGenerator, rateLimitGetMaxRequests } from '../utils/route.utils';
import {
  emailChangeTokenRateLimit,
  emailUnsubscribeRateLimit,
  passwordResetEmailRateLimit,
  verificationResendRateLimit,
  verifyCaptcha,
} from './route.middleware';

/**
 * Authentication routes
 */

// The login page makes three of these requests each time it loads (session, providers, CSRF token), and a whole office
// or VPN shares one address, so this has to leave room for many people opening it in the same minute.
export const LAX_AuthRateLimit = createRateLimit('auth_lax', {
  windowMs: 1000 * 60 * 1, // 1 minutes
  limit: rateLimitGetMaxRequests(100),
  keyGenerator: rateLimitGetKeyGenerator(),
});

// Security-sensitive auth limiters use the distributed (Postgres-backed) store so the ceiling holds
// across all instances/containers rather than per-host.
const STRICT_AuthRateLimit = createRateLimit(
  'auth_strict',
  {
    windowMs: 1000 * 60 * 5, // 5 minutes
    limit: rateLimitGetMaxRequests(20),
    keyGenerator: rateLimitGetKeyGenerator(),
  },
  { distributed: true },
);

const STRICT_2X_AuthRateLimit = createRateLimit(
  'auth_strict_2x',
  {
    windowMs: 1000 * 60 * 15, // 15 minutes
    limit: rateLimitGetMaxRequests(10),
    keyGenerator: rateLimitGetKeyGenerator(),
  },
  { distributed: true },
);

// The identity provider sends every member of a team back through these callbacks, usually from one office or VPN
// address, and a SAML tile click arrives twice: once as the tile's own response and once as the answer to the login
// we then start. The responses are already held to signature, issuer and replay checks (SAML) or bound state, PKCE and
// nonce (OIDC), so this only needs to bound the cost of processing them.
const SSO_CALLBACK_RateLimit = createRateLimit(
  'auth_sso_callback',
  {
    windowMs: 1000 * 60 * 15, // 15 minutes
    limit: rateLimitGetMaxRequests(300),
    keyGenerator: rateLimitGetKeyGenerator(),
  },
  { distributed: true },
);

// An identity provider tile that links to us sends every member of a team through these too, from the same office or
// VPN address. They check no credentials and at most build a login request, so they are kept out of the strict bucket
// that password logins and verification share, and in one of their own so that sending browsers here cannot use up
// the callbacks' allowance.
const SSO_INITIATE_RateLimit = createRateLimit(
  'auth_sso_initiate',
  {
    windowMs: 1000 * 60 * 15, // 15 minutes
    limit: rateLimitGetMaxRequests(300),
    keyGenerator: rateLimitGetKeyGenerator(),
  },
  { distributed: true },
);

// Looking up and starting an SSO login from the login page. Neither checks a credential: starting one is CSRF-protected
// and at most builds a login request. A team's members confirm their first identity provider tile login this way, from
// the same office or VPN address, so these are kept out of the strict bucket that password logins and verification share.
const SSO_START_RateLimit = createRateLimit(
  'auth_sso_start',
  {
    windowMs: 1000 * 60 * 5, // 5 minutes
    limit: rateLimitGetMaxRequests(100),
    keyGenerator: rateLimitGetKeyGenerator(),
  },
  { distributed: true },
);

// Session-scoped cap on /auth/verify: bounds parallel bursts so concurrent requests can't exceed
// MAX_VERIFICATION_ATTEMPTS even when the session-stored attempt counter races under last-write-wins.
// This rate-limit window (15 min) does NOT reset when a user requests a resend — resend clears
// req.session.pendingVerificationAttempts, but the rate-limit counter persists. That's intentional:
// it prevents resend-as-counter-reset abuse by keeping the hard ceiling of MAX_VERIFICATION_ATTEMPTS
// /verify calls per session per 15-min window regardless of how many resends occur. Falls back to IP
// only in the defensive case of a missing session (verify always requires one in normal flow).
const verifyIpKeyGenerator = rateLimitGetKeyGenerator();
const VerifyAttemptRateLimit = createRateLimit(
  'auth_verify_attempt',
  {
    windowMs: 1000 * 60 * 15, // 15 minutes
    limit: rateLimitGetMaxRequests(MAX_VERIFICATION_ATTEMPTS),
    keyGenerator: (req, res) => req.sessionID || verifyIpKeyGenerator(req, res),
  },
  { distributed: true },
);

export const routes: express.Router = Router();

routes.get('/logout', LAX_AuthRateLimit, authController.routeDefinition.logout.controllerFn());
// Get oauth provider information
routes.get('/providers', LAX_AuthRateLimit, authController.routeDefinition.getProviders.controllerFn());
// Get CSRF token
routes.get('/csrf', LAX_AuthRateLimit, authController.routeDefinition.getCsrfToken.controllerFn());
// Get session information (e.x. is logged in, is pending verification, etc - this drives UI)
routes.get('/session', LAX_AuthRateLimit, authController.routeDefinition.getSession.controllerFn());

// Init OAuth flow
routes.post('/signin/:provider', STRICT_AuthRateLimit, authController.routeDefinition.signin.controllerFn());
// Login via OAuth or credentials
routes.get('/callback/:provider', STRICT_AuthRateLimit, authController.routeDefinition.callback.controllerFn());
routes.post('/callback/:provider', STRICT_AuthRateLimit, verifyCaptcha, authController.routeDefinition.callback.controllerFn());
// 2FA and email verification
routes.post('/verify', STRICT_AuthRateLimit, VerifyAttemptRateLimit, authController.routeDefinition.verification.controllerFn());
routes.post(
  '/verify/resend',
  STRICT_2X_AuthRateLimit,
  verificationResendRateLimit,
  authController.routeDefinition.resendVerification.controllerFn(),
);
// Terms of Service acceptance gate
routes.post('/accept-terms', LAX_AuthRateLimit, authController.routeDefinition.acceptTerms.controllerFn());
// Request a password reset
routes.post(
  '/password/reset/init',
  STRICT_2X_AuthRateLimit,
  // Verify captcha before the per-email throttle
  verifyCaptcha,
  // Per-email throttle so a single account can't be mailbox-bombed via rotated source IPs.
  passwordResetEmailRateLimit,
  authController.routeDefinition.requestPasswordReset.controllerFn(),
);
// Finish resetting password
routes.post('/password/reset/verify', STRICT_AuthRateLimit, authController.routeDefinition.validatePasswordReset.controllerFn());

// Email address change confirm/cancel from the emailed links. Deliberately POST-only: the emailed
// URL points at a page that merely renders, and the change is applied only after an explicit click,
// so a mail scanner or link prefetcher following the URL cannot complete or cancel anything.
// Neither route creates or elevates a session - the account is resolved from the token itself.
routes.post(
  '/email-change/confirm',
  STRICT_AuthRateLimit,
  emailChangeTokenRateLimit,
  emailChangeController.confirmEmailChangeByToken.controllerFn(),
);
routes.post(
  '/email-change/cancel',
  STRICT_AuthRateLimit,
  emailChangeTokenRateLimit,
  emailChangeController.cancelEmailChangeByTokenRoute.controllerFn(),
);

// Unsubscribe links in notification emails. POST-only for the same reason as the email-change links
// above: the emailed URL opens a page that asks for a click. Mail providers also POST here directly
// for their built-in unsubscribe button (RFC 8058), which is why there is no session or CSRF check.
routes.post('/email-unsubscribe', emailUnsubscribeRateLimit, emailPreferencesController.updateEmailSubscriptionByToken.controllerFn());

// Get otp enrollment
routes.get('/2fa-otp/enroll', STRICT_AuthRateLimit, authController.routeDefinition.getOtpEnrollmentData.controllerFn());
// enroll otp factor
routes.post('/2fa-otp/enroll', STRICT_AuthRateLimit, authController.routeDefinition.enrollOtpFactor.controllerFn());

// SSO Discovery
routes.post('/sso/discover', SSO_START_RateLimit, authController.routeDefinition.discoverSso.controllerFn());
// Start SSO Login Flow for SAML or OIDC
routes.post('/sso/start', SSO_START_RateLimit, authController.routeDefinition.startSso.controllerFn());

// SAML Login Flow
routes.post('/sso/saml/:teamId/acs', SSO_CALLBACK_RateLimit, authController.routeDefinition.handleSamlCallback.controllerFn());
routes.get('/sso/saml/:teamId/initiate', SSO_INITIATE_RateLimit, authController.routeDefinition.initiateSamlLogin.controllerFn());
routes.get('/sso/saml/:teamId/metadata', LAX_AuthRateLimit, authController.routeDefinition.getSamlMetadata.controllerFn());

// OIDC Login Flow
routes.get('/sso/oidc/:teamId/initiate', SSO_INITIATE_RateLimit, authController.routeDefinition.initiateOidcLogin.controllerFn());
routes.get('/sso/oidc/:teamId/callback', SSO_CALLBACK_RateLimit, authController.routeDefinition.handleOidcCallback.controllerFn());

export default routes;
