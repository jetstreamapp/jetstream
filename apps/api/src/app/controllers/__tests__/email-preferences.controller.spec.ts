import { errorTracker } from '@jetstream/api-config';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { UserFacingError } from '../../utils/error-handler';
import { sendJson } from '../../utils/response.handlers';
import { routeDefinition } from '../email-preferences.controller';

const emailMocks = vi.hoisted(() => ({ EMAIL_UNSUBSCRIBE_TOKEN_MAX_LENGTH: 512, verifyEmailUnsubscribeToken: vi.fn() }));
const userDbMocks = vi.hoisted(() => ({ setOrgExpirationEmailsEnabled: vi.fn() }));

vi.mock('@jetstream/api-config', () => ({
  ENV: { ENVIRONMENT: 'test', CI: false },
  logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
  getLogger: () => ({ trace: vi.fn(), debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() }),
  prisma: {},
  errorTracker: { error: vi.fn(), warn: vi.fn(), critical: vi.fn(), info: vi.fn() },
}));

vi.mock('@jetstream/auth/server', () => ({
  AuthError: class AuthError extends Error {},
  getApiAddressFromReq: vi.fn(() => '127.0.0.1'),
}));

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

vi.mock('../../utils/response.handlers', () => ({
  redirect: vi.fn(),
  sendJson: vi.fn(),
  setCsrfCookie: vi.fn(),
  sendHtml: vi.fn(),
  setCookieHeaders: vi.fn(),
}));

const USER_ID = '8f6b1c7e-2f0a-4c57-9d4e-3b1a2c9d0e11';

/** No session and no cookies - this is what a mail provider or a logged-out browser sends */
function makeReq({ query = {}, body }: { query?: Record<string, unknown>; body?: unknown }) {
  return {
    method: 'POST',
    headers: { cookie: '' },
    params: {},
    query,
    body,
    session: {},
    get: vi.fn(() => undefined),
    log: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
    ip: '127.0.0.1',
  };
}

function makeRes() {
  return {
    locals: { cookies: {}, requestId: 'request-id', ipAddress: '127.0.0.1' },
    log: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
  };
}

async function callRoute(request: Parameters<typeof makeReq>[0]) {
  const next = vi.fn();
  await routeDefinition.updateEmailSubscriptionByToken.controllerFn()(makeReq(request) as never, makeRes() as never, next);
  return next;
}

describe('email-preferences.controller - updateEmailSubscriptionByToken', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    emailMocks.verifyEmailUnsubscribeToken.mockReturnValue({ userId: USER_ID, scope: 'org-expiration', expiresAt: Date.now() + 1000 });
    userDbMocks.setOrgExpirationEmailsEnabled.mockResolvedValue(true);
  });

  it('turns the emails off for a mail provider one-click request (token in the URL, form body)', async () => {
    const next = await callRoute({ query: { token: 'signed-token' }, body: { 'List-Unsubscribe': 'One-Click' } });

    expect(next).not.toHaveBeenCalled();
    expect(emailMocks.verifyEmailUnsubscribeToken).toHaveBeenCalledWith('signed-token');
    expect(userDbMocks.setOrgExpirationEmailsEnabled).toHaveBeenCalledWith(USER_ID, false);
    expect(sendJson).toHaveBeenCalledWith(expect.anything(), { success: true, enabled: false });
  });

  it('handles a one-click request whose body was never parsed', async () => {
    const next = await callRoute({ query: { token: 'signed-token' }, body: undefined });

    expect(next).not.toHaveBeenCalled();
    expect(userDbMocks.setOrgExpirationEmailsEnabled).toHaveBeenCalledWith(USER_ID, false);
  });

  it('turns the emails off from the unsubscribe page (token in the JSON body)', async () => {
    await callRoute({ body: { token: 'signed-token', enabled: false } });

    expect(emailMocks.verifyEmailUnsubscribeToken).toHaveBeenCalledWith('signed-token');
    expect(userDbMocks.setOrgExpirationEmailsEnabled).toHaveBeenCalledWith(USER_ID, false);
  });

  it('turns the emails back on when the unsubscribe page asks for it', async () => {
    await callRoute({ body: { token: 'signed-token', enabled: true } });

    expect(userDbMocks.setOrgExpirationEmailsEnabled).toHaveBeenCalledWith(USER_ID, true);
    expect(sendJson).toHaveBeenCalledWith(expect.anything(), { success: true, enabled: true });
  });

  it('cannot be asked to re-enable through the URL, so a one-click request only ever unsubscribes', async () => {
    await callRoute({ query: { token: 'signed-token', enabled: 'true' }, body: { 'List-Unsubscribe': 'One-Click' } });

    expect(userDbMocks.setOrgExpirationEmailsEnabled).toHaveBeenCalledWith(USER_ID, false);
  });

  it('rejects an invalid or expired token without touching any preference', async () => {
    emailMocks.verifyEmailUnsubscribeToken.mockReturnValue(null);

    const next = await callRoute({ query: { token: 'forged' }, body: {} });

    expect(userDbMocks.setOrgExpirationEmailsEnabled).not.toHaveBeenCalled();
    expect(sendJson).not.toHaveBeenCalled();
    const error = next.mock.calls[0][0];
    expect(error).toBeInstanceOf(UserFacingError);
    expect(error.status).toBe(400);
    expect(errorTracker.error).not.toHaveBeenCalled();
  });

  it('does not report a malformed request to the error tracker', async () => {
    const next = await callRoute({ query: { token: 'x'.repeat(600) }, body: {} });

    expect(next).toHaveBeenCalled();
    expect(userDbMocks.setOrgExpirationEmailsEnabled).not.toHaveBeenCalled();
    expect(errorTracker.error).not.toHaveBeenCalled();
  });

  it('reports a failed preference write to the error tracker', async () => {
    const writeError = new Error('database unavailable');
    userDbMocks.setOrgExpirationEmailsEnabled.mockRejectedValue(writeError);

    const next = await callRoute({ query: { token: 'signed-token' }, body: {} });

    expect(next).toHaveBeenCalled();
    expect(sendJson).not.toHaveBeenCalled();
    expect(errorTracker.error).toHaveBeenCalledWith(writeError, expect.anything(), expect.objectContaining({ userId: USER_ID }));
  });

  it('rejects a request with no token at all', async () => {
    emailMocks.verifyEmailUnsubscribeToken.mockReturnValue(null);

    const next = await callRoute({ body: {} });

    expect(userDbMocks.setOrgExpirationEmailsEnabled).not.toHaveBeenCalled();
    expect(next.mock.calls[0][0]).toBeInstanceOf(UserFacingError);
  });

  it('responds the same way when the account no longer exists', async () => {
    userDbMocks.setOrgExpirationEmailsEnabled.mockResolvedValue(false);

    const next = await callRoute({ query: { token: 'signed-token' }, body: {} });

    expect(next).not.toHaveBeenCalled();
    expect(sendJson).toHaveBeenCalledWith(expect.anything(), { success: true, enabled: false });
  });
});
