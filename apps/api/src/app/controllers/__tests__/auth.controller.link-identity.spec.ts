/**
 * Linking a Google or Salesforce sign-in to an account, end to end through the two handlers involved: the
 * `signin` POST that starts it and the provider `callback` that finishes it.
 *
 * The step-up and link-intent functions are the real ones on purpose. What is being protected is how they
 * combine with the handlers - which request is allowed to become a link - so mocking them would test nothing.
 * Only the edges are stubbed: the provider round trip, the database writes and the response helpers.
 */
import { ENV, prisma } from '@jetstream/api-config';
import {
  createBoundOauthStateCookie,
  getCookieConfig,
  IdentityLinkingNotAllowed,
  ProviderNotAllowed,
  StepUpAuthRequiredError,
} from '@jetstream/auth/server';
import type { DbMock } from '@jetstream/prisma/testing';
import { HTTP } from '@jetstream/shared/constants';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { getFilters } from '../../db/__tests__/recorded-filters';
import { routeDefinition } from '../auth.controller';

const prismaMocks = vi.hoisted(() => ({
  teamMemberFindFirst: vi.fn(),
}));

const authServerMocks = vi.hoisted(() => ({
  createUserActivityFromReq: vi.fn(),
  createUserActivityFromReqWithError: vi.fn(),
  getAuthorizationUrl: vi.fn(),
  getLoginConfiguration: vi.fn(),
  getProviders: vi.fn(),
  handleSignInOrRegistration: vi.fn(),
  initSession: vi.fn(),
  linkIdentityToUser: vi.fn(),
  validateCallback: vi.fn(),
  verifyCSRFFromRequestOrThrow: vi.fn(),
}));

const responseHandlerMocks = vi.hoisted(() => ({
  redirect: vi.fn(),
  sendJson: vi.fn(),
}));

vi.mock('@jetstream/api-config', async (importOriginal) => {
  const { createDbMock } = await import('../../db/__tests__/recorded-filters');
  const prisma = createDbMock();
  prisma.orm.public.TeamMember.first = prismaMocks.teamMemberFindFirst;
  return {
    ...(await importOriginal<typeof import('@jetstream/api-config')>()),
    prisma,
  };
});

vi.mock('@jetstream/auth/server', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@jetstream/auth/server')>()),
  ...authServerMocks,
}));

vi.mock('@jetstream/email', () => ({
  sendAuthenticationChangeConfirmation: vi.fn(),
  sendEmailVerification: vi.fn(),
  sendExistingAccountSignupNotice: vi.fn(),
  sendPasswordReset: vi.fn(),
  sendVerificationCode: vi.fn(),
  sendWelcomeEmail: vi.fn(),
}));

vi.mock('../../utils/response.handlers', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../utils/response.handlers')>()),
  ...responseHandlerMocks,
}));

const USER_ID = 'aaaaaaaa-0000-0000-0000-aaaaaaaaaaaa';
const TAB_NONCE = 'nonce-held-by-the-verified-tab';
const LINK_STATE = 'state-of-the-link-authorization-request';
const REVERIFY_URL = `${ENV.JETSTREAM_CLIENT_URL}/profile?linkError=STEP_UP_AUTH_REQUIRED`;

const cookieConfig = getCookieConfig(ENV.USE_SECURE_COOKIES);

type Session = Record<string, unknown>;

/** A signed-in session whose user verified their identity a moment ago, for whatever reason */
function makeVerifiedSession(overrides: Session = {}): Session {
  return {
    id: 'session-id',
    user: { id: USER_ID, email: 'person@example.com', emailVerified: true },
    stepUpAuth: { method: 'password', purpose: 'MANAGE_2FA', verifiedAt: Date.now(), expiresAt: Date.now() + 60_000, nonce: TAB_NONCE },
    save: vi.fn((callback?: (err?: unknown) => void) => callback?.()),
    destroy: vi.fn((callback?: (err?: unknown) => void) => callback?.()),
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

function makeReq({
  session,
  provider = 'google',
  query = {},
  body = {},
  cookies = {},
  accept,
}: {
  session: Session;
  provider?: string;
  query?: Record<string, string>;
  body?: Record<string, unknown>;
  cookies?: Record<string, string>;
  accept?: string;
}) {
  return {
    method: 'POST',
    headers: {
      cookie: Object.entries(cookies)
        .map(([name, value]) => `${name}=${encodeURIComponent(value)}`)
        .join('; '),
    },
    params: { provider },
    query,
    body,
    session,
    get: vi.fn((name: string) => (name.toLowerCase() === HTTP.HEADERS.ACCEPT.toLowerCase() ? accept : undefined)),
    log: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
    ip: '127.0.0.1',
    ipAddress: '127.0.0.1',
  };
}

/** POST /api/auth/signin/:provider, as the profile page (link) or the login page (sign-in) sends it */
async function startOauth(
  session: Session,
  { isAccountLink, stepUpNonce, accept }: { isAccountLink: boolean; stepUpNonce?: string; accept?: string },
) {
  const req = makeReq({
    session,
    query: isAccountLink ? { isAccountLink: 'true' } : {},
    body: { csrfToken: 'csrf', callbackUrl: 'https://server.test/api/auth/callback/google', stepUpNonce },
    accept,
  });
  const res = makeRes();
  const next = vi.fn();
  await routeDefinition.signin.controllerFn()(req as never, res as never, next);
  return { req, res, next };
}

/** GET /api/auth/callback/:provider, with the cookies the browser would carry back from the provider */
async function finishOauth(
  session: Session,
  { state = LINK_STATE, linkCookie, provider = 'google' }: { state?: string; linkCookie?: boolean; provider?: string } = {},
) {
  const req = makeReq({
    session,
    provider,
    query: { code: 'authorization-code', state },
    cookies: {
      [cookieConfig.pkceCodeVerifier.name]: 'pkce-verifier',
      [cookieConfig.state.name]: createBoundOauthStateCookie(ENV.JETSTREAM_SESSION_SECRET, { state, provider, teamId: null }),
      ...(linkCookie ? { [cookieConfig.linkIdentity.name]: 'true' } : {}),
    },
  });
  const res = makeRes();
  const next = vi.fn();
  await routeDefinition.callback.controllerFn()({ ...req, method: 'GET' } as never, res as never, next);
  return { req, res, next };
}

function expectNothingLinkedAndNobodySignedIn() {
  expect(authServerMocks.linkIdentityToUser).not.toHaveBeenCalled();
  expect(authServerMocks.handleSignInOrRegistration).not.toHaveBeenCalled();
  expect(authServerMocks.initSession).not.toHaveBeenCalled();
}

describe('auth.controller - linking an identity', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    prismaMocks.teamMemberFindFirst.mockResolvedValue(null);
    authServerMocks.getProviders.mockReturnValue({
      google: { type: 'oauth', provider: 'google' },
      salesforce: { type: 'oauth', provider: 'salesforce' },
    });
    authServerMocks.verifyCSRFFromRequestOrThrow.mockResolvedValue(undefined);
    authServerMocks.getLoginConfiguration.mockResolvedValue(null);
    authServerMocks.getAuthorizationUrl.mockResolvedValue({
      authorizationUrl: new URL('https://provider.test/authorize'),
      code_verifier: 'pkce-verifier',
      state: LINK_STATE,
      nonce: undefined,
    });
    // The provider account belongs to whoever completed the provider's login - in the attack, the attacker
    authServerMocks.validateCallback.mockResolvedValue({
      userInfo: { sub: 'provider-account-id', email: 'provider-account@example.com', email_verified: true },
    });
    authServerMocks.linkIdentityToUser.mockResolvedValue(undefined);
    authServerMocks.handleSignInOrRegistration.mockResolvedValue({ isNewUser: false, user: { id: 'provider-user-id' } });
    authServerMocks.initSession.mockImplementation(async (req: { session: Session }, sessionData: { user: unknown }) => {
      req.session.user = sessionData.user;
    });
  });

  describe('a link started from the verified tab', () => {
    it('links the provider account and spends the intent', async () => {
      const session = makeVerifiedSession();

      const start = await startOauth(session, { isAccountLink: true, stepUpNonce: TAB_NONCE });
      expect(start.next).not.toHaveBeenCalled();
      expect(session.pendingIdentityLink).toEqual({ provider: 'google', state: LINK_STATE, expiresAt: expect.any(Number) });
      expect(responseHandlerMocks.redirect).toHaveBeenCalledWith(start.res, 'https://provider.test/authorize');

      const finish = await finishOauth(session, { linkCookie: true });

      expect(finish.next).not.toHaveBeenCalled();
      expect(authServerMocks.linkIdentityToUser).toHaveBeenCalledTimes(1);
      expect(authServerMocks.linkIdentityToUser).toHaveBeenCalledWith(
        expect.objectContaining({
          userId: USER_ID,
          provider: 'google',
          providerUser: expect.objectContaining({ id: 'provider-account-id' }),
        }),
      );
      expect(authServerMocks.handleSignInOrRegistration).not.toHaveBeenCalled();
      expect(session.pendingIdentityLink).toBeNull();
    });

    it('stores the intent before the browser is sent to the provider', async () => {
      // The callback refuses a link whose intent it cannot find, so a fast provider round trip must not be able to
      // get back before the session write has finished
      let finishSessionWrite: () => void = () => undefined;
      const session = makeVerifiedSession({
        save: vi.fn((callback?: (err?: unknown) => void) => {
          finishSessionWrite = () => callback?.();
        }),
      });

      const started = startOauth(session, { isAccountLink: true, stepUpNonce: TAB_NONCE });
      await vi.waitFor(() => expect(session.save).toHaveBeenCalledTimes(1));

      expect(session.pendingIdentityLink).toMatchObject({ provider: 'google', state: LINK_STATE });
      expect(responseHandlerMocks.redirect).not.toHaveBeenCalled();

      finishSessionWrite();
      const start = await started;

      expect(start.next).not.toHaveBeenCalled();
      expect(responseHandlerMocks.redirect).toHaveBeenCalledWith(start.res, 'https://provider.test/authorize');
    });

    it('does not link a second time when the callback is replayed', async () => {
      const session = makeVerifiedSession();
      await startOauth(session, { isAccountLink: true, stepUpNonce: TAB_NONCE });
      await finishOauth(session, { linkCookie: true });
      authServerMocks.linkIdentityToUser.mockClear();
      responseHandlerMocks.redirect.mockClear();

      const replay = await finishOauth(session, { linkCookie: true });

      expectNothingLinkedAndNobodySignedIn();
      expect(responseHandlerMocks.redirect).toHaveBeenCalledWith(replay.res, REVERIFY_URL);
      expect(replay.next).not.toHaveBeenCalled();
    });

    it('spends the intent even when the provider response is rejected', async () => {
      const session = makeVerifiedSession();
      await startOauth(session, { isAccountLink: true, stepUpNonce: TAB_NONCE });
      authServerMocks.validateCallback.mockRejectedValueOnce(new Error('access_denied'));

      await finishOauth(session, { linkCookie: true });
      expect(session.pendingIdentityLink).toBeNull();
      expect(authServerMocks.linkIdentityToUser).not.toHaveBeenCalled();

      await finishOauth(session, { linkCookie: true });
      expectNothingLinkedAndNobodySignedIn();
    });

    it('does not link when the callback is for a different provider than the one the link was started for', async () => {
      const session = makeVerifiedSession();
      await startOauth(session, { isAccountLink: true, stepUpNonce: TAB_NONCE });

      const finish = await finishOauth(session, { linkCookie: true, provider: 'salesforce' });

      expectNothingLinkedAndNobodySignedIn();
      expect(responseHandlerMocks.redirect).toHaveBeenLastCalledWith(finish.res, REVERIFY_URL);
      expect(session.pendingIdentityLink).toBeNull();
    });

    it('does not link when the callback carries a different OAuth state than the one the link was started with', async () => {
      const session = makeVerifiedSession();
      await startOauth(session, { isAccountLink: true, stepUpNonce: TAB_NONCE });

      // An authorization request the attacker started themselves, so the state cookie and query agree with each other
      const finish = await finishOauth(session, { linkCookie: true, state: 'state-of-another-authorization-request' });

      expectNothingLinkedAndNobodySignedIn();
      expect(responseHandlerMocks.redirect).toHaveBeenLastCalledWith(finish.res, REVERIFY_URL);
      expect(session.pendingIdentityLink).toBeNull();
    });

    it('does not link once the intent has expired', async () => {
      const session = makeVerifiedSession();
      await startOauth(session, { isAccountLink: true, stepUpNonce: TAB_NONCE });
      (session.pendingIdentityLink as { expiresAt: number }).expiresAt = Date.now() - 1;

      const finish = await finishOauth(session, { linkCookie: true });

      expectNothingLinkedAndNobodySignedIn();
      expect(responseHandlerMocks.redirect).toHaveBeenLastCalledWith(finish.res, REVERIFY_URL);
    });

    it('sends the user back to the profile to verify again when the grant ran out at the provider', async () => {
      const session = makeVerifiedSession();
      await startOauth(session, { isAccountLink: true, stepUpNonce: TAB_NONCE });
      (session.stepUpAuth as { expiresAt: number }).expiresAt = Date.now() - 1;

      const finish = await finishOauth(session, { linkCookie: true });

      expectNothingLinkedAndNobodySignedIn();
      expect(responseHandlerMocks.redirect).toHaveBeenLastCalledWith(finish.res, REVERIFY_URL);
      // Not passed to the error handler, which would send a signed-in user to the login page
      expect(finish.next).not.toHaveBeenCalled();
      expect(authServerMocks.createUserActivityFromReqWithError).toHaveBeenCalledWith(
        expect.anything(),
        expect.anything(),
        expect.any(StepUpAuthRequiredError),
        expect.objectContaining({ action: 'LINK_IDENTITY', success: false }),
      );
    });
  });

  describe('a stolen session that cannot produce the nonce', () => {
    it('does not link from an ordinary sign-in with a hand-set link cookie, even while a grant from another action is live', async () => {
      // The victim verified a moment ago to change something else; the attacker holds only the session cookie
      const session = makeVerifiedSession();

      const start = await startOauth(session, { isAccountLink: false });
      expect(start.next).not.toHaveBeenCalled();
      expect(session.pendingIdentityLink).toBeUndefined();

      const finish = await finishOauth(session, { linkCookie: true });

      expectNothingLinkedAndNobodySignedIn();
      expect(responseHandlerMocks.redirect).toHaveBeenLastCalledWith(finish.res, REVERIFY_URL);
    });

    it('cannot start a link without the nonce, so no intent is recorded', async () => {
      const session = makeVerifiedSession();

      const start = await startOauth(session, { isAccountLink: true, stepUpNonce: 'not-the-nonce' });

      expect(authServerMocks.getAuthorizationUrl).not.toHaveBeenCalled();
      expect(session.pendingIdentityLink).toBeUndefined();
      // A form post from the profile page: the browser is navigating, so it is sent back there
      expect(responseHandlerMocks.redirect).toHaveBeenCalledWith(start.res, REVERIFY_URL);
      expect(start.next).not.toHaveBeenCalled();
    });

    it('answers a JSON request to start a link with the step-up error itself, not a generic auth error', async () => {
      const session = makeVerifiedSession();

      const start = await startOauth(session, { isAccountLink: true, stepUpNonce: undefined, accept: HTTP.CONTENT_TYPE.JSON });

      expect(start.next).toHaveBeenCalledTimes(1);
      const [error] = start.next.mock.calls[0];
      // The response handler turns exactly this into 403 STEP_UP_AUTH_REQUIRED
      expect(error).toBeInstanceOf(StepUpAuthRequiredError);
      expect(error).toMatchObject({ status: 403, errorType: 'STEP_UP_AUTH_REQUIRED' });
      expect(responseHandlerMocks.redirect).not.toHaveBeenCalled();
    });

    it('cannot pick up a link the victim left in flight by starting an ordinary sign-in', async () => {
      const session = makeVerifiedSession();
      await startOauth(session, { isAccountLink: true, stepUpNonce: TAB_NONCE });
      expect(session.pendingIdentityLink).toBeTruthy();

      await startOauth(session, { isAccountLink: false });
      expect(session.pendingIdentityLink).toBeNull();

      await finishOauth(session, { linkCookie: true });
      expectNothingLinkedAndNobodySignedIn();
    });
  });

  describe('an ordinary sign-in', () => {
    it('signs in as the provider account and never links', async () => {
      const session: Session = { id: 'anonymous-session-id' };

      const start = await startOauth(session, { isAccountLink: false });
      expect(start.next).not.toHaveBeenCalled();
      // An anonymous session is not written to for a sign-in
      expect(Object.keys(session)).toEqual(['id']);

      const finish = await finishOauth(session);

      expect(finish.next).not.toHaveBeenCalled();
      expect(authServerMocks.handleSignInOrRegistration).toHaveBeenCalledTimes(1);
      expect(authServerMocks.initSession).toHaveBeenCalledTimes(1);
      expect(authServerMocks.linkIdentityToUser).not.toHaveBeenCalled();
    });

    it('is refused when the browser says it is linking but there is no session to link to', async () => {
      // e.g. the session expired while the user was at the provider - it must not turn into a sign-in as the provider account
      const session: Session = { id: 'anonymous-session-id' };

      await finishOauth(session, { linkCookie: true });

      expectNothingLinkedAndNobodySignedIn();
    });
  });

  describe('fresh team membership lookup from Postgres (stale session protection)', () => {
    it('blocks signin link initiation using DB team membership even when req.session.user.teamMembership is null', async () => {
      const session = makeVerifiedSession({
        user: { id: USER_ID, email: 'person@example.com', emailVerified: true, teamMembership: null },
      });
      prismaMocks.teamMemberFindFirst.mockResolvedValueOnce({ teamId: 'db-team-id' });
      authServerMocks.getLoginConfiguration.mockResolvedValueOnce({
        allowIdentityLinking: false,
        allowedProviders: new Set(['google', 'salesforce']),
      });

      const start = await startOauth(session, { isAccountLink: true, stepUpNonce: TAB_NONCE });

      expect(prismaMocks.teamMemberFindFirst).toHaveBeenCalledTimes(1);
      expect(getFilters((prisma as unknown as DbMock).orm.public.TeamMember)).toEqual([
        { userId: USER_ID, status: 'ACTIVE' },
        { team: { some: { status: 'ACTIVE' } } },
      ]);
      expect(authServerMocks.getLoginConfiguration).toHaveBeenCalledWith({ teamId: 'db-team-id' });
      expect(start.next).toHaveBeenCalledWith(expect.any(IdentityLinkingNotAllowed));
      expect(authServerMocks.getAuthorizationUrl).not.toHaveBeenCalled();
    });

    it('blocks callback link completion using DB team membership even when req.session.user.teamMembership is stale/null', async () => {
      const session = makeVerifiedSession({
        user: { id: USER_ID, email: 'person@example.com', emailVerified: true, teamMembership: { teamId: 'stale-old-team' } },
      });
      // Start succeeds before team policy changes / before user joined new team
      prismaMocks.teamMemberFindFirst.mockResolvedValueOnce(null);
      const start = await startOauth(session, { isAccountLink: true, stepUpNonce: TAB_NONCE });
      expect(start.next).not.toHaveBeenCalled();

      // At callback time, DB shows the user is now an active member of a team that disallows Google / identity linking
      prismaMocks.teamMemberFindFirst.mockResolvedValueOnce({ teamId: 'new-db-team' });
      authServerMocks.getLoginConfiguration.mockResolvedValueOnce({
        allowIdentityLinking: true,
        allowedProviders: new Set(['salesforce']),
      });

      const finish = await finishOauth(session, { linkCookie: true, provider: 'google' });

      expect(authServerMocks.getLoginConfiguration).toHaveBeenCalledWith({ teamId: 'new-db-team' });
      expect(finish.next).toHaveBeenCalledWith(expect.any(ProviderNotAllowed));
      expect(authServerMocks.linkIdentityToUser).not.toHaveBeenCalled();
    });
  });
});
