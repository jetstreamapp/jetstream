/**
 * Regression coverage for placeholder-session emails in the `callback` (register) and
 * `resendVerification` handlers. When a user attempts to register with an already-used email, the
 * server creates a placeholder/temporary session and routes the request to /auth/verify to preserve
 * the enumeration defense. A verification code would be useless there (the verify flow just destroys
 * the session), so the owner of the inbox is instead told they already have an account - at most once
 * per interval, so the sign up form cannot be used to flood that inbox. These tests lock in that
 * placeholder sessions never get a code, that the notice is capped, and that a failed notice does not
 * change the response, while legitimate new registrations still get their code.
 */
import { createBoundOauthStateCookie, createSamlRequestCookie } from '@jetstream/auth/server';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { routeDefinition } from '../auth.controller';

const emailMocks = vi.hoisted(() => ({
  sendEmailVerification: vi.fn(),
  sendExistingAccountSignupNotice: vi.fn(),
  sendVerificationCode: vi.fn(),
  sendWelcomeEmail: vi.fn(),
  sendPasswordReset: vi.fn(),
  sendAuthenticationChangeConfirmation: vi.fn(),
}));

const responseHandlerMocks = vi.hoisted(() => ({
  redirect: vi.fn(),
  sendJson: vi.fn(),
  setCsrfCookie: vi.fn(),
  sendHtml: vi.fn(),
  setCookieHeaders: vi.fn(),
}));

// Shared across every DbCacheProvider instance so tests can drive the module-level `totpReplayCache`
// (instantiated at import time) without a handle to that specific instance.
const dbCacheMocks = vi.hoisted(() => ({
  consumeOnceAsync: vi.fn().mockResolvedValue(true),
}));

const authServerMocks = vi.hoisted(() => {
  const PLACEHOLDER_USER_ID = '00000000-0000-0000-0000-000000000000';
  class AuthError extends Error {
    type = 'auth_error';
  }
  class InvalidSession extends AuthError {
    static type = 'InvalidSession';
  }
  class InvalidAction extends AuthError {}
  class InvalidProvider extends AuthError {}
  class InvalidVerificationToken extends AuthError {}
  class InvalidParameters extends AuthError {}
  class ExpiredVerificationToken extends AuthError {}
  class IdentityLinkingNotAllowed extends AuthError {}
  class ProviderEmailNotVerified extends AuthError {}
  class ProviderNotAllowed extends AuthError {}
  class EmailDomainNotAllowed extends AuthError {}
  class TooManyVerificationAttempts extends AuthError {}

  return {
    TooManyVerificationAttempts,
    reserveSecondFactorAttemptOrThrow: vi.fn(),
    clearSecondFactorAttempts: vi.fn(),
    PLACEHOLDER_USER_ID,
    CURRENT_TOS_VERSION: 'v1',
    EMAIL_VERIFICATION_TOKEN_DURATION_HOURS: 24,
    PASSWORD_RESET_DURATION_MINUTES: 30,
    TOKEN_DURATION_MINUTES: 10,
    MAX_VERIFICATION_ATTEMPTS: 5,
    AuthError,
    InvalidSession,
    InvalidAction,
    InvalidProvider,
    InvalidVerificationToken,
    InvalidParameters,
    ExpiredVerificationToken,
    IdentityLinkingNotAllowed,
    ProviderEmailNotVerified,
    ProviderNotAllowed,
    EmailDomainNotAllowed,
    acceptTos: vi.fn(),
    claimExistingAccountNotice: vi.fn(),
    clearOauthCookies: vi.fn(),
    createOrUpdateOtpAuthFactor: vi.fn(),
    createRememberDevice: vi.fn(),
    createUserActivityFromReq: vi.fn(),
    createUserActivityFromReqWithError: vi.fn(),
    discoverSsoConfigByDomain: vi.fn(),
    ensureAuthError: vi.fn((error: unknown) => error),
    beginTotpEnrollment: vi.fn(),
    consumeTotpEnrollmentOnceOrThrow: vi.fn(),
    generatePasswordResetToken: vi.fn(),
    generateRandomCode: vi.fn(() => '123456'),
    generateRandomString: vi.fn(() => 'random-string'),
    getApiAddressFromReq: vi.fn(() => '127.0.0.1'),
    getAuthorizationUrl: vi.fn(),
    getCookieConfig: vi.fn(() => ({
      csrfToken: { name: 'csrfToken', options: {} },
      doubleCSRFToken: { name: 'doubleCSRFToken', options: {} },
      pkceCodeVerifier: { name: 'pkceCodeVerifier', options: {} },
      state: { name: 'state', options: {} },
      nonce: { name: 'nonce', options: {} },
      linkIdentity: { name: 'linkIdentity', options: {} },
      returnUrl: { name: 'returnUrl', options: {} },
      rememberDevice: { name: 'rememberDevice', options: {} },
      redirectUrl: { name: 'redirectUrl', options: {} },
      teamInviteState: { name: 'teamInviteState', options: {} },
      lastLoginMethod: { name: 'lastLoginMethod', options: {} },
      ssoTeam: { name: 'ssoTeam', options: {} },
      samlRequest: { name: 'samlRequest', options: {} },
    })),
    getLoginConfiguration: vi.fn(),
    getTeamLoginConfigWithSso: vi.fn(),
    getTotpAuthenticationFactor: vi.fn(),
    handleSignInOrRegistration: vi.fn(),
    handleSsoLogin: vi.fn(),
    // The account-link flow is covered with the real implementations in auth.controller.link-identity.spec.ts
    StepUpAuthRequiredError: class StepUpAuthRequiredError extends Error {},
    checkStepUpAuthOrThrow: vi.fn(),
    assertActiveStepUpGrantOrThrow: vi.fn(),
    startIdentityLinkIntent: vi.fn(),
    clearIdentityLinkIntent: vi.fn(),
    consumeIdentityLinkIntentOrThrow: vi.fn(() => false),
    hasRememberDeviceRecord: vi.fn(),
    initSession: vi.fn(),
    isEmailDomainBlocked: vi.fn(),
    linkIdentityToUser: vi.fn(),
    getProviders: vi.fn(() => ({
      credentials: { type: 'credentials', provider: 'credentials' },
    })),
    oidcService: {
      getAuthorizationUrl: vi.fn(),
      validateOidcCallback: vi.fn(),
      extractUserInfo: vi.fn(),
    },
    resetUserPassword: vi.fn(),
    samlService: {
      getAuthorizationUrl: vi.fn(),
      getAnsweredRequestId: vi.fn(),
      validateSamlResponse: vi.fn(),
      extractUserInfo: vi.fn(),
      generateServiceProviderMetadata: vi.fn(),
      generatePlaceholderSamlConfiguration: vi.fn(),
    },
    saveVerifiedPasswordSessionOrThrow: vi.fn(),
    setUserEmailVerified: vi.fn(),
    timingSafeStringCompare: vi.fn((left: string, right: string) => left === right),
    validateCallback: vi.fn(),
    validateRedirectUrl: vi.fn((url: string) => url || 'https://client.test'),
    verify2faTotpOrThrow: vi.fn(),
    verifyCSRFFromRequestOrThrow: vi.fn(),
    verifyTotpCodeOnceOrThrow: vi.fn(),
  };
});

const teamServiceMocks = vi.hoisted(() => ({ revokeSessionsNotAllowedAfterTeamJoin: vi.fn() }));

vi.mock('@jetstream/api-config', () => ({
  ENV: {
    JETSTREAM_SERVER_URL: 'https://server.test',
    JETSTREAM_CLIENT_URL: 'https://client.test',
    USE_SECURE_COOKIES: false,
    JETSTREAM_AUTH_SECRET: 'auth-secret',
    JETSTREAM_SESSION_SECRET: 'session-secret',
    ENVIRONMENT: 'test',
    CI: false,
  },
  logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
  getLogger: () => ({ trace: vi.fn(), debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() }),
  prisma: {
    teamMember: {
      findFirst: vi.fn().mockResolvedValue(null),
    },
  },
  errorTracker: { error: vi.fn(), warn: vi.fn(), critical: vi.fn(), info: vi.fn() },
  DbCacheProvider: class {
    consumeOnceAsync = dbCacheMocks.consumeOnceAsync;
    getAsync = vi.fn();
    saveAsync = vi.fn();
    deleteAsync = vi.fn();
  },
}));

vi.mock('@jetstream/auth/server', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@jetstream/auth/server')>();
  return {
    ...actual,
    ...authServerMocks,
    createBoundOauthStateCookie: actual.createBoundOauthStateCookie,
    verifyBoundOauthStateCookie: actual.verifyBoundOauthStateCookie,
  };
});

vi.mock('@jetstream/email', () => emailMocks);

vi.mock('../../services/team.service', () => teamServiceMocks);

vi.mock('@jetstream/prisma', () => ({
  isPrismaError: () => false,
  Prisma: {
    PrismaClientKnownRequestError: class extends Error {},
    PrismaClientUnknownRequestError: class extends Error {},
    PrismaClientValidationError: class extends Error {},
  },
  toTypedPrismaError: () => ({ code: undefined }),
}));

// Stubbed so response.handlers / route.utils don't pull in Prisma-backed DB code.
vi.mock('../../db/salesforce-org.db', () => ({
  findByUniqueId_UNSAFE: vi.fn(),
  updateOrg_UNSAFE: vi.fn(),
}));

// Stub the response helpers — we only need to observe them, not actually write to a socket.
vi.mock('../../utils/response.handlers', () => responseHandlerMocks);

type MockRequest = {
  method: string;
  headers: { cookie: string };
  params: Record<string, string>;
  query: Record<string, unknown>;
  body: Record<string, unknown>;
  session: Record<string, unknown>;
  get: (name: string) => string | undefined;
  log: { info: ReturnType<typeof vi.fn>; warn: ReturnType<typeof vi.fn>; error: ReturnType<typeof vi.fn>; debug: ReturnType<typeof vi.fn> };
  ip: string;
  ipAddress: string;
};

function makeReq(overrides: Partial<MockRequest> = {}): MockRequest {
  return {
    method: 'POST',
    headers: { cookie: '' },
    params: { provider: 'credentials' },
    query: {},
    body: {},
    session: {
      id: 'session-id',
      destroy: vi.fn((cb?: (err?: unknown) => void) => cb?.()),
      save: vi.fn((cb?: (err?: unknown) => void) => cb?.()),
    },
    get: vi.fn(() => undefined),
    log: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
    ip: '127.0.0.1',
    ipAddress: '127.0.0.1',
    ...overrides,
  };
}

function makeRes() {
  const res = {
    locals: { cookies: {}, requestId: 'request-id', ipAddress: '127.0.0.1' },
    log: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
    json: vi.fn(),
    status: vi.fn(),
    set: vi.fn(),
    redirect: vi.fn(),
    appendHeader: vi.fn(),
    cookie: vi.fn(),
  };
  res.status.mockReturnValue(res as never);
  res.json.mockReturnValue(res as never);
  return res;
}

const VALID_PASSWORD = 'ValidP@ssw0rd!';

describe('auth.controller - placeholder session email suppression', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    // getCookieConfig / getProviders are cleared by clearAllMocks - re-prime their return values.
    authServerMocks.getCookieConfig.mockReturnValue({
      csrfToken: { name: 'csrfToken', options: {} },
      doubleCSRFToken: { name: 'doubleCSRFToken', options: {} },
      pkceCodeVerifier: { name: 'pkceCodeVerifier', options: {} },
      state: { name: 'state', options: {} },
      nonce: { name: 'nonce', options: {} },
      linkIdentity: { name: 'linkIdentity', options: {} },
      returnUrl: { name: 'returnUrl', options: {} },
      rememberDevice: { name: 'rememberDevice', options: {} },
      redirectUrl: { name: 'redirectUrl', options: {} },
      teamInviteState: { name: 'teamInviteState', options: {} },
      lastLoginMethod: { name: 'lastLoginMethod', options: {} },
      ssoTeam: { name: 'ssoTeam', options: {} },
      samlRequest: { name: 'samlRequest', options: {} },
    } as never);
    authServerMocks.getProviders.mockReturnValue({
      credentials: { type: 'credentials', provider: 'credentials' },
    } as never);
    authServerMocks.generateRandomCode.mockReturnValue('123456');
    authServerMocks.ensureAuthError.mockImplementation((error: unknown) => error);
    authServerMocks.validateRedirectUrl.mockImplementation((url: string) => url || 'https://client.test');
    emailMocks.sendEmailVerification.mockResolvedValue(undefined);
    emailMocks.sendVerificationCode.mockResolvedValue(undefined);
    emailMocks.sendExistingAccountSignupNotice.mockResolvedValue(undefined);
    authServerMocks.claimExistingAccountNotice.mockResolvedValue(true);
  });

  describe('register callback', () => {
    function mockPlaceholderRegistration(verificationType: 'email' | '2fa-email' = 'email') {
      authServerMocks.handleSignInOrRegistration.mockResolvedValue({
        user: {
          id: authServerMocks.PLACEHOLDER_USER_ID,
          email: 'existing@example.com',
          name: 'Invalid User',
          emailVerified: false,
          authFactors: [],
          teamMembership: null,
          tosAcceptedVersion: 'invalid',
        },
        sessionDetails: { isTemporary: true },
        isNewUser: false,
        providerType: 'credentials',
        provider: 'credentials',
        mfaEnrollmentRequired: false,
        teamInviteResponse: null,
        verificationRequired: { email: true, twoFactor: [] },
      });
      authServerMocks.initSession.mockImplementation(async (req: any, sessionData: any) => {
        req.session.user = sessionData.user;
        req.session.sessionDetails = sessionData.sessionDetails;
        req.session.pendingVerification = [{ type: verificationType, exp: Date.now() + 60_000, token: '123456' }];
      });
    }

    function makeExistingEmailRegisterReq() {
      return makeReq({
        body: {
          action: 'register',
          csrfToken: 'csrf-token',
          email: 'existing@example.com',
          name: 'Test User',
          password: VALID_PASSWORD,
          tosVersion: 'v1',
        },
      });
    }

    it('sends the existing account notice instead of a verification email for a placeholder (already-registered email) session', async () => {
      mockPlaceholderRegistration('email');
      const req = makeExistingEmailRegisterReq();
      const res = makeRes();
      const next = vi.fn();

      const handler = routeDefinition.callback.controllerFn();
      await handler(req as never, res as never, next);

      expect(next).not.toHaveBeenCalled();
      expect(authServerMocks.handleSignInOrRegistration).toHaveBeenCalledTimes(1);
      expect(authServerMocks.initSession).toHaveBeenCalledTimes(1);
      expect(emailMocks.sendEmailVerification).not.toHaveBeenCalled();
      expect(emailMocks.sendVerificationCode).not.toHaveBeenCalled();
      expect(authServerMocks.claimExistingAccountNotice).toHaveBeenCalledWith('existing@example.com');
      expect(emailMocks.sendExistingAccountSignupNotice).toHaveBeenCalledTimes(1);
      expect(emailMocks.sendExistingAccountSignupNotice).toHaveBeenCalledWith('existing@example.com');
    });

    it('does not send the existing account notice again while the address is within its interval', async () => {
      mockPlaceholderRegistration();
      authServerMocks.claimExistingAccountNotice.mockResolvedValue(false);
      const res = makeRes();
      const next = vi.fn();

      const handler = routeDefinition.callback.controllerFn();
      await handler(makeExistingEmailRegisterReq() as never, res as never, next);

      expect(next).not.toHaveBeenCalled();
      expect(emailMocks.sendExistingAccountSignupNotice).not.toHaveBeenCalled();
      expect(responseHandlerMocks.sendJson).toHaveBeenCalledWith(res, { error: false, redirect: '/auth/verify' });
    });

    it('still sends a placeholder session to verification when the existing account notice fails', async () => {
      mockPlaceholderRegistration();
      emailMocks.sendExistingAccountSignupNotice.mockRejectedValue(new Error('Mailgun unavailable'));
      const res = makeRes();
      const next = vi.fn();

      const handler = routeDefinition.callback.controllerFn();
      await handler(makeExistingEmailRegisterReq() as never, res as never, next);

      expect(next).not.toHaveBeenCalled();
      expect(responseHandlerMocks.sendJson).toHaveBeenCalledWith(res, { error: false, redirect: '/auth/verify' });
    });

    it('sends the existing account notice instead of a 2fa-email verification code for a placeholder session', async () => {
      mockPlaceholderRegistration('2fa-email');
      const req = makeExistingEmailRegisterReq();
      const res = makeRes();
      const next = vi.fn();

      const handler = routeDefinition.callback.controllerFn();
      await handler(req as never, res as never, next);

      expect(next).not.toHaveBeenCalled();
      expect(emailMocks.sendEmailVerification).not.toHaveBeenCalled();
      expect(emailMocks.sendVerificationCode).not.toHaveBeenCalled();
      expect(emailMocks.sendExistingAccountSignupNotice).toHaveBeenCalledWith('existing@example.com');
    });

    it('sends a verification email for a legitimate new-user registration', async () => {
      authServerMocks.handleSignInOrRegistration.mockResolvedValue({
        user: {
          id: 'real-user-id',
          email: 'new@example.com',
          userId: 'userid|real-user-id',
          name: 'Real User',
          emailVerified: false,
          authFactors: [],
          teamMembership: null,
          tosAcceptedVersion: 'v1',
        },
        sessionDetails: undefined,
        isNewUser: true,
        providerType: 'credentials',
        provider: 'credentials',
        mfaEnrollmentRequired: false,
        teamInviteResponse: null,
        verificationRequired: { email: true, twoFactor: [] },
      });
      authServerMocks.initSession.mockImplementation(async (req: any, sessionData: any) => {
        req.session.user = sessionData.user;
        req.session.sessionDetails = sessionData.sessionDetails;
        req.session.pendingVerification = [{ type: 'email', exp: Date.now() + 60_000, token: '123456' }];
      });

      const req = makeReq({
        body: {
          action: 'register',
          csrfToken: 'csrf-token',
          email: 'new@example.com',
          name: 'New User',
          password: VALID_PASSWORD,
          tosVersion: 'v1',
        },
      });
      const res = makeRes();
      const next = vi.fn();

      const handler = routeDefinition.callback.controllerFn();
      await handler(req as never, res as never, next);

      expect(next).not.toHaveBeenCalled();
      expect(emailMocks.sendEmailVerification).toHaveBeenCalledTimes(1);
      expect(emailMocks.sendEmailVerification).toHaveBeenCalledWith('new@example.com', '123456', expect.any(Number));
      expect(emailMocks.sendExistingAccountSignupNotice).not.toHaveBeenCalled();
    });

    it('sends a 2fa-email verification code for a legitimate new-user registration', async () => {
      authServerMocks.handleSignInOrRegistration.mockResolvedValue({
        user: {
          id: 'real-user-id',
          email: 'new@example.com',
          userId: 'userid|real-user-id',
          name: 'Real User',
          emailVerified: false,
          authFactors: [],
          teamMembership: null,
          tosAcceptedVersion: 'v1',
        },
        sessionDetails: undefined,
        isNewUser: true,
        providerType: 'credentials',
        provider: 'credentials',
        mfaEnrollmentRequired: false,
        teamInviteResponse: null,
        verificationRequired: { email: true, twoFactor: [] },
      });
      authServerMocks.initSession.mockImplementation(async (req: any, sessionData: any) => {
        req.session.user = sessionData.user;
        req.session.sessionDetails = sessionData.sessionDetails;
        req.session.pendingVerification = [{ type: '2fa-email', exp: Date.now() + 60_000, token: '123456' }];
      });

      const req = makeReq({
        body: {
          action: 'register',
          csrfToken: 'csrf-token',
          email: 'new@example.com',
          name: 'New User',
          password: VALID_PASSWORD,
          tosVersion: 'v1',
        },
      });
      const res = makeRes();
      const next = vi.fn();

      const handler = routeDefinition.callback.controllerFn();
      await handler(req as never, res as never, next);

      expect(next).not.toHaveBeenCalled();
      expect(emailMocks.sendVerificationCode).toHaveBeenCalledTimes(1);
      expect(emailMocks.sendVerificationCode).toHaveBeenCalledWith('new@example.com', '123456', expect.any(Number));
    });
  });

  describe('resendVerification', () => {
    it('sends the existing account notice instead of a verification email for a placeholder session', async () => {
      const req = makeReq({
        body: { csrfToken: 'csrf-token', type: 'email' },
        session: {
          id: 'session-id',
          destroy: vi.fn(),
          save: vi.fn(),
          user: {
            id: authServerMocks.PLACEHOLDER_USER_ID,
            email: 'existing@example.com',
          },
          sessionDetails: { isTemporary: true },
          pendingVerification: [{ type: 'email', exp: Date.now() + 60_000, token: 'old-token' }],
        },
      });
      const res = makeRes();
      const next = vi.fn();

      const handler = routeDefinition.resendVerification.controllerFn();
      await handler(req as never, res as never, next);
      await vi.waitFor(() => expect(emailMocks.sendExistingAccountSignupNotice).toHaveBeenCalledWith('existing@example.com'));

      expect(next).not.toHaveBeenCalled();
      expect(emailMocks.sendEmailVerification).not.toHaveBeenCalled();
      expect(emailMocks.sendVerificationCode).not.toHaveBeenCalled();
    });

    it('sends the existing account notice instead of a 2fa-email verification code for a placeholder session', async () => {
      const req = makeReq({
        body: { csrfToken: 'csrf-token', type: '2fa-email' },
        session: {
          id: 'session-id',
          destroy: vi.fn(),
          save: vi.fn(),
          user: {
            id: authServerMocks.PLACEHOLDER_USER_ID,
            email: 'existing@example.com',
          },
          sessionDetails: { isTemporary: true },
          pendingVerification: [{ type: '2fa-email', exp: Date.now() + 60_000, token: 'old-token' }],
        },
      });
      const res = makeRes();
      const next = vi.fn();

      const handler = routeDefinition.resendVerification.controllerFn();
      await handler(req as never, res as never, next);
      await vi.waitFor(() => expect(emailMocks.sendExistingAccountSignupNotice).toHaveBeenCalledWith('existing@example.com'));

      expect(next).not.toHaveBeenCalled();
      expect(emailMocks.sendEmailVerification).not.toHaveBeenCalled();
      expect(emailMocks.sendVerificationCode).not.toHaveBeenCalled();
    });

    it.each([
      // Durations come from the mocked constants above
      { type: 'email', expectedMinutes: 24 * 60 },
      { type: '2fa-email', expectedMinutes: 10 },
    ])('gives a re-sent $type code the lifetime stated in its email', async ({ type, expectedMinutes }) => {
      const req = makeReq({
        body: { csrfToken: 'csrf-token', type },
        session: {
          id: 'session-id',
          user: { id: 'real-user-id', email: 'real@example.com' },
          pendingVerification: [{ type, exp: Date.now(), token: 'old-token' }],
        },
      });
      const next = vi.fn();
      const requestedAt = Date.now();

      await routeDefinition.resendVerification.controllerFn()(req as never, makeRes() as never, next);

      expect(next).not.toHaveBeenCalled();
      const [{ exp, token }] = req.session.pendingVerification as { exp: number; token: string }[];
      expect(token).toBe('123456');
      expect(Math.round((exp - requestedAt) / 60_000)).toBe(expectedMinutes);
    });

    it('re-sends a verification email for a real user session', async () => {
      const req = makeReq({
        body: { csrfToken: 'csrf-token', type: 'email' },
        session: {
          id: 'session-id',
          destroy: vi.fn(),
          save: vi.fn(),
          user: {
            id: 'real-user-id',
            email: 'real@example.com',
          },
          sessionDetails: undefined,
          pendingVerification: [{ type: 'email', exp: Date.now() + 60_000, token: 'old-token' }],
        },
      });
      const res = makeRes();
      const next = vi.fn();

      const handler = routeDefinition.resendVerification.controllerFn();
      await handler(req as never, res as never, next);

      expect(next).not.toHaveBeenCalled();
      expect(emailMocks.sendEmailVerification).toHaveBeenCalledTimes(1);
      expect(emailMocks.sendEmailVerification).toHaveBeenCalledWith('real@example.com', '123456', expect.any(Number));
    });

    it('re-sends a 2fa-email verification code for a real user session', async () => {
      const req = makeReq({
        body: { csrfToken: 'csrf-token', type: '2fa-email' },
        session: {
          id: 'session-id',
          destroy: vi.fn(),
          save: vi.fn(),
          user: {
            id: 'real-user-id',
            email: 'real@example.com',
          },
          sessionDetails: undefined,
          pendingVerification: [{ type: '2fa-email', exp: Date.now() + 60_000, token: 'old-token' }],
        },
      });
      const res = makeRes();
      const next = vi.fn();

      const handler = routeDefinition.resendVerification.controllerFn();
      await handler(req as never, res as never, next);

      expect(next).not.toHaveBeenCalled();
      expect(emailMocks.sendVerificationCode).toHaveBeenCalledTimes(1);
      expect(emailMocks.sendVerificationCode).toHaveBeenCalledWith('real@example.com', '123456', expect.any(Number));
    });
  });
});

/**
 * Regression coverage for post-login redirect resolution in the SAML and OIDC callback handlers.
 * These tests pin down: (1) SAML uses RelayState because SameSite=Lax cookies are dropped on the
 * IdP's cross-site POST back to the ACS endpoint, (2) OIDC falls back to the `redirectUrl` cookie
 * when the `returnUrl` cookie is missing (the desktop login interstitial only sets `redirectUrl`),
 * and (3) `normalizeRedirectCandidate` collapses the `/app/app` path that the frontend sometimes
 * emits, so post-login navigation lands on a real route.
 *
 * They also pin down the `lastLoginMethod` cookie, the API half of a cross-app contract with
 * `getLastUsedLoginMethod` in the landing app. Only the callbacks know that SSO actually succeeded,
 * so a change to the cookie name or payload shape here breaks the login form's returning-user view
 * with nothing else to catch it.
 */
describe('auth.controller - SSO callback redirect resolution', () => {
  const TEAM_ID = '550e8400-e29b-41d4-a716-446655440000';
  // Every SAML response in this suite answers the request this browser started from the login page
  const SAML_REQUEST_ID = '_saml-request-1';
  const SAML_REQUEST_COOKIE = `samlRequest=${createSamlRequestCookie('session-secret', {
    requestId: SAML_REQUEST_ID,
    teamId: TEAM_ID,
    origin: 'login-page',
  })}`;

  beforeEach(() => {
    vi.clearAllMocks();
    authServerMocks.getCookieConfig.mockReturnValue({
      csrfToken: { name: 'csrfToken', options: {} },
      doubleCSRFToken: { name: 'doubleCSRFToken', options: {} },
      pkceCodeVerifier: { name: 'pkceCodeVerifier', options: {} },
      state: { name: 'state', options: {} },
      nonce: { name: 'nonce', options: {} },
      linkIdentity: { name: 'linkIdentity', options: {} },
      returnUrl: { name: 'returnUrl', options: {} },
      rememberDevice: { name: 'rememberDevice', options: {} },
      redirectUrl: { name: 'redirectUrl', options: {} },
      teamInviteState: { name: 'teamInviteState', options: {} },
      lastLoginMethod: { name: 'lastLoginMethod', options: {} },
      ssoTeam: { name: 'ssoTeam', options: {} },
      samlRequest: { name: 'samlRequest', options: {} },
    } as never);
    authServerMocks.ensureAuthError.mockImplementation((error: unknown) => error);
    authServerMocks.validateRedirectUrl.mockImplementation((url: string) => url || 'https://client.test');
    authServerMocks.handleSsoLogin.mockResolvedValue({ id: 'sso-user-id', email: 'sso@example.com' } as never);
    authServerMocks.getTeamLoginConfigWithSso.mockResolvedValue({
      loginConfig: {
        ssoEnabled: true,
        ssoProvider: 'SAML',
        samlConfiguration: { attributeMapping: {} },
        oidcConfiguration: { attributeMapping: {} },
      },
    } as never);
    authServerMocks.samlService.validateSamlResponse.mockResolvedValue({} as never);
    authServerMocks.samlService.getAnsweredRequestId.mockReturnValue(SAML_REQUEST_ID);
    authServerMocks.samlService.extractUserInfo.mockReturnValue({ email: 'sso@example.com' } as never);
    authServerMocks.oidcService.validateOidcCallback.mockResolvedValue({
      claims: {},
      idTokenResult: { access_token: 'access-token' },
    } as never);
    authServerMocks.oidcService.extractUserInfo.mockResolvedValue({ email: 'sso@example.com' } as never);
  });

  it('rejects a disabled SAML callback before validating the assertion', async () => {
    authServerMocks.getTeamLoginConfigWithSso.mockResolvedValueOnce({
      loginConfig: { ssoEnabled: false, ssoProvider: 'SAML', samlConfiguration: {} },
    });
    const req = makeReq({ params: { teamId: TEAM_ID }, body: { SAMLResponse: 'fake' } });
    const next = vi.fn();
    await routeDefinition.handleSamlCallback.controllerFn()(req as never, makeRes() as never, next);
    expect(next).toHaveBeenCalledWith(expect.any(authServerMocks.InvalidProvider));
    expect(authServerMocks.samlService.validateSamlResponse).not.toHaveBeenCalled();
  });

  it('rejects an OIDC callback after a provider switch before token exchange', async () => {
    const state = createBoundOauthStateCookie('session-secret', { state: 'state-val', provider: 'oidc', teamId: TEAM_ID });
    const req = makeReq({
      headers: { cookie: `state=${state}; pkceCodeVerifier=pkce; nonce=nonce` },
      params: { teamId: TEAM_ID },
      query: { code: 'code', state: 'state-val' },
    });
    const next = vi.fn();
    await routeDefinition.handleOidcCallback.controllerFn()(req as never, makeRes() as never, next);
    expect(next).toHaveBeenCalledWith(expect.any(authServerMocks.InvalidProvider));
    expect(authServerMocks.oidcService.validateOidcCallback).not.toHaveBeenCalled();
  });

  it('SAML callback: uses RelayState as the post-login returnUrl, taking precedence over cookies', async () => {
    const relayStateUrl = 'https://server.test/desktop-app/auth?foo=bar';
    const req = makeReq({
      headers: {
        cookie: `returnUrl=https://client.test/should-be-ignored; redirectUrl=https://client.test/also-ignored; ${SAML_REQUEST_COOKIE}`,
      },
      params: { teamId: TEAM_ID },
      body: { SAMLResponse: 'fake-saml-response', RelayState: relayStateUrl },
    });
    const res = makeRes();
    const next = vi.fn();

    const handler = routeDefinition.handleSamlCallback.controllerFn();
    await handler(req as never, res as never, next);

    expect(next).not.toHaveBeenCalled();
    expect(authServerMocks.handleSsoLogin).toHaveBeenCalledWith(
      'saml',
      TEAM_ID,
      expect.anything(),
      req,
      teamServiceMocks.revokeSessionsNotAllowedAfterTeamJoin,
    );
    expect(authServerMocks.validateRedirectUrl).toHaveBeenCalledWith(relayStateUrl, expect.any(Array), expect.any(String));
    expect(responseHandlerMocks.redirect).toHaveBeenCalledWith(res, relayStateUrl);
  });

  it('OIDC callback: falls back to the redirectUrl cookie when returnUrl cookie is absent', async () => {
    const desktopReturnUrl = 'https://server.test/desktop-app/auth?os=darwin';
    authServerMocks.getTeamLoginConfigWithSso.mockResolvedValueOnce({
      loginConfig: { ssoEnabled: true, ssoProvider: 'OIDC', oidcConfiguration: { attributeMapping: {} } },
    });
    const boundState = createBoundOauthStateCookie('session-secret', { state: 'state-val', provider: 'oidc', teamId: TEAM_ID });
    const req = makeReq({
      headers: {
        cookie: `state=${boundState}; pkceCodeVerifier=pkce-val; nonce=nonce-val; redirectUrl=${desktopReturnUrl}`,
      },
      params: { teamId: TEAM_ID },
      query: { code: 'auth-code', state: 'state-val' },
      body: {},
    });
    (req as MockRequest & { originalUrl: string }).originalUrl = '/api/auth/sso/oidc/callback?code=auth-code&state=state-val';
    const res = makeRes();
    const next = vi.fn();

    const handler = routeDefinition.handleOidcCallback.controllerFn();
    await handler(req as never, res as never, next);

    expect(next).not.toHaveBeenCalled();
    expect(authServerMocks.handleSsoLogin).toHaveBeenCalledWith(
      'oidc',
      TEAM_ID,
      expect.anything(),
      req,
      teamServiceMocks.revokeSessionsNotAllowedAfterTeamJoin,
    );
    expect(authServerMocks.validateRedirectUrl).toHaveBeenCalledWith(desktopReturnUrl, expect.any(Array), expect.any(String));
    expect(responseHandlerMocks.redirect).toHaveBeenCalledWith(res, desktopReturnUrl);
  });

  it('normalizeRedirectCandidate: collapses /app/app paths from relative redirect candidates', async () => {
    // Drive normalization through the SAML callback by passing a relative RelayState — the helper
    // prefixes it with the client URL, then collapses /app/app to /app before validateRedirectUrl runs.
    const req = makeReq({
      headers: { cookie: SAML_REQUEST_COOKIE },
      params: { teamId: TEAM_ID },
      body: { SAMLResponse: 'fake-saml-response', RelayState: '/app/app/query' },
    });
    const res = makeRes();
    const next = vi.fn();

    const handler = routeDefinition.handleSamlCallback.controllerFn();
    await handler(req as never, res as never, next);

    expect(next).not.toHaveBeenCalled();
    expect(authServerMocks.validateRedirectUrl).toHaveBeenCalledWith(
      'https://client.test/app/query',
      expect.any(Array),
      expect.any(String),
    );
    expect(responseHandlerMocks.redirect).toHaveBeenCalledWith(res, 'https://client.test/app/query');
  });

  describe('when the login still has a step to finish', () => {
    const DESKTOP_RETURN_URL = 'https://server.test/desktop-app/auth?os=darwin';

    function makeSamlReq(session: Record<string, unknown>, relayState?: string) {
      const req = makeReq({
        headers: { cookie: `redirectUrl=https://client.test/from-cookie; ${SAML_REQUEST_COOKIE}` },
        params: { teamId: TEAM_ID },
        body: { SAMLResponse: 'fake-saml-response', RelayState: relayState },
      });
      Object.assign(req.session, session);
      return req;
    }

    function makeOidcReq(session: Record<string, unknown>) {
      authServerMocks.getTeamLoginConfigWithSso.mockResolvedValueOnce({
        loginConfig: { ssoEnabled: true, ssoProvider: 'OIDC', oidcConfiguration: { attributeMapping: {} } },
      });
      const boundState = createBoundOauthStateCookie('session-secret', { state: 'state-val', provider: 'oidc', teamId: TEAM_ID });
      const req = makeReq({
        headers: { cookie: `state=${boundState}; pkceCodeVerifier=pkce-val; nonce=nonce-val; redirectUrl=${DESKTOP_RETURN_URL}` },
        params: { teamId: TEAM_ID },
        query: { code: 'auth-code', state: 'state-val' },
      });
      Object.assign(req.session, session);
      return Object.assign(req, { originalUrl: '/api/auth/sso/oidc/callback?code=auth-code&state=state-val' });
    }

    const pendingSteps = [
      {
        step: 'verification',
        session: { pendingVerification: [{ type: '2fa-email', exp: 0, token: '123456' }] },
        page: '/auth/verify',
      },
      { step: 'authenticator enrollment', session: { pendingMfaEnrollment: { factor: '2fa-otp' } }, page: '/auth/mfa-enroll' },
      { step: 'terms acceptance', session: { pendingTosAcceptance: true }, page: '/auth/accept-terms' },
    ];

    it.each(pendingSteps)('SAML callback: hands the destination over to $step', async ({ session, page }) => {
      const res = makeRes();
      const next = vi.fn();

      await routeDefinition.handleSamlCallback.controllerFn()(makeSamlReq(session, DESKTOP_RETURN_URL) as never, res as never, next);

      expect(next).not.toHaveBeenCalled();
      expect(responseHandlerMocks.redirect).toHaveBeenCalledWith(res, page);
      expect(res.locals.cookies).toMatchObject({ redirectUrl: { value: DESKTOP_RETURN_URL } });
      expect(res.locals.cookies).not.toHaveProperty('redirectUrl.clear');
    });

    it.each(pendingSteps)('OIDC callback: hands the destination over to $step', async ({ session, page }) => {
      const res = makeRes();
      const next = vi.fn();

      await routeDefinition.handleOidcCallback.controllerFn()(makeOidcReq(session) as never, res as never, next);

      expect(next).not.toHaveBeenCalled();
      expect(responseHandlerMocks.redirect).toHaveBeenCalledWith(res, page);
      expect(res.locals.cookies).toMatchObject({ redirectUrl: { value: DESKTOP_RETURN_URL } });
    });

    it('only hands over the validated destination', async () => {
      authServerMocks.validateRedirectUrl.mockReturnValue('https://client.test');
      const res = makeRes();

      await routeDefinition.handleSamlCallback.controllerFn()(
        makeSamlReq(pendingSteps[0].session, 'https://example.com/elsewhere') as never,
        res as never,
        vi.fn(),
      );

      expect(res.locals.cookies).toMatchObject({ redirectUrl: { value: 'https://client.test' } });
    });

    it('still clears the cookie when nothing is pending', async () => {
      const res = makeRes();

      await routeDefinition.handleSamlCallback.controllerFn()(makeSamlReq({}, DESKTOP_RETURN_URL) as never, res as never, vi.fn());

      expect(responseHandlerMocks.redirect).toHaveBeenCalledWith(res, DESKTOP_RETURN_URL);
      expect(res.locals.cookies).toMatchObject({ redirectUrl: { clear: true } });
    });
  });

  it('SAML callback: records the successful SSO login so the login form can offer it again', async () => {
    const req = makeReq({
      headers: { cookie: SAML_REQUEST_COOKIE },
      params: { teamId: TEAM_ID },
      body: { SAMLResponse: 'fake-saml-response', RelayState: 'https://client.test/app' },
    });
    const res = makeRes();
    const next = vi.fn();

    const handler = routeDefinition.handleSamlCallback.controllerFn();
    await handler(req as never, res as never, next);

    expect(next).not.toHaveBeenCalled();
    expect(res.locals.cookies).toEqual(
      expect.objectContaining({
        lastLoginMethod: {
          name: 'lastLoginMethod',
          value: JSON.stringify({ method: 'sso', email: 'sso@example.com' }),
          options: {},
        },
        ssoTeam: { name: 'ssoTeam', value: TEAM_ID, options: {} },
      }),
    );
  });

  it('OIDC callback: records the successful SSO login so the login form can offer it again', async () => {
    authServerMocks.getTeamLoginConfigWithSso.mockResolvedValueOnce({
      loginConfig: { ssoEnabled: true, ssoProvider: 'OIDC', oidcConfiguration: { attributeMapping: {} } },
    });
    const boundState = createBoundOauthStateCookie('session-secret', { state: 'state-val', provider: 'oidc', teamId: TEAM_ID });
    const req = makeReq({
      headers: { cookie: `state=${boundState}; pkceCodeVerifier=pkce-val; nonce=nonce-val` },
      params: { teamId: TEAM_ID },
      query: { code: 'auth-code', state: 'state-val' },
      body: {},
    });
    (req as MockRequest & { originalUrl: string }).originalUrl = '/api/auth/sso/oidc/callback?code=auth-code&state=state-val';
    const res = makeRes();
    const next = vi.fn();

    const handler = routeDefinition.handleOidcCallback.controllerFn();
    await handler(req as never, res as never, next);

    expect(next).not.toHaveBeenCalled();
    expect(res.locals.cookies).toEqual(
      expect.objectContaining({
        lastLoginMethod: {
          name: 'lastLoginMethod',
          value: JSON.stringify({ method: 'sso', email: 'sso@example.com' }),
          options: {},
        },
        ssoTeam: { name: 'ssoTeam', value: TEAM_ID, options: {} },
      }),
    );
  });
});

/**
 * A SAML response is a signed statement about a user, and it says nothing about which browser it was meant for: a
 * member of any team can capture the response for their own account and have another person's browser submit it.
 * These tests pin down that a response only logs a browser in when it answers the request that same browser is
 * waiting on, and that a response nobody asked for (a click on an identity provider tile) is only ever taken as a
 * request to start a login - straight away for a team the browser has logged in to before, otherwise on the login page.
 */
describe('auth.controller - a SAML login is tied to the browser that started it', () => {
  const TEAM_ID = '550e8400-e29b-41d4-a716-446655440000';
  const OTHER_TEAM_ID = '550e8400-e29b-41d4-a716-446655440009';
  const REQUEST_ID = '_request-from-this-browser';
  const IDP_URL = 'https://idp.test/sso?SAMLRequest=encoded';
  const NEW_REQUEST_ID = '_request-started-for-the-tile';
  const SAML_CONFIG = { attributeMapping: {} };

  type Origin = Parameters<typeof createSamlRequestCookie>[1]['origin'];

  function samlRequestCookie({ requestId = REQUEST_ID, teamId = TEAM_ID, origin = 'login-page' as Origin, issuedAt = Date.now() } = {}) {
    return `samlRequest=${createSamlRequestCookie('session-secret', { requestId, teamId, origin, issuedAt })}`;
  }

  function postResponse(cookie: string, body: Record<string, unknown> = {}) {
    const req = makeReq({ headers: { cookie }, params: { teamId: TEAM_ID }, body: { SAMLResponse: 'saml-response', ...body } });
    const res = makeRes();
    const next = vi.fn();
    return routeDefinition.handleSamlCallback
      .controllerFn()(req as never, res as never, next)
      .then(() => ({ req, res, next }));
  }

  function expectNobodyLoggedIn() {
    expect(authServerMocks.handleSsoLogin).not.toHaveBeenCalled();
  }

  beforeEach(() => {
    // The request cookie records when it was issued, so the clock is held still for the values compared below
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.clearAllMocks();
    authServerMocks.ensureAuthError.mockImplementation((error: unknown) => error);
    // Like the real one, an empty candidate falls back to the default the caller passes
    authServerMocks.validateRedirectUrl.mockImplementation((url: string, ...[, defaultUrl]: string[]) => url || defaultUrl);
    authServerMocks.handleSsoLogin.mockResolvedValue({ id: 'sso-user-id', email: 'sso@example.com' } as never);
    authServerMocks.getTeamLoginConfigWithSso.mockResolvedValue({
      loginConfig: { ssoEnabled: true, ssoProvider: 'SAML', samlConfiguration: SAML_CONFIG },
    } as never);
    authServerMocks.samlService.validateSamlResponse.mockResolvedValue({} as never);
    authServerMocks.samlService.extractUserInfo.mockReturnValue({ email: 'sso@example.com' } as never);
    authServerMocks.samlService.getAuthorizationUrl.mockResolvedValue({ url: IDP_URL, requestId: NEW_REQUEST_ID } as never);
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  describe('a response that answers a request', () => {
    beforeEach(() => {
      authServerMocks.samlService.getAnsweredRequestId.mockReturnValue(REQUEST_ID);
    });

    it('logs in the browser that is waiting on that request, and remembers the team for later tile clicks', async () => {
      const { req, res, next } = await postResponse(samlRequestCookie());

      expect(next).not.toHaveBeenCalled();
      expect(authServerMocks.handleSsoLogin).toHaveBeenCalledWith(
        'saml',
        TEAM_ID,
        expect.anything(),
        req,
        teamServiceMocks.revokeSessionsNotAllowedAfterTeamJoin,
      );
      expect(res.locals.cookies).toMatchObject({
        ssoTeam: { name: 'ssoTeam', value: TEAM_ID },
        samlRequest: { name: 'samlRequest', clear: true },
      });
    });

    it.each([
      { scenario: 'is not waiting on any request', cookie: '' },
      { scenario: 'is waiting on a different request', cookie: samlRequestCookie({ requestId: '_another-request' }) },
      { scenario: 'started its request for another team', cookie: samlRequestCookie({ teamId: OTHER_TEAM_ID }) },
      { scenario: 'holds a cookie that we did not issue', cookie: `samlRequest=${REQUEST_ID}` },
    ])('is refused in a browser that $scenario', async ({ cookie }) => {
      const { req, res, next } = await postResponse(cookie);

      expect(next).toHaveBeenCalledExactlyOnceWith(expect.any(authServerMocks.InvalidSession));
      expectNobodyLoggedIn();
      expect(req.session.destroy).toHaveBeenCalled();
      expect(res.locals.cookies).not.toHaveProperty('ssoTeam');
      // The request this browser is waiting on is left for its own response, for example one started in another tab
      expect(res.locals.cookies).not.toHaveProperty('samlRequest');
      expect(responseHandlerMocks.redirect).not.toHaveBeenCalled();
    });

    it('does not count a team the browser has logged in to before as a reason to accept it', async () => {
      const { next } = await postResponse(`ssoTeam=${TEAM_ID}`);

      expect(next).toHaveBeenCalledExactlyOnceWith(expect.any(authServerMocks.InvalidSession));
      expectNobodyLoggedIn();
    });
  });

  describe('a response nobody asked for (an identity provider tile)', () => {
    beforeEach(() => {
      authServerMocks.samlService.getAnsweredRequestId.mockReturnValue(undefined);
    });

    it('starts a login for a team this browser has logged in to before, without logging anyone in', async () => {
      const { res, next } = await postResponse(`ssoTeam=${TEAM_ID}`);

      expect(next).not.toHaveBeenCalled();
      expectNobodyLoggedIn();
      expect(authServerMocks.samlService.getAuthorizationUrl).toHaveBeenCalledExactlyOnceWith(SAML_CONFIG, TEAM_ID, '');
      expect(responseHandlerMocks.redirect).toHaveBeenCalledExactlyOnceWith(res, IDP_URL);
      // The request is remembered as one started for the identity provider, so its answer can log this browser in
      expect(res.locals.cookies).toEqual({
        samlRequest: {
          name: 'samlRequest',
          value: createSamlRequestCookie('session-secret', { requestId: NEW_REQUEST_ID, teamId: TEAM_ID, origin: 'identity-provider' }),
          options: {},
        },
      });
    });

    it('carries the page the tile points at over to the login it starts', async () => {
      await postResponse(`ssoTeam=${TEAM_ID}`, { RelayState: '/app/query' });

      expect(authServerMocks.validateRedirectUrl).toHaveBeenCalledWith('https://client.test/app/query', expect.any(Array), '');
      expect(authServerMocks.samlService.getAuthorizationUrl).toHaveBeenCalledExactlyOnceWith(
        SAML_CONFIG,
        TEAM_ID,
        'https://client.test/app/query',
      );
    });

    it.each([
      { scenario: 'has not logged in to any team', cookie: '' },
      { scenario: 'last logged in to another team', cookie: `ssoTeam=${OTHER_TEAM_ID}` },
    ])('sends a browser that $scenario to the login page to confirm their email address', async ({ cookie }) => {
      const { res, next } = await postResponse(cookie);

      expect(next).not.toHaveBeenCalled();
      expectNobodyLoggedIn();
      expect(authServerMocks.samlService.getAuthorizationUrl).not.toHaveBeenCalled();
      // The email address the identity provider named is filled in, so confirming is one click
      expect(responseHandlerMocks.redirect).toHaveBeenCalledExactlyOnceWith(res, '/auth/login/?method=sso&email=sso%40example.com');
    });

    it('keeps the page the tile points at when the user has to confirm on the login page first', async () => {
      const { res } = await postResponse('', { RelayState: '/app/query' });

      expectNobodyLoggedIn();
      expect(responseHandlerMocks.redirect).toHaveBeenCalledExactlyOnceWith(
        res,
        `/auth/login/?method=sso&email=sso%40example.com&returnUrl=${encodeURIComponent('https://client.test/app/query')}`,
      );
    });

    it.each([
      { scenario: 'names no email address', userInfo: () => ({ email: undefined }) },
      { scenario: 'names something that is not an email address', userInfo: () => ({ email: 'jdoe' }) },
      {
        scenario: 'cannot be read',
        userInfo: () => {
          throw new Error('Email not found in SAML assertion');
        },
      },
    ])('sends the user to the login page without an email address when the response $scenario', async ({ userInfo }) => {
      authServerMocks.samlService.extractUserInfo.mockImplementation(userInfo as never);

      const { res, next } = await postResponse('');

      expect(next).not.toHaveBeenCalled();
      expectNobodyLoggedIn();
      expect(responseHandlerMocks.redirect).toHaveBeenCalledExactlyOnceWith(res, '/auth/login/?method=sso');
    });

    it('still starts a login when the browser abandoned one it began on the login page', async () => {
      const { res } = await postResponse(`ssoTeam=${TEAM_ID}; ${samlRequestCookie({ origin: 'login-page' })}`);

      expectNobodyLoggedIn();
      expect(responseHandlerMocks.redirect).toHaveBeenCalledExactlyOnceWith(res, IDP_URL);
    });

    it('tells a browser that is still waiting on a login page request that the login did not go through', async () => {
      // An identity provider that never signs an InResponseTo looks like this on every login from the login page
      const { res, next } = await postResponse(samlRequestCookie({ origin: 'login-page' }));

      expect(next).not.toHaveBeenCalled();
      expectNobodyLoggedIn();
      expect(responseHandlerMocks.redirect).toHaveBeenCalledExactlyOnceWith(
        res,
        '/auth/login/?method=sso&email=sso%40example.com&error=InvalidSession',
      );
    });

    it('stops instead of going round in circles when the identity provider does not answer the request it was sent', async () => {
      const { res, next } = await postResponse(`ssoTeam=${TEAM_ID}; ${samlRequestCookie({ origin: 'identity-provider' })}`);

      expect(next).not.toHaveBeenCalled();
      expectNobodyLoggedIn();
      expect(authServerMocks.samlService.getAuthorizationUrl).not.toHaveBeenCalled();
      expect(responseHandlerMocks.redirect).toHaveBeenCalledExactlyOnceWith(res, '/auth/login/?method=sso&error=InvalidSession');
      // The tile may simply have been clicked twice: the login that is on its way keeps its request and can finish
      expect(res.locals.cookies ?? {}).not.toHaveProperty('samlRequest');
    });

    it('starts a new login when the one an earlier tile click began was abandoned', async () => {
      const twoMinutesAgo = Date.now() - 2 * 60 * 1000;
      const { res } = await postResponse(
        `ssoTeam=${TEAM_ID}; ${samlRequestCookie({ origin: 'identity-provider', issuedAt: twoMinutesAgo })}`,
      );

      expectNobodyLoggedIn();
      expect(responseHandlerMocks.redirect).toHaveBeenCalledExactlyOnceWith(res, IDP_URL);
    });

    it('leaves a request this browser is waiting on for another team alone', async () => {
      const { res } = await postResponse(samlRequestCookie({ teamId: OTHER_TEAM_ID }));

      expect(res.locals.cookies ?? {}).not.toHaveProperty('samlRequest');
    });
  });

  describe('starting a login from the login page', () => {
    it('remembers the request in the browser that asked for it', async () => {
      authServerMocks.verifyCSRFFromRequestOrThrow.mockResolvedValue(undefined);
      authServerMocks.discoverSsoConfigByDomain.mockResolvedValueOnce({ teamId: TEAM_ID, ssoProvider: 'SAML', ssoEnabled: true } as never);
      const res = makeRes();
      const next = vi.fn();

      await routeDefinition.startSso.controllerFn()(
        makeReq({ body: { csrfToken: 'csrf', email: 'user@example.com' }, query: { returnUrl: '/app/query' } }) as never,
        res as never,
        next,
      );

      expect(next).not.toHaveBeenCalled();
      expect(authServerMocks.samlService.getAuthorizationUrl).toHaveBeenCalledExactlyOnceWith(SAML_CONFIG, TEAM_ID, '/app/query');
      expect(responseHandlerMocks.sendJson).toHaveBeenCalledExactlyOnceWith(res, { redirectUrl: IDP_URL });
      expect(res.locals.cookies).toMatchObject({
        samlRequest: {
          value: createSamlRequestCookie('session-secret', { requestId: NEW_REQUEST_ID, teamId: TEAM_ID, origin: 'login-page' }),
        },
      });
    });
  });

  describe('an identity provider tile that links to the login URL', () => {
    function openLoginUrl(cookie: string) {
      const res = makeRes();
      const next = vi.fn();
      return routeDefinition.initiateSamlLogin
        .controllerFn()(makeReq({ method: 'GET', headers: { cookie }, params: { teamId: TEAM_ID } }) as never, res as never, next)
        .then(() => ({ res, next }));
    }

    it('starts a login for a team this browser has logged in to before', async () => {
      const { res, next } = await openLoginUrl(`ssoTeam=${TEAM_ID}`);

      expect(next).not.toHaveBeenCalled();
      expect(responseHandlerMocks.redirect).toHaveBeenCalledExactlyOnceWith(res, IDP_URL);
      expect(res.locals.cookies).toMatchObject({
        samlRequest: {
          value: createSamlRequestCookie('session-secret', { requestId: NEW_REQUEST_ID, teamId: TEAM_ID, origin: 'identity-provider' }),
        },
      });
    });

    it.each([
      { scenario: 'has not logged in to any team', cookie: '' },
      { scenario: 'last logged in to another team', cookie: `ssoTeam=${OTHER_TEAM_ID}` },
    ])('sends a browser that $scenario to the login page to confirm their email address', async ({ cookie }) => {
      const { res, next } = await openLoginUrl(cookie);

      expect(next).not.toHaveBeenCalled();
      expect(authServerMocks.samlService.getAuthorizationUrl).not.toHaveBeenCalled();
      expect(responseHandlerMocks.redirect).toHaveBeenCalledExactlyOnceWith(res, '/auth/login/?method=sso');
      expect(res.locals.cookies).toEqual({});
    });

    it('is refused for a team that does not log in with SAML', async () => {
      authServerMocks.getTeamLoginConfigWithSso.mockResolvedValueOnce({
        loginConfig: { ssoEnabled: true, ssoProvider: 'OIDC', samlConfiguration: SAML_CONFIG },
      } as never);

      const { next } = await openLoginUrl(`ssoTeam=${TEAM_ID}`);

      expect(next).toHaveBeenCalledExactlyOnceWith(expect.any(authServerMocks.InvalidProvider));
      expect(authServerMocks.samlService.getAuthorizationUrl).not.toHaveBeenCalled();
    });
  });
});

/**
 * Regression coverage for single-use (replay) enforcement on the 2fa-otp verification path. A valid
 * TOTP code is accepted exactly once within its validity window.
 *
 * The record-and-reject mechanism itself lives in verifyTotpCodeOnceOrThrow (auth.service), which
 * shares one replay namespace with step-up re-authentication so a code burned signing in cannot then
 * authorize a sensitive action. What is asserted here is the controller's contract: it delegates for
 * the user and code in hand, and a rejection is treated as a bad-code error.
 */
describe('auth.controller - 2fa-otp single-use replay enforcement', () => {
  const REAL_USER_ID = 'real-user-id';
  const OTP_CODE = '123456';

  function make2faOtpReq() {
    return makeReq({
      body: { csrfToken: 'csrf-token', code: OTP_CODE, type: '2fa-otp' },
      session: {
        id: 'session-id',
        destroy: vi.fn((cb?: (err?: unknown) => void) => cb?.()),
        save: vi.fn((cb?: (err?: unknown) => void) => cb?.()),
        user: { id: REAL_USER_ID, email: 'user@example.com' },
        pendingVerification: [{ type: '2fa-otp', exp: Date.now() + 60_000 }],
        pendingVerificationAttempts: 0,
      },
    });
  }

  beforeEach(() => {
    vi.clearAllMocks();
    authServerMocks.getCookieConfig.mockReturnValue({
      csrfToken: { name: 'csrfToken', options: {} },
      doubleCSRFToken: { name: 'doubleCSRFToken', options: {} },
      pkceCodeVerifier: { name: 'pkceCodeVerifier', options: {} },
      state: { name: 'state', options: {} },
      nonce: { name: 'nonce', options: {} },
      linkIdentity: { name: 'linkIdentity', options: {} },
      returnUrl: { name: 'returnUrl', options: {} },
      rememberDevice: { name: 'rememberDevice', options: {} },
      redirectUrl: { name: 'redirectUrl', options: {} },
      teamInviteState: { name: 'teamInviteState', options: {} },
      lastLoginMethod: { name: 'lastLoginMethod', options: {} },
      ssoTeam: { name: 'ssoTeam', options: {} },
      samlRequest: { name: 'samlRequest', options: {} },
    } as never);
    authServerMocks.ensureAuthError.mockImplementation((error: unknown) => error);
    authServerMocks.validateRedirectUrl.mockImplementation((url: string) => url || 'https://client.test');
    authServerMocks.getTotpAuthenticationFactor.mockResolvedValue({ secret: 'totp-secret' } as never);
    authServerMocks.verify2faTotpOrThrow.mockReturnValue(undefined as never);
    // Default to first-use; the replay test overrides this for a single call.
    authServerMocks.verifyTotpCodeOnceOrThrow.mockResolvedValue(undefined as never);
  });

  it('records successful email MFA for subsequent device token issuance', async () => {
    const req = make2faOtpReq();
    Object.assign(req.body, { type: '2fa-email' });
    req.session.pendingVerification = [{ type: '2fa-email', token: OTP_CODE, exp: Date.now() + 60_000 }];
    const next = vi.fn();
    await routeDefinition.verification.controllerFn()(req as never, makeRes() as never, next);
    expect(next).not.toHaveBeenCalled();
    expect(req.session).toMatchObject({ emailMfaVerified: true });
  });

  it('accepts a valid TOTP code on first use and records it against the replay cache', async () => {
    const req = make2faOtpReq();
    const res = makeRes();
    const next = vi.fn();

    const handler = routeDefinition.verification.controllerFn();
    await handler(req as never, res as never, next);

    expect(next).not.toHaveBeenCalled();
    expect(authServerMocks.verifyTotpCodeOnceOrThrow).toHaveBeenCalledWith(REAL_USER_ID, OTP_CODE);
    expect(responseHandlerMocks.sendJson).toHaveBeenCalledWith(res, { error: false, redirect: 'https://client.test' });
    expect(authServerMocks.createUserActivityFromReq).toHaveBeenCalledWith(
      req,
      res,
      expect.objectContaining({ action: '2FA_VERIFICATION', success: true }),
    );
  });

  it('reserves an account-wide attempt before checking the code and clears the budget on success', async () => {
    const req = make2faOtpReq();
    const res = makeRes();
    const next = vi.fn();

    await routeDefinition.verification.controllerFn()(req as never, res as never, next);

    expect(next).not.toHaveBeenCalled();
    expect(authServerMocks.reserveSecondFactorAttemptOrThrow).toHaveBeenCalledWith(REAL_USER_ID);
    expect(authServerMocks.reserveSecondFactorAttemptOrThrow.mock.invocationCallOrder[0]).toBeLessThan(
      authServerMocks.verifyTotpCodeOnceOrThrow.mock.invocationCallOrder[0],
    );
    expect(authServerMocks.clearSecondFactorAttempts).toHaveBeenCalledWith(REAL_USER_ID);
  });

  it('keeps the account-wide budget charged after a wrong code', async () => {
    authServerMocks.verifyTotpCodeOnceOrThrow.mockRejectedValueOnce(
      new authServerMocks.InvalidVerificationToken('Provided code does not match') as never,
    );
    const req = make2faOtpReq();
    const res = makeRes();
    const next = vi.fn();

    await routeDefinition.verification.controllerFn()(req as never, res as never, next);

    expect(authServerMocks.reserveSecondFactorAttemptOrThrow).toHaveBeenCalledWith(REAL_USER_ID);
    expect(authServerMocks.clearSecondFactorAttempts).not.toHaveBeenCalled();
    expect(next).toHaveBeenCalledWith(expect.any(authServerMocks.InvalidVerificationToken));
  });

  it('refuses to check a code once the account-wide budget is spent, even on a fresh session', async () => {
    authServerMocks.reserveSecondFactorAttemptOrThrow.mockRejectedValueOnce(
      new authServerMocks.TooManyVerificationAttempts('Too many failed verification attempts for this account') as never,
    );
    const req = make2faOtpReq();
    const res = makeRes();
    const next = vi.fn();

    await routeDefinition.verification.controllerFn()(req as never, res as never, next);

    expect(authServerMocks.verifyTotpCodeOnceOrThrow).not.toHaveBeenCalled();
    expect(responseHandlerMocks.sendJson).not.toHaveBeenCalled();
    expect(next).toHaveBeenCalledWith(expect.any(authServerMocks.TooManyVerificationAttempts));
    // The session-scoped counter is untouched: the refusal happened before any code was checked.
    expect(req.session.pendingVerificationAttempts).toBe(0);
    expect(req.session.destroy).not.toHaveBeenCalled();
  });

  it('rejects a replayed TOTP code and charges the attempt', async () => {
    authServerMocks.verifyTotpCodeOnceOrThrow.mockRejectedValueOnce(
      new authServerMocks.InvalidVerificationToken('Provided code has already been used') as never,
    );
    const req = make2faOtpReq();
    const res = makeRes();
    const next = vi.fn();

    const handler = routeDefinition.verification.controllerFn();
    await handler(req as never, res as never, next);

    expect(authServerMocks.verifyTotpCodeOnceOrThrow).toHaveBeenCalledWith(REAL_USER_ID, OTP_CODE);
    expect(responseHandlerMocks.sendJson).not.toHaveBeenCalled();
    expect(next).toHaveBeenCalledTimes(1);
    expect(next.mock.calls[0][0]).toMatchObject({ message: 'Provided code has already been used' });
    // A replay is a bad-code error and must count against the per-session attempt budget.
    expect(req.session.pendingVerificationAttempts).toBe(1);
    expect(authServerMocks.createUserActivityFromReqWithError).toHaveBeenCalledWith(
      req,
      res,
      expect.objectContaining({ message: 'Provided code has already been used' }),
      expect.objectContaining({ action: '2FA_VERIFICATION', success: false }),
    );
  });
});

/**
 * `requestPasswordReset` answers identically no matter what happens internally — that uniformity is
 * the endpoint's anti-enumeration defense. The blocked-domain skip added a new internal branch, so
 * these lock in that it suppresses the send without altering the response the caller observes.
 */
describe('auth.controller - password reset blocked domain handling', () => {
  const BLOCKED_EMAIL = 'someone@mailinator.com';
  const ALLOWED_EMAIL = 'someone@example.com';

  function makePasswordResetReq(email: string) {
    return makeReq({ body: { csrfToken: 'csrf-token', email } });
  }

  beforeEach(() => {
    vi.clearAllMocks();
    authServerMocks.ensureAuthError.mockImplementation((error: unknown) => error);
    authServerMocks.isEmailDomainBlocked.mockResolvedValue(false as never);
    authServerMocks.generatePasswordResetToken.mockResolvedValue({ token: 'reset-token', userId: 'user-id' } as never);
    emailMocks.sendPasswordReset.mockResolvedValue(undefined);
  });

  it('acknowledges a throttled reset without generating a token or sending an email', async () => {
    const res = makeRes();
    Object.assign(res.locals, { emailSendThrottled: true });
    const next = vi.fn();
    await routeDefinition.requestPasswordReset.controllerFn()(makePasswordResetReq(ALLOWED_EMAIL) as never, res as never, next);
    expect(next).not.toHaveBeenCalled();
    expect(responseHandlerMocks.sendJson).toHaveBeenCalledWith(res, { error: false });
    expect(authServerMocks.generatePasswordResetToken).not.toHaveBeenCalled();
    expect(emailMocks.sendPasswordReset).not.toHaveBeenCalled();
  });

  it('does not generate a token or send an email for a blocked domain', async () => {
    authServerMocks.isEmailDomainBlocked.mockResolvedValue(true as never);
    const req = makePasswordResetReq(BLOCKED_EMAIL);
    const res = makeRes();
    const next = vi.fn();

    const handler = routeDefinition.requestPasswordReset.controllerFn();
    await handler(req as never, res as never, next);

    expect(authServerMocks.isEmailDomainBlocked).toHaveBeenCalledWith(BLOCKED_EMAIL);
    expect(authServerMocks.generatePasswordResetToken).not.toHaveBeenCalled();
    expect(emailMocks.sendPasswordReset).not.toHaveBeenCalled();
  });

  it('responds to a blocked domain exactly as it does to an allowed one', async () => {
    const blockedRes = makeRes();
    const allowedRes = makeRes();
    const next = vi.fn();
    const handler = routeDefinition.requestPasswordReset.controllerFn();

    authServerMocks.isEmailDomainBlocked.mockResolvedValue(true as never);
    await handler(makePasswordResetReq(BLOCKED_EMAIL) as never, blockedRes as never, next);
    const blockedResponse = responseHandlerMocks.sendJson.mock.calls.at(-1)?.[1];

    authServerMocks.isEmailDomainBlocked.mockResolvedValue(false as never);
    await handler(makePasswordResetReq(ALLOWED_EMAIL) as never, allowedRes as never, next);
    const allowedResponse = responseHandlerMocks.sendJson.mock.calls.at(-1)?.[1];

    expect(next).not.toHaveBeenCalled();
    expect(blockedResponse).toEqual({ error: false });
    expect(blockedResponse).toEqual(allowedResponse);
  });

  it('records the request as unsuccessful activity without surfacing an error to the caller', async () => {
    authServerMocks.isEmailDomainBlocked.mockResolvedValue(true as never);
    const req = makePasswordResetReq(BLOCKED_EMAIL);
    const res = makeRes();
    const next = vi.fn();

    const handler = routeDefinition.requestPasswordReset.controllerFn();
    await handler(req as never, res as never, next);

    expect(next).not.toHaveBeenCalled();
    expect(authServerMocks.createUserActivityFromReq).toHaveBeenCalledWith(
      req,
      res,
      expect.objectContaining({ action: 'PASSWORD_RESET_REQUEST', email: BLOCKED_EMAIL, success: false }),
    );
  });

  it('still sends the reset email for an allowed domain', async () => {
    const req = makePasswordResetReq(ALLOWED_EMAIL);
    const res = makeRes();
    const next = vi.fn();

    const handler = routeDefinition.requestPasswordReset.controllerFn();
    await handler(req as never, res as never, next);

    expect(next).not.toHaveBeenCalled();
    expect(authServerMocks.generatePasswordResetToken).toHaveBeenCalledWith(ALLOWED_EMAIL);
    expect(emailMocks.sendPasswordReset).toHaveBeenCalledWith(
      ALLOWED_EMAIL,
      'reset-token',
      authServerMocks.PASSWORD_RESET_DURATION_MINUTES,
    );
  });
});

/**
 * Enrolling a required authenticator happens after the login's second factor, never instead of it: a
 * session that still has a pending verification holds only the password, and letting it register an
 * authenticator would hand whoever has that password a second factor of their own. Any non-nullish
 * pendingVerification counts as open, an empty array included, matching checkAuth.
 */
describe('auth.controller - authenticator enrollment waits for the pending second factor', () => {
  const REAL_USER_ID = 'real-user-id';

  function makeEnrollmentReq(sessionOverrides: Record<string, unknown>) {
    return makeReq({
      body: { csrfToken: 'csrf-token', code: '123456' },
      session: {
        id: 'session-id',
        destroy: vi.fn((cb?: (err?: unknown) => void) => cb?.()),
        save: vi.fn((cb?: (err?: unknown) => void) => cb?.()),
        user: { id: REAL_USER_ID, email: 'user@example.com' },
        pendingMfaEnrollment: { factor: '2fa-otp' },
        ...sessionOverrides,
      },
    });
  }

  beforeEach(() => {
    vi.clearAllMocks();
    authServerMocks.ensureAuthError.mockImplementation((error: unknown) => error);
    authServerMocks.validateRedirectUrl.mockImplementation((url: string) => url || 'https://client.test');
    authServerMocks.beginTotpEnrollment.mockResolvedValue({ secretToken: 'secret', imageUri: 'data:image/png;base64,' } as never);
    authServerMocks.consumeTotpEnrollmentOnceOrThrow.mockResolvedValue('secret' as never);
    authServerMocks.createOrUpdateOtpAuthFactor.mockResolvedValue([] as never);
    emailMocks.sendAuthenticationChangeConfirmation.mockResolvedValue(undefined);
  });

  const handlers = [
    ['getOtpEnrollmentData', () => routeDefinition.getOtpEnrollmentData.controllerFn()],
    ['enrollOtpFactor', () => routeDefinition.enrollOtpFactor.controllerFn()],
  ] as const;

  const pendingStates = [
    ['a pending email code', [{ type: '2fa-email', exp: Date.now() + 60_000, token: '123456' }]],
    ['an empty pendingVerification array', []],
  ] as const;

  describe.each(handlers)('%s', (_name, getHandler) => {
    it.each(pendingStates)('returns 403 while the session still has %s', async (_state, pendingVerification) => {
      const req = makeEnrollmentReq({ pendingVerification });
      const res = makeRes();
      const next = vi.fn();

      await getHandler()(req as never, res as never, next);

      expect(res.status).toHaveBeenCalledWith(403);
      expect(next).toHaveBeenCalledWith(expect.any(authServerMocks.InvalidAction));
      expect(authServerMocks.beginTotpEnrollment).not.toHaveBeenCalled();
      expect(authServerMocks.createOrUpdateOtpAuthFactor).not.toHaveBeenCalled();
    });
  });

  it('mints the enrollment secret once the verification has been cleared', async () => {
    const req = makeEnrollmentReq({ pendingVerification: null });
    const res = makeRes();
    const next = vi.fn();

    await routeDefinition.getOtpEnrollmentData.controllerFn()(req as never, res as never, next);

    expect(next).not.toHaveBeenCalled();
    expect(authServerMocks.beginTotpEnrollment).toHaveBeenCalledWith(req.session, REAL_USER_ID);
    expect(responseHandlerMocks.sendJson).toHaveBeenCalledWith(res, expect.objectContaining({ secretToken: 'secret' }));
  });

  it('saves the authenticator once the verification has been cleared', async () => {
    const req = makeEnrollmentReq({ pendingVerification: null });
    const res = makeRes();
    const next = vi.fn();

    await routeDefinition.enrollOtpFactor.controllerFn()(req as never, res as never, next);

    expect(next).not.toHaveBeenCalled();
    expect(authServerMocks.createOrUpdateOtpAuthFactor).toHaveBeenCalledWith(expect.objectContaining({ id: REAL_USER_ID }), 'secret');
    expect(req.session.pendingMfaEnrollment).toBeNull();
    expect(responseHandlerMocks.sendJson).toHaveBeenCalledWith(res, expect.objectContaining({ error: false }));
    expect(emailMocks.sendAuthenticationChangeConfirmation).toHaveBeenCalledExactlyOnceWith(
      'user@example.com',
      'A new 2FA method has been added to your account',
      { heading: 'Authenticator app added' },
    );
  });

  it('completes enrollment even when the confirmation email cannot be sent', async () => {
    emailMocks.sendAuthenticationChangeConfirmation.mockRejectedValue(new Error('Mailgun unavailable'));
    const req = makeEnrollmentReq({ pendingVerification: null });
    const res = makeRes();
    const next = vi.fn();

    await routeDefinition.enrollOtpFactor.controllerFn()(req as never, res as never, next);

    expect(next).not.toHaveBeenCalled();
    expect(responseHandlerMocks.sendJson).toHaveBeenCalledWith(res, expect.objectContaining({ error: false }));
  });
});

/**
 * A member who has to enroll an authenticator confirms an emailed code first. The code leads to enrollment
 * and nothing else: it is always asked for, and it never remembers the device for later logins.
 */
describe('auth.controller - emailed code ahead of a required authenticator enrollment', () => {
  const USER = { id: 'real-user-id', email: 'user@example.com' };
  const DESTINATION = 'https://client.test/desktop-app/auth';

  function makePendingSession(pendingMfaEnrollment: { factor: '2fa-otp' } | undefined) {
    return {
      user: USER,
      provider: 'credentials',
      pendingMfaEnrollment,
      pendingVerification: [{ type: '2fa-email', exp: Date.now() + 60_000, token: '123456' }],
    };
  }

  async function login(pendingMfaEnrollment: { factor: '2fa-otp' } | undefined) {
    authServerMocks.handleSignInOrRegistration.mockResolvedValue({ user: USER, isNewUser: false } as never);
    authServerMocks.initSession.mockImplementation(async (req: any) => {
      Object.assign(req.session, makePendingSession(pendingMfaEnrollment));
    });
    const req = makeReq({
      headers: { cookie: 'rememberDevice=device-1' },
      body: { action: 'login', csrfToken: 'csrf-token', email: USER.email, password: VALID_PASSWORD },
    });
    const res = makeRes();
    const next = vi.fn();
    await routeDefinition.callback.controllerFn()(req as never, res as never, next);
    expect(next).not.toHaveBeenCalled();
    return { req, res };
  }

  async function verifyCode(pendingMfaEnrollment: { factor: '2fa-otp' } | undefined) {
    const req = makeReq({
      headers: { cookie: `redirectUrl=${DESTINATION}` },
      body: { csrfToken: 'csrf-token', code: '123456', type: '2fa-email', rememberDevice: 'true' },
    });
    Object.assign(req.session, makePendingSession(pendingMfaEnrollment));
    const res = makeRes();
    const next = vi.fn();
    await routeDefinition.verification.controllerFn()(req as never, res as never, next);
    expect(next).not.toHaveBeenCalled();
    return { req, res };
  }

  beforeEach(() => {
    vi.clearAllMocks();
    authServerMocks.getProviders.mockReturnValue({ credentials: { type: 'credentials', provider: 'credentials' } } as never);
    authServerMocks.ensureAuthError.mockImplementation((error: unknown) => error);
    authServerMocks.validateRedirectUrl.mockImplementation((url: string) => url || 'https://client.test');
    authServerMocks.hasRememberDeviceRecord.mockResolvedValue(true as never);
    emailMocks.sendVerificationCode.mockResolvedValue(undefined);
  });

  it('confirms a password login once its session is final and before anything is sent', async () => {
    const verifiedCredential = { userId: USER.id, email: USER.email, passwordUpdatedAt: null };
    authServerMocks.handleSignInOrRegistration.mockResolvedValue({ user: USER, isNewUser: false, verifiedCredential } as never);
    authServerMocks.initSession.mockImplementation(async (req: any) => {
      Object.assign(req.session, makePendingSession(undefined));
    });
    // The remembered device clears the pending code, which has to be part of what is stored
    authServerMocks.saveVerifiedPasswordSessionOrThrow.mockImplementationOnce(async (req: any) => {
      expect(req.session.pendingVerification).toBeNull();
      throw new Error('credential changed');
    });
    const req = makeReq({
      headers: { cookie: 'rememberDevice=device-1' },
      body: { action: 'login', csrfToken: 'csrf-token', email: USER.email, password: VALID_PASSWORD },
    });
    const next = vi.fn();

    await routeDefinition.callback.controllerFn()(req as never, makeRes() as never, next);

    expect(authServerMocks.saveVerifiedPasswordSessionOrThrow).toHaveBeenCalledExactlyOnceWith(req, verifiedCredential);
    expect(next).toHaveBeenCalledWith(expect.objectContaining({ message: 'credential changed' }));
    expect(responseHandlerMocks.sendJson).not.toHaveBeenCalled();
    expect(emailMocks.sendVerificationCode).not.toHaveBeenCalled();
  });

  it('sends one code on a remembered device while enrollment is pending', async () => {
    const { req, res } = await login({ factor: '2fa-otp' });

    expect(authServerMocks.hasRememberDeviceRecord).not.toHaveBeenCalled();
    expect(req.session.pendingVerification).toHaveLength(1);
    expect(req.session.pendingMfaEnrollment).toEqual({ factor: '2fa-otp' });
    expect(emailMocks.sendVerificationCode).toHaveBeenCalledExactlyOnceWith(USER.email, '123456', expect.any(Number));
    expect(emailMocks.sendEmailVerification).not.toHaveBeenCalled();
    expect(responseHandlerMocks.sendJson).toHaveBeenCalledWith(res, { error: false, redirect: '/auth/verify' });
  });

  it('sends a social login to the code before enrollment', async () => {
    authServerMocks.getProviders.mockReturnValue({ google: { type: 'oauth', provider: 'google' } } as never);
    authServerMocks.validateCallback.mockResolvedValue({ userInfo: { sub: 'sub', email: USER.email, email_verified: true } } as never);
    authServerMocks.handleSignInOrRegistration.mockResolvedValue({ user: USER, isNewUser: false } as never);
    authServerMocks.initSession.mockImplementation(async (req: any) => {
      Object.assign(req.session, makePendingSession({ factor: '2fa-otp' }), { provider: 'google' });
    });
    const boundState = createBoundOauthStateCookie('session-secret', { state: 'state-value', provider: 'google', teamId: null });
    const req = makeReq({
      method: 'GET',
      headers: { cookie: `pkceCodeVerifier=pkce; state=${boundState}; rememberDevice=device-1` },
      params: { provider: 'google' },
      query: { code: 'auth-code', state: 'state-value' },
    });
    const res = makeRes();
    const next = vi.fn();

    await routeDefinition.callback.controllerFn()(req as never, res as never, next);

    expect(next).not.toHaveBeenCalled();
    expect(emailMocks.sendVerificationCode).toHaveBeenCalledExactlyOnceWith(USER.email, '123456', expect.any(Number));
    expect(responseHandlerMocks.redirect).toHaveBeenCalledExactlyOnceWith(res, '/auth/verify');
  });

  it('still skips the code on a remembered device when no enrollment is pending', async () => {
    const { req, res } = await login(undefined);

    expect(req.session.pendingVerification).toBeNull();
    expect(emailMocks.sendVerificationCode).not.toHaveBeenCalled();
    expect(responseHandlerMocks.sendJson).toHaveBeenCalledWith(res, { error: false, redirect: 'https://client.test' });
  });

  it('continues to enrollment after the code, keeping the destination and not remembering the device', async () => {
    const { req, res } = await verifyCode({ factor: '2fa-otp' });

    expect(req.session.pendingVerification).toBeNull();
    expect(req.session.pendingMfaEnrollment).toEqual({ factor: '2fa-otp' });
    expect(responseHandlerMocks.sendJson).toHaveBeenCalledWith(res, { error: false, redirect: '/auth/mfa-enroll' });
    expect(res.locals.cookies).toMatchObject({ redirectUrl: { value: DESTINATION } });
    expect(authServerMocks.createRememberDevice).not.toHaveBeenCalled();
    expect(res.locals.cookies).not.toHaveProperty('rememberDevice');
  });

  it('remembers the device when asked to and no enrollment is pending', async () => {
    const { res } = await verifyCode(undefined);

    expect(authServerMocks.createRememberDevice).toHaveBeenCalledTimes(1);
    expect(res.locals.cookies).toHaveProperty('rememberDevice');
    expect(responseHandlerMocks.sendJson).toHaveBeenCalledWith(res, { error: false, redirect: DESTINATION });
  });

  it.each([
    ['offers', 'a password login', { provider: 'credentials' }, true],
    ['does not offer', 'a login that must enroll', { provider: 'credentials', pendingMfaEnrollment: { factor: '2fa-otp' } }, false],
    ['does not offer', 'an SSO login', { provider: 'saml' }, false],
  ])('%s to remember the device for %s', async (_offer, _login, session, canRememberDevice) => {
    const req = makeReq({ method: 'GET' });
    Object.assign(req.session, session);
    const res = makeRes();

    await routeDefinition.getSession.controllerFn()(req as never, res as never, vi.fn());

    expect(responseHandlerMocks.sendJson).toHaveBeenCalledWith(res, expect.objectContaining({ canRememberDevice }));
  });
});

describe('auth.controller - OAuth callback identity safeguards', () => {
  const PROVIDER = { type: 'oauth', provider: 'salesforce' };

  function makeOauthReq() {
    const boundState = createBoundOauthStateCookie('session-secret', { state: 'state-value', provider: 'salesforce', teamId: null });
    return makeReq({
      method: 'GET',
      headers: { cookie: `pkceCodeVerifier=pkce; state=${boundState}; nonce=nonce-value` },
      params: { provider: 'salesforce' },
      query: { code: 'auth-code', state: 'state-value' },
    });
  }

  function mockSalesforceUserInfo(overrides: Record<string, unknown> = {}) {
    authServerMocks.validateCallback.mockResolvedValue({
      userInfo: { sub: 'sf-sub', email: 'person@example.com', email_verified: true, name: 'Person', user_type: 'STANDARD', ...overrides },
    } as never);
  }

  beforeEach(() => {
    vi.clearAllMocks();
    authServerMocks.getProviders.mockReturnValue({ salesforce: PROVIDER } as never);
    authServerMocks.ensureAuthError.mockImplementation((error: unknown) => error);
    authServerMocks.validateRedirectUrl.mockImplementation((url: string) => url || 'https://client.test');
    authServerMocks.getCookieConfig.mockReturnValue({
      csrfToken: { name: 'csrfToken', options: {} },
      doubleCSRFToken: { name: 'doubleCSRFToken', options: {} },
      pkceCodeVerifier: { name: 'pkceCodeVerifier', options: {} },
      state: { name: 'state', options: {} },
      nonce: { name: 'nonce', options: {} },
      linkIdentity: { name: 'linkIdentity', options: {} },
      returnUrl: { name: 'returnUrl', options: {} },
      rememberDevice: { name: 'rememberDevice', options: {} },
      redirectUrl: { name: 'redirectUrl', options: {} },
      teamInviteState: { name: 'teamInviteState', options: {} },
      lastLoginMethod: { name: 'lastLoginMethod', options: {} },
      ssoTeam: { name: 'ssoTeam', options: {} },
      samlRequest: { name: 'samlRequest', options: {} },
    } as never);
    emailMocks.sendAuthenticationChangeConfirmation.mockResolvedValue(undefined);
  });

  it('treats an empty nonce cookie as no nonce', async () => {
    mockSalesforceUserInfo();
    const req = makeOauthReq();
    req.headers.cookie = req.headers.cookie?.replace('nonce=nonce-value', 'nonce=');

    await routeDefinition.callback.controllerFn()(req as never, makeRes() as never, vi.fn());

    expect(authServerMocks.validateCallback).toHaveBeenCalledWith('salesforce', expect.anything(), 'pkce', 'state-value', undefined);
  });

  it('rejects a Salesforce sign in from a non-standard user type before touching any account', async () => {
    mockSalesforceUserInfo({ user_type: 'CspLitePortal' });
    const next = vi.fn();

    await routeDefinition.callback.controllerFn()(makeOauthReq() as never, makeRes() as never, next);

    expect(authServerMocks.handleSignInOrRegistration).not.toHaveBeenCalled();
    expect(next).toHaveBeenCalledWith(expect.objectContaining({ message: expect.stringContaining('standard Salesforce users') }));
  });

  // Whether an identity really was inserted (and that a no-op or an ordinary sign in fires nothing) is covered against
  // the real sign-in code in libs/auth/server auth.db.service.credential-changes.spec. These tests cover the wiring:
  // the controller sends the notice from the callback, not from the sign in returning.
  const signInResult = {
    user: { id: 'user-1', email: 'person@example.com' },
    isNewUser: false,
    providerType: 'oauth',
    provider: 'salesforce',
    mfaEnrollmentRequired: false,
    teamInviteResponse: null,
    verificationRequired: { email: false, twoFactor: [] },
  };
  const linkedEvent = { userId: 'user-1', email: 'account-owner@example.com', provider: 'salesforce' };

  function expectLinkNoticeSentTo(email: string) {
    expect(emailMocks.sendAuthenticationChangeConfirmation).toHaveBeenCalledExactlyOnceWith(
      email,
      'Salesforce was linked to your Jetstream account',
      expect.objectContaining({ heading: 'Salesforce sign-in added' }),
    );
  }

  it('emails the account owner when the sign in reports that it inserted a new identity', async () => {
    mockSalesforceUserInfo();
    authServerMocks.handleSignInOrRegistration.mockImplementation((async (payload: { onIdentityLinked?: (event: unknown) => void }) => {
      payload.onIdentityLinked?.(linkedEvent);
      return signInResult;
    }) as never);

    await routeDefinition.callback.controllerFn()(makeOauthReq() as never, makeRes() as never, vi.fn());

    // the account's address from the event, not the address the provider reported
    expectLinkNoticeSentTo('account-owner@example.com');
  });

  it('still emails the account owner when the sign in fails after the identity was inserted', async () => {
    mockSalesforceUserInfo();
    authServerMocks.handleSignInOrRegistration.mockImplementation((async (payload: { onIdentityLinked?: (event: unknown) => void }) => {
      payload.onIdentityLinked?.(linkedEvent);
      throw new Error('a later sign-in step failed');
    }) as never);
    const next = vi.fn();

    await routeDefinition.callback.controllerFn()(makeOauthReq() as never, makeRes() as never, next);

    expectLinkNoticeSentTo('account-owner@example.com');
  });

  it("applies the team's login policy to the user's other sessions when the sign in added them to a team", async () => {
    mockSalesforceUserInfo();
    authServerMocks.handleSignInOrRegistration.mockImplementation((async (payload: {
      onTeamJoined?: (event: unknown) => Promise<void>;
    }) => {
      await payload.onTeamJoined?.({ userId: 'user-1', teamId: 'team-1' });
      return signInResult;
    }) as never);

    await routeDefinition.callback.controllerFn()(makeOauthReq() as never, makeRes() as never, vi.fn());

    expect(teamServiceMocks.revokeSessionsNotAllowedAfterTeamJoin).toHaveBeenCalledExactlyOnceWith({ userId: 'user-1', teamId: 'team-1' });
  });

  it.each([
    { action: 'login', fields: {} },
    { action: 'register', fields: { name: 'Test User', tosVersion: 'v1' } },
  ])('passes the same policy check to a credentials $action', async ({ action, fields }) => {
    authServerMocks.getProviders.mockReturnValue({ credentials: { type: 'credentials', provider: 'credentials' } } as never);
    authServerMocks.handleSignInOrRegistration.mockResolvedValue(signInResult as never);
    const req = makeReq({
      body: { action, csrfToken: 'csrf-token', email: 'user@example.com', password: VALID_PASSWORD, ...fields },
    });

    await routeDefinition.callback.controllerFn()(req as never, makeRes() as never, vi.fn());

    expect(authServerMocks.handleSignInOrRegistration).toHaveBeenCalledWith(
      expect.objectContaining({ action, onTeamJoined: teamServiceMocks.revokeSessionsNotAllowedAfterTeamJoin }),
    );
  });

  it('does not send a link notice for a sign in that inserted no identity', async () => {
    mockSalesforceUserInfo();
    authServerMocks.handleSignInOrRegistration.mockResolvedValue(signInResult as never);

    await routeDefinition.callback.controllerFn()(makeOauthReq() as never, makeRes() as never, vi.fn());

    expect(authServerMocks.handleSignInOrRegistration).toHaveBeenCalledWith(
      expect.objectContaining({ onIdentityLinked: expect.any(Function) }),
    );
    expect(emailMocks.sendAuthenticationChangeConfirmation).not.toHaveBeenCalled();
  });
});

describe('auth.controller - OAuth/OIDC cross-provider and cross-tenant state binding', () => {
  const TEAM_A = '550e8400-e29b-41d4-a716-446655440001';
  const TEAM_B = '550e8400-e29b-41d4-a716-446655440002';

  beforeEach(() => {
    vi.clearAllMocks();
    authServerMocks.getCookieConfig.mockReturnValue({
      csrfToken: { name: 'csrfToken', options: {} },
      doubleCSRFToken: { name: 'doubleCSRFToken', options: {} },
      pkceCodeVerifier: { name: 'pkceCodeVerifier', options: {} },
      state: { name: 'state', options: {} },
      nonce: { name: 'nonce', options: {} },
      linkIdentity: { name: 'linkIdentity', options: {} },
      returnUrl: { name: 'returnUrl', options: {} },
      rememberDevice: { name: 'rememberDevice', options: {} },
      redirectUrl: { name: 'redirectUrl', options: {} },
      teamInviteState: { name: 'teamInviteState', options: {} },
      lastLoginMethod: { name: 'lastLoginMethod', options: {} },
      ssoTeam: { name: 'ssoTeam', options: {} },
      samlRequest: { name: 'samlRequest', options: {} },
    } as never);
    authServerMocks.getProviders.mockReturnValue({
      google: { type: 'oauth', provider: 'google' },
      salesforce: { type: 'oauth', provider: 'salesforce' },
    } as never);
    authServerMocks.ensureAuthError.mockImplementation((error: unknown) => error);
    authServerMocks.validateRedirectUrl.mockImplementation((url: string) => url || 'https://client.test');
    authServerMocks.verifyCSRFFromRequestOrThrow.mockResolvedValue(undefined);
    authServerMocks.getAuthorizationUrl.mockResolvedValue({
      authorizationUrl: new URL('https://accounts.google.com/o/oauth2/v2/auth'),
      code_verifier: 'oauth-pkce',
      state: 'oauth-raw-state',
      nonce: 'oauth-nonce',
    } as never);
    authServerMocks.getTeamLoginConfigWithSso.mockResolvedValue({
      loginConfig: {
        ssoEnabled: true,
        ssoProvider: 'OIDC',
        oidcConfiguration: { attributeMapping: {} },
      },
    } as never);
    authServerMocks.oidcService.getAuthorizationUrl.mockResolvedValue({
      url: 'https://idp.test/authorize',
      codeVerifier: 'oidc-pkce',
      state: 'oidc-raw-state',
      nonce: 'oidc-nonce',
    } as never);
    authServerMocks.oidcService.validateOidcCallback.mockResolvedValue({
      claims: {},
      idTokenResult: { access_token: 'access-token' },
    } as never);
    authServerMocks.oidcService.extractUserInfo.mockResolvedValue({ email: 'sso@example.com' } as never);
    authServerMocks.handleSsoLogin.mockResolvedValue({ id: 'sso-user-id', email: 'sso@example.com' } as never);
  });

  function cookieHeaderFromRes(res: ReturnType<typeof makeRes>): string {
    return Object.values(res.locals.cookies as Record<string, { name: string; value?: string }>)
      .filter((entry) => typeof entry.value === 'string')
      .map((entry) => `${entry.name}=${entry.value}`)
      .join('; ');
  }

  it('rejects OIDC initiate cookies for teamA on /callback/google, /callback/salesforce, and /sso/oidc/teamB/callback', async () => {
    // 1) Initiate OIDC login for teamA and capture emitted cookies
    const initRes = makeRes();
    const initNext = vi.fn();
    await routeDefinition.initiateOidcLogin.controllerFn()(
      makeReq({ method: 'GET', headers: { cookie: `ssoTeam=${TEAM_A}` }, params: { teamId: TEAM_A } }) as never,
      initRes as never,
      initNext,
    );
    expect(initNext).not.toHaveBeenCalled();
    const teamACookies = cookieHeaderFromRes(initRes);

    // 2) Replay against /callback/google -> rejected
    const googleNext = vi.fn();
    await routeDefinition.callback.controllerFn()(
      makeReq({
        method: 'GET',
        headers: { cookie: teamACookies },
        params: { provider: 'google' },
        query: { code: 'auth-code', state: 'oidc-raw-state' },
      }) as never,
      makeRes() as never,
      googleNext,
    );
    expect(googleNext).toHaveBeenCalledWith(expect.any(authServerMocks.InvalidSession));
    expect(authServerMocks.validateCallback).not.toHaveBeenCalled();

    // 3) Replay against /callback/salesforce -> rejected
    const sfNext = vi.fn();
    await routeDefinition.callback.controllerFn()(
      makeReq({
        method: 'GET',
        headers: { cookie: teamACookies },
        params: { provider: 'salesforce' },
        query: { code: 'auth-code', state: 'oidc-raw-state' },
      }) as never,
      makeRes() as never,
      sfNext,
    );
    expect(sfNext).toHaveBeenCalledWith(expect.any(authServerMocks.InvalidSession));
    expect(authServerMocks.validateCallback).not.toHaveBeenCalled();

    // 4) Replay against /sso/oidc/teamB/callback -> rejected
    const teamBReq = makeReq({
      method: 'GET',
      headers: { cookie: teamACookies },
      params: { teamId: TEAM_B },
      query: { code: 'auth-code', state: 'oidc-raw-state' },
    }) as MockRequest & { originalUrl: string };
    teamBReq.originalUrl = `/api/auth/sso/oidc/${TEAM_B}/callback?code=auth-code&state=oidc-raw-state`;
    const teamBNext = vi.fn();
    await routeDefinition.handleOidcCallback.controllerFn()(teamBReq as never, makeRes() as never, teamBNext);
    expect(teamBNext).toHaveBeenCalledWith(expect.any(authServerMocks.InvalidSession));
    expect(authServerMocks.oidcService.validateOidcCallback).not.toHaveBeenCalled();

    // 5) Legitimate callback for teamA succeeds and passes the raw state to validateOidcCallback
    const teamAReq = makeReq({
      method: 'GET',
      headers: { cookie: teamACookies },
      params: { teamId: TEAM_A },
      query: { code: 'auth-code', state: 'oidc-raw-state' },
    }) as MockRequest & { originalUrl: string };
    teamAReq.originalUrl = `/api/auth/sso/oidc/${TEAM_A}/callback?code=auth-code&state=oidc-raw-state`;
    const teamANext = vi.fn();
    await routeDefinition.handleOidcCallback.controllerFn()(teamAReq as never, makeRes() as never, teamANext);
    expect(teamANext).not.toHaveBeenCalled();
    expect(authServerMocks.oidcService.validateOidcCallback).toHaveBeenCalledWith(
      expect.anything(),
      TEAM_A,
      expect.any(URL),
      'oidc-raw-state',
      'oidc-pkce',
      'oidc-nonce',
    );
  });

  it('rejects Google signin cookies on /callback/salesforce and /sso/oidc/teamA/callback', async () => {
    const signinRes = makeRes();
    const signinNext = vi.fn();
    await routeDefinition.signin.controllerFn()(
      makeReq({
        method: 'POST',
        params: { provider: 'google' },
        body: { csrfToken: 'csrf', callbackUrl: 'https://server.test/api/auth/callback/google' },
      }) as never,
      signinRes as never,
      signinNext,
    );
    expect(signinNext).not.toHaveBeenCalled();
    const googleCookies = cookieHeaderFromRes(signinRes);

    // Replay against /callback/salesforce -> rejected
    const sfNext = vi.fn();
    await routeDefinition.callback.controllerFn()(
      makeReq({
        method: 'GET',
        headers: { cookie: googleCookies },
        params: { provider: 'salesforce' },
        query: { code: 'auth-code', state: 'oauth-raw-state' },
      }) as never,
      makeRes() as never,
      sfNext,
    );
    expect(sfNext).toHaveBeenCalledWith(expect.any(authServerMocks.InvalidSession));
    expect(authServerMocks.validateCallback).not.toHaveBeenCalled();

    // Replay against /sso/oidc/teamA/callback -> rejected
    const oidcReq = makeReq({
      method: 'GET',
      headers: { cookie: googleCookies },
      params: { teamId: TEAM_A },
      query: { code: 'auth-code', state: 'oauth-raw-state' },
    }) as MockRequest & { originalUrl: string };
    oidcReq.originalUrl = `/api/auth/sso/oidc/${TEAM_A}/callback?code=auth-code&state=oauth-raw-state`;
    const oidcNext = vi.fn();
    await routeDefinition.handleOidcCallback.controllerFn()(oidcReq as never, makeRes() as never, oidcNext);
    expect(oidcNext).toHaveBeenCalledWith(expect.any(authServerMocks.InvalidSession));
    expect(authServerMocks.oidcService.validateOidcCallback).not.toHaveBeenCalled();
  });

  it('rejects startSso OIDC cookies for teamA on /callback/google and /sso/oidc/teamB/callback', async () => {
    authServerMocks.discoverSsoConfigByDomain.mockResolvedValueOnce({
      teamId: TEAM_A,
      ssoProvider: 'OIDC',
      ssoEnabled: true,
      ssoBypassEnabled: false,
      ssoBypassEnabledRoles: [],
    } as never);

    const startRes = makeRes();
    const startNext = vi.fn();
    await routeDefinition.startSso.controllerFn()(
      makeReq({
        method: 'POST',
        body: { csrfToken: 'csrf', email: 'user@example.com' },
      }) as never,
      startRes as never,
      startNext,
    );
    expect(startNext).not.toHaveBeenCalled();
    const startCookies = cookieHeaderFromRes(startRes);

    // Replay against /callback/google -> rejected
    const googleNext = vi.fn();
    await routeDefinition.callback.controllerFn()(
      makeReq({
        method: 'GET',
        headers: { cookie: startCookies },
        params: { provider: 'google' },
        query: { code: 'auth-code', state: 'oidc-raw-state' },
      }) as never,
      makeRes() as never,
      googleNext,
    );
    expect(googleNext).toHaveBeenCalledWith(expect.any(authServerMocks.InvalidSession));
    expect(authServerMocks.validateCallback).not.toHaveBeenCalled();

    // Replay against /sso/oidc/teamB/callback -> rejected
    const teamBReq = makeReq({
      method: 'GET',
      headers: { cookie: startCookies },
      params: { teamId: TEAM_B },
      query: { code: 'auth-code', state: 'oidc-raw-state' },
    }) as MockRequest & { originalUrl: string };
    teamBReq.originalUrl = `/api/auth/sso/oidc/${TEAM_B}/callback?code=auth-code&state=oidc-raw-state`;
    const teamBNext = vi.fn();
    await routeDefinition.handleOidcCallback.controllerFn()(teamBReq as never, makeRes() as never, teamBNext);
    expect(teamBNext).toHaveBeenCalledWith(expect.any(authServerMocks.InvalidSession));
    expect(authServerMocks.oidcService.validateOidcCallback).not.toHaveBeenCalled();
  });

  it('rejects unbound raw state cookies on both OAuth and OIDC callbacks', async () => {
    const oauthNext = vi.fn();
    await routeDefinition.callback.controllerFn()(
      makeReq({
        method: 'GET',
        headers: { cookie: 'pkceCodeVerifier=pkce; state=raw-unbound-state; nonce=nonce' },
        params: { provider: 'google' },
        query: { code: 'auth-code', state: 'raw-unbound-state' },
      }) as never,
      makeRes() as never,
      oauthNext,
    );
    expect(oauthNext).toHaveBeenCalledWith(expect.any(authServerMocks.InvalidSession));
    expect(authServerMocks.validateCallback).not.toHaveBeenCalled();

    const oidcReq = makeReq({
      method: 'GET',
      headers: { cookie: 'pkceCodeVerifier=pkce; state=raw-unbound-state; nonce=nonce' },
      params: { teamId: TEAM_A },
      query: { code: 'auth-code', state: 'raw-unbound-state' },
    }) as MockRequest & { originalUrl: string };
    oidcReq.originalUrl = `/api/auth/sso/oidc/${TEAM_A}/callback?code=auth-code&state=raw-unbound-state`;
    const oidcNext = vi.fn();
    await routeDefinition.handleOidcCallback.controllerFn()(oidcReq as never, makeRes() as never, oidcNext);
    expect(oidcNext).toHaveBeenCalledWith(expect.any(authServerMocks.InvalidSession));
    expect(authServerMocks.oidcService.validateOidcCallback).not.toHaveBeenCalled();
  });

  it.each([
    { scenario: 'has not logged in to any team', headers: { cookie: '' } },
    { scenario: 'last logged in to another team', headers: { cookie: `ssoTeam=${TEAM_B}` } },
  ])('sends a tile click to the login page when the browser $scenario', async ({ headers }) => {
    const res = makeRes();
    const next = vi.fn();

    await routeDefinition.initiateOidcLogin.controllerFn()(
      makeReq({ method: 'GET', headers, params: { teamId: TEAM_A } }) as never,
      res as never,
      next,
    );

    expect(next).not.toHaveBeenCalled();
    expect(responseHandlerMocks.redirect).toHaveBeenCalledExactlyOnceWith(res, '/auth/login/?method=sso');
    expect(authServerMocks.oidcService.getAuthorizationUrl).not.toHaveBeenCalled();
    expect(res.locals.cookies).toEqual({});
  });

  it.each([
    { scenario: 'an email address', loginHint: 'user@example.com', expected: '/auth/login/?method=sso&email=user%40example.com' },
    { scenario: 'a username that is not an email address', loginHint: 'jdoe', expected: '/auth/login/?method=sso' },
  ])('fills in the login page from a tile click that names $scenario', async ({ loginHint, expected }) => {
    const res = makeRes();
    const next = vi.fn();

    await routeDefinition.initiateOidcLogin.controllerFn()(
      makeReq({ method: 'GET', params: { teamId: TEAM_A }, query: { iss: 'https://idp.test', login_hint: loginHint } }) as never,
      res as never,
      next,
    );

    expect(next).not.toHaveBeenCalled();
    expect(responseHandlerMocks.redirect).toHaveBeenCalledExactlyOnceWith(res, expected);
    expect(authServerMocks.oidcService.getAuthorizationUrl).not.toHaveBeenCalled();
  });

  it('starts the login straight from a tile once the browser has logged in to that team', async () => {
    const res = makeRes();

    await routeDefinition.initiateOidcLogin.controllerFn()(
      makeReq({ method: 'GET', headers: { cookie: `ssoTeam=${TEAM_A}` }, params: { teamId: TEAM_A } }) as never,
      res as never,
      vi.fn(),
    );

    expect(responseHandlerMocks.redirect).toHaveBeenCalledExactlyOnceWith(res, 'https://idp.test/authorize');
  });

  it('rejects initiateOidcLogin when team active ssoProvider is not OIDC', async () => {
    authServerMocks.getTeamLoginConfigWithSso.mockResolvedValueOnce({
      loginConfig: { ssoEnabled: true, ssoProvider: 'SAML', oidcConfiguration: { attributeMapping: {} } },
    });
    const next = vi.fn();

    await routeDefinition.initiateOidcLogin.controllerFn()(
      makeReq({ method: 'GET', params: { teamId: TEAM_A } }) as never,
      makeRes() as never,
      next,
    );

    expect(next).toHaveBeenCalledWith(expect.any(authServerMocks.InvalidProvider));
    expect(authServerMocks.oidcService.getAuthorizationUrl).not.toHaveBeenCalled();
  });

  it('does not expose dead unmounted verifyEmailViaLink handler on routeDefinition', () => {
    expect('verifyEmailViaLink' in routeDefinition).toBe(false);
  });
});

describe('auth.controller - password reset completion', () => {
  function makeResetReq() {
    return makeReq({ body: { csrfToken: 'csrf-token', email: 'user@example.com', password: VALID_PASSWORD, token: RESET_TOKEN } });
  }
  const RESET_TOKEN = '550e8400-e29b-41d4-a716-446655440000';

  beforeEach(() => {
    vi.clearAllMocks();
    authServerMocks.ensureAuthError.mockImplementation((error: unknown) => error);
    authServerMocks.resetUserPassword.mockResolvedValue('real-user-id');
  });

  it('reports success when the confirmation email cannot be sent, because the password is already changed', async () => {
    emailMocks.sendAuthenticationChangeConfirmation.mockRejectedValue(new Error('Mailgun unavailable'));
    const req = makeResetReq();
    const res = makeRes();
    const next = vi.fn();

    await routeDefinition.validatePasswordReset.controllerFn()(req as never, res as never, next);

    expect(emailMocks.sendAuthenticationChangeConfirmation).toHaveBeenCalledTimes(1);
    expect(next).not.toHaveBeenCalled();
    expect(responseHandlerMocks.sendJson).toHaveBeenCalledWith(res, { error: false });
    expect(authServerMocks.createUserActivityFromReq).toHaveBeenCalledWith(
      req,
      res,
      expect.objectContaining({ action: 'PASSWORD_RESET_COMPLETION', success: true }),
    );
  });

  it('reports a failure and sends no confirmation when the reset itself is refused', async () => {
    const error = new Error('Invalid or expired reset token');
    authServerMocks.resetUserPassword.mockRejectedValue(error);
    const next = vi.fn();

    await routeDefinition.validatePasswordReset.controllerFn()(makeResetReq() as never, makeRes() as never, next);

    expect(next).toHaveBeenCalledWith(error);
    expect(emailMocks.sendAuthenticationChangeConfirmation).not.toHaveBeenCalled();
  });
});
