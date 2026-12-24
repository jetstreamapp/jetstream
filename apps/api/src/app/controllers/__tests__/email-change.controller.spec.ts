import { beforeEach, describe, expect, it, vi } from 'vitest';
import { sendJson } from '../../utils/response.handlers';
import { routeDefinition } from '../email-change.controller';

const authServerMocks = vi.hoisted(() => ({
  assertEmailChangeAllowedOrThrow: vi.fn(),
  cancelEmailChangeByToken: vi.fn(),
  cancelEmailChangeByUser: vi.fn(),
  completeEmailChange: vi.fn(),
  createEmailChangeRequest: vi.fn(),
  createUserActivityFromReq: vi.fn(),
  createUserActivityFromReqWithError: vi.fn(),
  EMAIL_CHANGE_TOKEN_DURATION_MINUTES: 60,
  getApiAddressFromReq: vi.fn(() => '127.0.0.1'),
  getPendingEmailChangeForUser: vi.fn(),
  maskEmail: vi.fn((email: string) => email),
  refreshSessionUser: vi.fn(),
  verifyCSRFFromRequestOrThrow: vi.fn(),
}));

const emailMocks = vi.hoisted(() => ({
  sendAuthenticationChangeConfirmation: vi.fn(),
  sendEmailChangeRequestedNotice: vi.fn(),
  sendEmailChangeVerification: vi.fn(),
}));

const userDbMocks = vi.hoisted(() => ({
  findUserWithIdentitiesById: vi.fn(),
  getBillingAccount: vi.fn(),
}));

const stripeMocks = vi.hoisted(() => ({
  updateCustomerEmail: vi.fn(),
}));

vi.mock('@jetstream/api-config', () => ({
  ENV: { CI: false, ENVIRONMENT: 'test' },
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
vi.mock('../../services/stripe.service', () => stripeMocks);
vi.mock('../../utils/response.handlers', () => ({
  redirect: vi.fn(),
  sendJson: vi.fn(),
  setCsrfCookie: vi.fn(),
  sendHtml: vi.fn(),
  setCookieHeaders: vi.fn(),
}));

function makeReq(sessionUserId: string, token = 'confirm-token-123') {
  return {
    method: 'POST',
    headers: { cookie: '' },
    params: {},
    query: {},
    body: { token },
    session: {
      id: 'session-1',
      user: { id: sessionUserId, email: 'caller@example.com' },
    },
    get: vi.fn(() => 'test-agent'),
    log: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
    ip: '127.0.0.1',
  };
}

function makeRes() {
  return {
    locals: { cookies: {}, requestId: 'req-1', ipAddress: '127.0.0.1' },
    log: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
    json: vi.fn(),
    status: vi.fn(),
  };
}

describe('email-change.controller - confirmEmailChangeAuthenticated', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    userDbMocks.getBillingAccount.mockResolvedValue(null);
    emailMocks.sendAuthenticationChangeConfirmation.mockResolvedValue(undefined);
    authServerMocks.refreshSessionUser.mockResolvedValue(undefined);
  });

  it('refreshes the session and returns the full profile when the token belongs to the signed-in user', async () => {
    const fullProfile = { id: 'user-a', email: 'new@example.com', identities: [], billingAccount: { customerId: 'cus_a' } };
    authServerMocks.completeEmailChange.mockResolvedValue({
      requestId: 'req-1',
      userId: 'user-a',
      oldEmail: 'old@example.com',
      newEmail: 'new@example.com',
    });
    userDbMocks.findUserWithIdentitiesById.mockResolvedValue(fullProfile);

    const req = makeReq('user-a');
    const res = makeRes();
    const next = vi.fn();

    await routeDefinition.confirmEmailChangeAuthenticated.controllerFn()(req as never, res as never, next);

    expect(next).not.toHaveBeenCalled();
    expect(authServerMocks.refreshSessionUser).toHaveBeenCalledWith(req);
    expect(userDbMocks.findUserWithIdentitiesById).toHaveBeenCalledWith('user-a');
    expect(sendJson).toHaveBeenCalledWith(res, fullProfile);
  });

  it('returns only { success, email } and never fetches the target user profile when confirming another user token', async () => {
    authServerMocks.completeEmailChange.mockResolvedValue({
      requestId: 'req-1',
      userId: 'victim-user',
      oldEmail: 'victim@example.com',
      newEmail: 'new-victim@example.com',
    });

    const req = makeReq('attacker-user');
    const res = makeRes();
    const next = vi.fn();

    await routeDefinition.confirmEmailChangeAuthenticated.controllerFn()(req as never, res as never, next);

    expect(next).not.toHaveBeenCalled();
    expect(authServerMocks.refreshSessionUser).not.toHaveBeenCalled();
    expect(userDbMocks.findUserWithIdentitiesById).not.toHaveBeenCalled();
    expect(sendJson).toHaveBeenCalledWith(res, { success: true, email: 'new-victim@example.com' });
  });
});

describe('email-change.controller - requestEmailChange', () => {
  const PENDING_CHANGE = { newEmail: 'target@example.com', expiresAt: '2026-01-01T00:00:00.000Z' };

  function mockRequest(confirmToken: string | null) {
    authServerMocks.createEmailChangeRequest.mockResolvedValue({
      id: 'req-1',
      currentEmail: 'caller@example.com',
      newEmail: 'target@example.com',
      confirmToken,
      cancelToken: 'cancel-token',
      expiresAt: new Date(),
    });
  }

  async function requestChange() {
    const res = makeRes();
    const next = vi.fn();
    const req = { ...makeReq('user-a'), body: { newEmail: 'target@example.com' } };
    await routeDefinition.requestEmailChange.controllerFn()(req as never, res as never, next);
    expect(next).not.toHaveBeenCalled();
    return vi.mocked(sendJson).mock.calls.at(-1)?.[1];
  }

  beforeEach(() => {
    vi.clearAllMocks();
    authServerMocks.getPendingEmailChangeForUser.mockResolvedValue(PENDING_CHANGE);
    emailMocks.sendEmailChangeRequestedNotice.mockResolvedValue(undefined);
    emailMocks.sendEmailChangeVerification.mockResolvedValue(undefined);
  });

  it('emails the confirmation link to the new address and a notice to the current one', async () => {
    mockRequest('confirm-token');

    await requestChange();

    expect(emailMocks.sendEmailChangeVerification).toHaveBeenCalledWith(
      'target@example.com',
      expect.objectContaining({ token: 'confirm-token' }),
    );
    expect(emailMocks.sendEmailChangeRequestedNotice).toHaveBeenCalledTimes(1);
  });

  it('shows the requester the same outcome for an address that belongs to someone else, without emailing it', async () => {
    mockRequest('confirm-token');
    const availableResponse = await requestChange();
    const [availableNotice] = emailMocks.sendEmailChangeRequestedNotice.mock.calls;
    const availableActivity = authServerMocks.createUserActivityFromReq.mock.calls.map(([, , activity]) => activity);
    vi.clearAllMocks();

    mockRequest(null);
    const takenResponse = await requestChange();
    const [takenNotice] = emailMocks.sendEmailChangeRequestedNotice.mock.calls;

    expect(takenResponse).toEqual(availableResponse);
    expect(takenNotice).toEqual(availableNotice);
    expect(emailMocks.sendEmailChangeVerification).not.toHaveBeenCalled();
    expect(availableActivity).toEqual([expect.objectContaining({ action: 'EMAIL_CHANGE_REQUEST', success: true })]);
    expect(authServerMocks.createUserActivityFromReq.mock.calls.map(([, , activity]) => activity)).toEqual(availableActivity);
  });

  it('responds without waiting for the emails, whose number differs between the two cases', async () => {
    emailMocks.sendEmailChangeVerification.mockReturnValue(new Promise(() => undefined));
    mockRequest('confirm-token');

    expect(await requestChange()).toEqual({ pendingEmailChange: PENDING_CHANGE });
  });
});
