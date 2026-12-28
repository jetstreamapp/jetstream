/**
 * Regression coverage for session revocation on identity unlink. When a user unlinks an
 * OAuth identity we must revoke sessions/tokens that were authenticated via that exact
 * (provider, providerAccountId) pair — so an attacker whose foothold is an OAuth-minted
 * session loses access. Sessions authenticated by other means (password, other providers,
 * or other accounts of the same provider) must remain intact. Identity removal and session
 * revocation happen atomically inside removeIdentityFromUser, so the controller only needs
 * to forward the current session id.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { cancelAllSubscriptions } from '../../services/stripe.service';
import { UserFacingError } from '../../utils/error-handler';
import { sendJson } from '../../utils/response.handlers';
import { routeDefinition } from '../user.controller';

const emailMocks = vi.hoisted(() => ({
  sendAuthenticationChangeConfirmation: vi.fn(),
  sendGoodbyeEmail: vi.fn(),
  sendInternalAccountDeletionEmail: vi.fn(),
  sendPasswordReset: vi.fn(),
}));

const authServerMocks = vi.hoisted(() => {
  class AuthError extends Error {
    type = 'auth_error';
  }
  class InvalidVerificationToken extends AuthError {}

  return {
    AuthError,
    InvalidVerificationToken,
    PASSWORD_RESET_DURATION_MINUTES: 30,
    clearOauthCookies: vi.fn(),
    createOrUpdateOtpAuthFactor: vi.fn(),
    createUserActivityFromReq: vi.fn(),
    createUserActivityFromReqWithError: vi.fn(),
    deleteAuthFactor: vi.fn(),
    beginTotpEnrollment: vi.fn(),
    checkMfaActionAllowedOrThrow: vi.fn(),
    consumeTotpEnrollmentOnceOrThrow: vi.fn(),
    notifySessionsRevoked: vi.fn(),
    generatePasswordResetToken: vi.fn(),
    getAllSessions: vi.fn(),
    getApiAddressFromReq: vi.fn(() => '127.0.0.1'),
    getAuthorizationUrl: vi.fn(),
    getCookieConfig: vi.fn(() => ({})),
    getLoginConfiguration: vi.fn(),
    isPasswordLoginAllowedForUser: vi.fn(),
    removeIdentityFromUser: vi.fn(),
    removePasswordFromUser: vi.fn(),
    revokeAllUserSessions: vi.fn(),
    revokeExternalSession: vi.fn(),
    revokeUserSession: vi.fn(),
    setPasswordForUser: vi.fn(),
    toggleEnableDisableAuthFactor: vi.fn(),
    verify2faTotpOrThrow: vi.fn(),
  };
});

const userDbMocks = vi.hoisted(() => ({
  findIdByUserIdUserFacing: vi.fn(),
  findUserWithIdentitiesById: vi.fn(),
  findByIdWithSubscriptions: vi.fn(),
  findActiveTeamIdForUser: vi.fn(),
  hasTeamMembership: vi.fn(),
  deleteUserAndAllRelatedData: vi.fn(),
  updateUser: vi.fn(),
}));

vi.mock('@jetstream/api-config', () => ({
  ENV: {
    JETSTREAM_SERVER_URL: 'https://server.test',
    JETSTREAM_CLIENT_URL: 'https://client.test',
    USE_SECURE_COOKIES: false,
    STRIPE_BILLING_PORTAL_LINK: 'https://billing.test',
    ENVIRONMENT: 'test',
    CI: false,
  },
  logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
  getLogger: () => ({ trace: vi.fn(), debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() }),
  prisma: {},
  errorTracker: { error: vi.fn(), warn: vi.fn(), critical: vi.fn(), info: vi.fn() },
}));

vi.mock('@jetstream/auth/server', () => authServerMocks);

vi.mock('@jetstream/email', () => emailMocks);

vi.mock('@jetstream/prisma', () => ({
  isPrismaError: () => false,
  Prisma: {
    PrismaClientKnownRequestError: class extends Error {},
    PrismaClientUnknownRequestError: class extends Error {},
    PrismaClientValidationError: class extends Error {},
  },
  toTypedPrismaError: () => ({ code: undefined }),
}));

vi.mock('../../db/user.db', () => userDbMocks);

vi.mock('../../db/salesforce-org.db', () => ({
  findByUniqueId_UNSAFE: vi.fn(),
  updateOrg_UNSAFE: vi.fn(),
}));

vi.mock('../../services/stripe.service', () => ({
  cancelAllSubscriptions: vi.fn(),
}));

vi.mock('../../utils/response.handlers', () => ({
  redirect: vi.fn(),
  sendJson: vi.fn(),
  setCsrfCookie: vi.fn(),
  sendHtml: vi.fn(),
  setCookieHeaders: vi.fn(),
}));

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
};

function makeReq(overrides: Partial<MockRequest> = {}): MockRequest {
  return {
    method: 'DELETE',
    headers: { cookie: '' },
    params: {},
    query: {},
    body: {},
    session: {
      id: 'current-session-id',
      user: { id: 'user-id', email: 'user@example.com' },
      destroy: vi.fn((cb?: (err?: unknown) => void) => cb?.()),
      save: vi.fn((cb?: (err?: unknown) => void) => cb?.()),
    },
    get: vi.fn(() => undefined),
    log: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
    ip: '127.0.0.1',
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

describe('user.controller - unlinkIdentity', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    authServerMocks.removeIdentityFromUser.mockResolvedValue(undefined);
    userDbMocks.findUserWithIdentitiesById.mockResolvedValue({
      id: 'user-id',
      email: 'user@example.com',
      identities: [],
    });
    emailMocks.sendAuthenticationChangeConfirmation.mockResolvedValue(undefined);
  });

  it('forwards the current session id so removeIdentityFromUser can revoke identity-scoped sessions atomically', async () => {
    const req = makeReq({
      query: { provider: 'google', providerAccountId: 'google-account-123' },
    });
    const res = makeRes();
    const next = vi.fn();

    const handler = routeDefinition.unlinkIdentity.controllerFn();
    await handler(req as never, res as never, next);

    expect(next).not.toHaveBeenCalled();
    expect(authServerMocks.removeIdentityFromUser).toHaveBeenCalledTimes(1);
    expect(authServerMocks.removeIdentityFromUser).toHaveBeenCalledWith('user-id', 'google', 'google-account-123', 'current-session-id');
    // revokeAllUserSessions (the full-nuke variant) must NOT fire on identity unlink.
    expect(authServerMocks.revokeAllUserSessions).not.toHaveBeenCalled();
  });

  it('does not fetch or return the updated profile if identity removal fails', async () => {
    authServerMocks.removeIdentityFromUser.mockRejectedValue(new Error('tx failed'));

    const req = makeReq({
      query: { provider: 'salesforce', providerAccountId: 'sfdc-account-456' },
    });
    const res = makeRes();
    const next = vi.fn();

    const handler = routeDefinition.unlinkIdentity.controllerFn();
    await handler(req as never, res as never, next);

    expect(authServerMocks.removeIdentityFromUser).toHaveBeenCalledTimes(1);
    expect(userDbMocks.findUserWithIdentitiesById).not.toHaveBeenCalled();
    expect(next).toHaveBeenCalledTimes(1);
    expect(next.mock.calls[0][0]).toBeInstanceOf(Error);
  });

  it('forwards the exact providerAccountId from the request verbatim to the auth layer', async () => {
    const req = makeReq({
      query: { provider: 'google', providerAccountId: 'google-account-A' },
    });
    const res = makeRes();
    const next = vi.fn();

    const handler = routeDefinition.unlinkIdentity.controllerFn();
    await handler(req as never, res as never, next);

    expect(authServerMocks.removeIdentityFromUser).toHaveBeenCalledTimes(1);
    const [passedUserId, passedProvider, passedProviderAccountId] = authServerMocks.removeIdentityFromUser.mock.calls[0];
    expect(passedUserId).toBe('user-id');
    expect(passedProvider).toBe('google');
    expect(passedProviderAccountId).toBe('google-account-A');
  });
});

describe('user.controller - deletePassword', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    userDbMocks.findUserWithIdentitiesById.mockResolvedValue({
      id: 'user-id',
      email: 'user@example.com',
      identities: [],
    });
    emailMocks.sendAuthenticationChangeConfirmation.mockResolvedValue(undefined);
  });

  it('fails without side effects when the password cannot be removed', async () => {
    authServerMocks.removePasswordFromUser.mockResolvedValue({
      error: new Error('Your password cannot be removed without an alternative login method, such as a social provider'),
    });

    const req = makeReq();
    const res = makeRes();
    const next = vi.fn();

    const handler = routeDefinition.deletePassword.controllerFn();
    await handler(req as never, res as never, next);

    expect(authServerMocks.removePasswordFromUser).toHaveBeenCalledWith('user-id');
    expect(next).toHaveBeenCalledTimes(1);
    expect(next.mock.calls[0][0]).toBeInstanceOf(UserFacingError);
    expect(next.mock.calls[0][0].message).toBe(
      'Your password cannot be removed without an alternative login method, such as a social provider',
    );
    expect(authServerMocks.revokeAllUserSessions).not.toHaveBeenCalled();
    expect(emailMocks.sendAuthenticationChangeConfirmation).not.toHaveBeenCalled();
    expect(authServerMocks.createUserActivityFromReq).not.toHaveBeenCalled();
    expect(sendJson).not.toHaveBeenCalled();
  });

  it('revokes other sessions and notifies the user when the password is removed', async () => {
    authServerMocks.removePasswordFromUser.mockResolvedValue({ id: 'user-id' });

    const req = makeReq();
    const res = makeRes();
    const next = vi.fn();

    const handler = routeDefinition.deletePassword.controllerFn();
    await handler(req as never, res as never, next);

    expect(next).not.toHaveBeenCalled();
    expect(authServerMocks.revokeAllUserSessions).toHaveBeenCalledWith('user-id', 'current-session-id');
    expect(emailMocks.sendAuthenticationChangeConfirmation).toHaveBeenCalledTimes(1);
    expect(authServerMocks.createUserActivityFromReq).toHaveBeenCalledWith(
      req,
      res,
      expect.objectContaining({ action: 'PASSWORD_REMOVE', success: true }),
    );
  });
});

describe('user.controller - initPassword', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    userDbMocks.findUserWithIdentitiesById.mockResolvedValue({
      id: 'user-id',
      email: 'user@example.com',
      identities: [],
    });
    emailMocks.sendAuthenticationChangeConfirmation.mockResolvedValue(undefined);
  });

  it('fails without side effects when the password cannot be set', async () => {
    authServerMocks.setPasswordForUser.mockResolvedValue({
      error: new Error('Cannot set password when already set, you must go through the password reset flow'),
    });

    const req = makeReq({ method: 'POST', body: { password: 'a-Valid-passw0rd!' } });
    const res = makeRes();
    const next = vi.fn();

    const handler = routeDefinition.initPassword.controllerFn();
    await handler(req as never, res as never, next);

    expect(next).toHaveBeenCalledTimes(1);
    expect(next.mock.calls[0][0]).toBeInstanceOf(UserFacingError);
    expect(authServerMocks.revokeAllUserSessions).not.toHaveBeenCalled();
    expect(emailMocks.sendAuthenticationChangeConfirmation).not.toHaveBeenCalled();
    expect(authServerMocks.createUserActivityFromReq).not.toHaveBeenCalled();
    expect(sendJson).not.toHaveBeenCalled();
  });

  it('revokes other sessions and notifies the user when a password is set', async () => {
    authServerMocks.setPasswordForUser.mockResolvedValue({ id: 'user-id' });

    const req = makeReq({ method: 'POST', body: { password: 'a-Valid-passw0rd!' } });
    const res = makeRes();
    const next = vi.fn();

    const handler = routeDefinition.initPassword.controllerFn();
    await handler(req as never, res as never, next);

    expect(next).not.toHaveBeenCalled();
    expect(authServerMocks.setPasswordForUser).toHaveBeenCalledWith('user-id', 'a-Valid-passw0rd!', 'current-session-id');
    expect(emailMocks.sendAuthenticationChangeConfirmation).toHaveBeenCalledWith(
      'user@example.com',
      'A password has been added to your account',
      expect.objectContaining({ heading: expect.any(String) }),
    );
    expect(authServerMocks.createUserActivityFromReq).toHaveBeenCalledWith(
      req,
      res,
      expect.objectContaining({ action: 'PASSWORD_SET', success: true }),
    );
  });

  it('still succeeds when the confirmation email cannot be sent', async () => {
    authServerMocks.setPasswordForUser.mockResolvedValue({ id: 'user-id' });
    emailMocks.sendAuthenticationChangeConfirmation.mockRejectedValue(new Error('mail provider unavailable'));

    const req = makeReq({ method: 'POST', body: { password: 'a-Valid-passw0rd!' } });
    const res = makeRes();
    const next = vi.fn();

    await routeDefinition.initPassword.controllerFn()(req as never, res as never, next);

    // The password was set, so the client must not be told the request failed
    expect(next).not.toHaveBeenCalled();
    expect(sendJson).toHaveBeenCalledWith(res, expect.objectContaining({ id: 'user-id' }));
    expect(authServerMocks.createUserActivityFromReq).toHaveBeenCalledWith(
      req,
      res,
      expect.objectContaining({ action: 'PASSWORD_SET', success: true }),
    );
  });
});

describe('deleteAccount billing cleanup', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    userDbMocks.hasTeamMembership.mockResolvedValue(false);
    userDbMocks.findByIdWithSubscriptions.mockResolvedValue({ billingAccount: { customerId: 'cus_1' } });
  });

  it('rejects account deletion when Postgres shows a team membership even if session teamMembership is stale null', async () => {
    userDbMocks.hasTeamMembership.mockResolvedValueOnce(true);
    const req = makeReq();
    const next = vi.fn();

    await routeDefinition.deleteAccount.controllerFn()(req as never, makeRes() as never, next);

    expect(userDbMocks.hasTeamMembership).toHaveBeenCalledWith('user-id');
    expect(next).toHaveBeenCalledWith(expect.any(UserFacingError));
    expect(cancelAllSubscriptions).not.toHaveBeenCalled();
    expect(userDbMocks.deleteUserAndAllRelatedData).not.toHaveBeenCalled();
  });

  it.each([
    { kind: 'fatal', errors: [], canceledSubscriptions: [] },
    { kind: 'partial', errors: [{ subscriptionId: 'sub_1', error: 'unavailable' }], canceledSubscriptions: ['sub_2'] },
  ])('preserves the account on $kind cancellation failure', async ({ errors, canceledSubscriptions }) => {
    vi.mocked(cancelAllSubscriptions).mockResolvedValueOnce({
      customerId: 'cus_1',
      success: false,
      reason: 'failed',
      canceledSubscriptions,
      errors,
    });
    const req = makeReq();
    const next = vi.fn();
    await routeDefinition.deleteAccount.controllerFn()(req as never, makeRes() as never, next);
    expect(next).toHaveBeenCalledWith(expect.objectContaining({ message: expect.stringContaining('not deleted') }));
    expect(userDbMocks.deleteUserAndAllRelatedData).not.toHaveBeenCalled();
    expect(req.session.destroy).not.toHaveBeenCalled();
    expect(emailMocks.sendGoodbyeEmail).not.toHaveBeenCalled();
  });

  it('deletes the account once cancellation succeeds', async () => {
    vi.mocked(cancelAllSubscriptions).mockResolvedValueOnce({
      customerId: 'cus_1',
      success: true,
      reason: 'done',
      canceledSubscriptions: ['sub_1'],
      errors: [],
    });
    const next = vi.fn();
    await routeDefinition.deleteAccount.controllerFn()(makeReq() as never, makeRes() as never, next);
    expect(next).not.toHaveBeenCalled();
    expect(userDbMocks.deleteUserAndAllRelatedData).toHaveBeenCalledWith('user-id');
    expect(authServerMocks.notifySessionsRevoked).toHaveBeenCalledWith({ type: 'user', userId: 'user-id' });
  });
});

describe('user.controller - getUserLoginConfiguration', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('resolves team login configuration from Postgres even when session teamMembership is stale null', async () => {
    userDbMocks.findActiveTeamIdForUser.mockResolvedValue('team-123');
    authServerMocks.getLoginConfiguration.mockResolvedValue({
      allowedProviders: new Set(['credentials']),
      requireMfa: true,
      allowIdentityLinking: false,
      allowedMfaMethods: new Set(['2fa-otp']),
      ssoEnabled: true,
      ssoProvider: 'SAML',
    });
    // Not the same as the team allowing passwords - this member's role has to use SSO
    authServerMocks.isPasswordLoginAllowedForUser.mockResolvedValue(false);

    const req = makeReq({ method: 'GET' });
    const res = makeRes();
    const next = vi.fn();

    await routeDefinition.getUserLoginConfiguration.controllerFn()(req as never, res as never, next);

    expect(next).not.toHaveBeenCalled();
    expect(userDbMocks.findActiveTeamIdForUser).toHaveBeenCalledWith('user-id');
    expect(authServerMocks.getLoginConfiguration).toHaveBeenCalledWith({ teamId: 'team-123' });
    expect(sendJson).toHaveBeenCalledWith(
      res,
      expect.objectContaining({
        requireMfa: true,
        isPasswordAllowed: false,
        emailChange: { allowed: false, blockedReason: 'SSO_MANAGED' },
      }),
    );
  });

  it('returns default configuration when Postgres has no active team even if session had stale teamMembership', async () => {
    userDbMocks.findActiveTeamIdForUser.mockResolvedValue(null);

    const req = makeReq({
      method: 'GET',
      session: {
        id: 'current-session-id',
        user: { id: 'user-id', email: 'user@example.com', teamMembership: { teamId: 'stale-team', role: 'MEMBER', status: 'ACTIVE' } },
        destroy: vi.fn((cb?: (err?: unknown) => void) => cb?.()),
        save: vi.fn((cb?: (err?: unknown) => void) => cb?.()),
      },
    });
    const res = makeRes();
    const next = vi.fn();

    await routeDefinition.getUserLoginConfiguration.controllerFn()(req as never, res as never, next);

    expect(next).not.toHaveBeenCalled();
    expect(authServerMocks.getLoginConfiguration).not.toHaveBeenCalled();
    expect(sendJson).toHaveBeenCalledTimes(1);
  });
});

describe('user.controller - saveOtpAuthFactor', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    emailMocks.sendAuthenticationChangeConfirmation.mockResolvedValue(undefined);
  });

  it('burns the enrollment code in the replay cache via consumeTotpEnrollmentOnceOrThrow', async () => {
    authServerMocks.consumeTotpEnrollmentOnceOrThrow.mockResolvedValue('hex-secret');
    authServerMocks.createOrUpdateOtpAuthFactor.mockResolvedValue([{ type: '2fa-otp', enabled: true }]);

    const req = makeReq({ method: 'POST', body: { code: '123456' } });
    const res = makeRes();
    const next = vi.fn();

    await routeDefinition.saveOtpAuthFactor.controllerFn()(req as never, res as never, next);

    expect(next).not.toHaveBeenCalled();
    expect(authServerMocks.consumeTotpEnrollmentOnceOrThrow).toHaveBeenCalledWith(req.session, 'user-id', '123456');
    expect(authServerMocks.createOrUpdateOtpAuthFactor).toHaveBeenCalledWith(req.session.user, 'hex-secret');
  });
});

/** The change is saved before the notice is sent, so a mail outage must not be reported as a failed change */
describe('user.controller - authentication change notice cannot be sent', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    emailMocks.sendAuthenticationChangeConfirmation.mockRejectedValue(new Error('mail provider unavailable'));
    userDbMocks.findUserWithIdentitiesById.mockResolvedValue({ id: 'user-id', identities: [] });
    authServerMocks.removePasswordFromUser.mockResolvedValue({ id: 'user-id' });
    authServerMocks.removeIdentityFromUser.mockResolvedValue(undefined);
    authServerMocks.consumeTotpEnrollmentOnceOrThrow.mockResolvedValue('hex-secret');
    authServerMocks.createOrUpdateOtpAuthFactor.mockResolvedValue([]);
    authServerMocks.toggleEnableDisableAuthFactor.mockResolvedValue([]);
    authServerMocks.deleteAuthFactor.mockResolvedValue([]);
  });

  it.each([
    { route: 'deletePassword', request: {}, action: 'PASSWORD_REMOVE' },
    { route: 'saveOtpAuthFactor', request: { method: 'POST', body: { code: '123456' } }, action: '2FA_SETUP' },
    {
      route: 'toggleEnableDisableAuthFactor',
      request: { method: 'POST', params: { type: '2fa-email', action: 'enable' } },
      action: '2FA_ACTIVATE',
    },
    { route: 'deleteAuthFactor', request: { params: { type: '2fa-otp' } }, action: '2FA_REMOVAL' },
    {
      route: 'unlinkIdentity',
      request: { query: { provider: 'google', providerAccountId: 'google-account-123' } },
      action: 'UNLINK_IDENTITY',
    },
  ] as const)('$route still succeeds', async ({ route, request, action }) => {
    const req = makeReq(request as Partial<MockRequest>);
    const res = makeRes();
    const next = vi.fn();

    await routeDefinition[route].controllerFn()(req as never, res as never, next);

    expect(emailMocks.sendAuthenticationChangeConfirmation).toHaveBeenCalledTimes(1);
    expect(next).not.toHaveBeenCalled();
    expect(sendJson).toHaveBeenCalledTimes(1);
    expect(authServerMocks.createUserActivityFromReq).toHaveBeenCalledWith(req, res, expect.objectContaining({ action, success: true }));
    expect(authServerMocks.createUserActivityFromReqWithError).not.toHaveBeenCalled();
  });
});
